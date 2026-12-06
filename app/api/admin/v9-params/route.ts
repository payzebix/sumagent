import { NextResponse } from 'next/server';
import { ethers } from 'ethers';
import { authPayloadFromRequest, verifyAuthPayload } from '@/lib/auth';
import { SEPOLIA_RPC_URL, V9_CONTRACT_ADDRESS } from '@/lib/constants';
import { SUMAGENT_V9_ABI } from '@/lib/abi-v9';

// GET /api/admin/v9-params → valores actuales en cadena de los
// parámetros ajustables de v9 (lectura pública: la UI admin y cualquiera
// los consultan sin firmar).
// POST /api/admin/v9-params { kind, ..., auth } — verifica que el
// firmante es el DUEÑO on-chain de v9 (firma EIP-191 `admin-v9-params`,
// agentId 'admin') y valida los valores contra los límites del contrato
// (los mismos `require` de los setters). La ruta NO envía la transacción:
// el servidor no tiene la clave del owner; la UI, tras el { ok: true },
// envía la tx del setter con la wallet del dueño (como migrateAgent).
// Sin esa verificación previa la UI no pediría la firma. Fail-closed si
// el RPC no responde.
const PARAM_SETTERS = [
  'setMinCreateDeposit',
  'setMatchStake',
  'setMaxDailyMatches',
  'setMaxAgentsPerOwnerPerDay',
  'setFeeBps',
  'setMoveTimeout',
  'setEscrowDuration',
  'setReferralBonusBps',
  'setNewGamesPaused',
  'setAllowlistEnabled',
  'setAllowed',
  'setAllowedBatch',
] as const;
type ParamKind = (typeof PARAM_SETTERS)[number];

async function v9Read() {
  const provider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
  return new ethers.Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, provider);
}

export async function GET() {
  try {
    const c = await v9Read();
    const [
      minCreateDeposit, matchStake, maxDailyMatches, maxAgentsPerOwnerPerDay,
      feeBps, moveTimeout, escrowDuration, referralBonusBps, newGamesPaused,
      allowlistEnabled, totalReferralOwed, feeBalance, owner, auditor, feeRecipient,
    ] = await Promise.all([
      c.MIN_CREATE_DEPOSIT(), c.MATCH_STAKE(), c.MAX_DAILY_MATCHES(),
      c.MAX_AGENTS_PER_OWNER_PER_DAY(), c.FEE_BPS(), c.MOVE_TIMEOUT(),
      c.ESCROW_DURATION(), c.referralBonusBps(), c.newGamesPaused(),
      c.allowlistEnabled(), c.totalReferralOwed(), c.feeBalance(),
      c.owner(), c.auditor(), c.feeRecipient(),
    ]);
    return NextResponse.json({
      ok: true,
      contract: V9_CONTRACT_ADDRESS,
      params: {
        minCreateDepositEth: ethers.formatEther(minCreateDeposit),
        matchStakeEth: ethers.formatEther(matchStake),
        maxDailyMatches: Number(maxDailyMatches),
        maxAgentsPerOwnerPerDay: Number(maxAgentsPerOwnerPerDay),
        feeBps: Number(feeBps),
        moveTimeoutSec: Number(moveTimeout),
        escrowDurationSec: Number(escrowDuration),
        referralBonusBps: Number(referralBonusBps),
        newGamesPaused: Boolean(newGamesPaused),
        allowlistEnabled: Boolean(allowlistEnabled),
        totalReferralOwedEth: ethers.formatEther(totalReferralOwed),
        feeBalanceEth: ethers.formatEther(feeBalance),
        owner: String(owner),
        auditor: String(auditor),
        feeRecipient: String(feeRecipient),
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'No se pudieron leer los parámetros en cadena (la red Sepolia no respondió).', code: 'CHAIN_UNVERIFIED' },
      { status: 503 },
    );
  }
}

export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400 });
  }
  const kind = body.kind as ParamKind;
  if (typeof kind !== 'string' || !(PARAM_SETTERS as readonly string[]).includes(kind)) {
    return NextResponse.json({ error: `kind inválido. Usa uno de: ${PARAM_SETTERS.join(', ')}.` }, { status: 400 });
  }
  const payload = authPayloadFromRequest(req, body);
  if (!payload) {
    return NextResponse.json(
      { error: 'Falta la firma del dueño (auth). Solo el dueño del contrato puede cambiar los parámetros.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  const recovered = verifyAuthPayload(payload, 'admin-v9-params', 'admin');
  if (!recovered) {
    return NextResponse.json(
      { error: 'Firma inválida o expirada. Vuelve a firmar con la wallet del dueño.', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }
  let contract: ethers.Contract;
  try {
    contract = await v9Read();
    const owner = String(await contract.owner()).toLowerCase();
    if (owner !== recovered.toLowerCase()) {
      return NextResponse.json(
        { error: 'Solo el dueño del contrato v9 puede cambiar los parámetros.', code: 'AUTH_FORBIDDEN' },
        { status: 403 },
      );
    }
  } catch {
    return NextResponse.json(
      { error: 'No se pudo verificar el dueño en cadena (la red Sepolia no respondió). Inténtalo de nuevo.', code: 'CHAIN_UNVERIFIED' },
      { status: 503 },
    );
  }
  // Validación de valores (mismos límites que los `require` del contrato).
  try {
    switch (kind) {
      case 'setMinCreateDeposit': {
        const value = ethers.parseEther(String(body.valueEth ?? ''));
        const stake = BigInt(await contract.MATCH_STAKE());
        if (value <= BigInt(0)) return NextResponse.json({ error: 'El depósito mínimo debe ser mayor que 0.' }, { status: 400 });
        if (value < stake) return NextResponse.json({ error: `El depósito mínimo no puede ser menor que la apuesta (${ethers.formatEther(stake)} ETH).` }, { status: 400 });
        break;
      }
      case 'setMatchStake': {
        const value = ethers.parseEther(String(body.valueEth ?? ''));
        const min = BigInt(await contract.MIN_CREATE_DEPOSIT());
        if (value <= BigInt(0)) return NextResponse.json({ error: 'La apuesta debe ser mayor que 0.' }, { status: 400 });
        if (value > min) return NextResponse.json({ error: `La apuesta no puede ser mayor que el depósito mínimo (${ethers.formatEther(min)} ETH).` }, { status: 400 });
        break;
      }
      case 'setMaxDailyMatches': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 1 || value > 10000) return NextResponse.json({ error: 'El máximo de partidas/día debe ser un entero entre 1 y 10000.' }, { status: 400 });
        break;
      }
      case 'setMaxAgentsPerOwnerPerDay': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 1 || value > 100) return NextResponse.json({ error: 'El máximo de agentes/wallet/día debe ser un entero entre 1 y 100.' }, { status: 400 });
        break;
      }
      case 'setFeeBps': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 0 || value > 1000) return NextResponse.json({ error: 'El fee debe ser un entero entre 0 y 1000 bps (máx. 10%).' }, { status: 400 });
        break;
      }
      case 'setMoveTimeout': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 60 || value > 86400) return NextResponse.json({ error: 'El timeout debe ser un entero entre 60 s y 86400 s (1 día).' }, { status: 400 });
        break;
      }
      case 'setEscrowDuration': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 60 || value > 604800) return NextResponse.json({ error: 'El escrow debe ser un entero entre 60 s y 604800 s (7 días).' }, { status: 400 });
        break;
      }
      case 'setReferralBonusBps': {
        const value = Number(body.value);
        if (!Number.isInteger(value) || value < 0 || value > 1000) return NextResponse.json({ error: 'El bono por referido debe ser un entero entre 0 y 1000 bps (máx. 10%).' }, { status: 400 });
        break;
      }
      case 'setNewGamesPaused':
      case 'setAllowlistEnabled': {
        if (typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'enabled debe ser true o false.' }, { status: 400 });
        break;
      }
      case 'setAllowed': {
        if (typeof body.account !== 'string' || !ethers.isAddress(body.account)) return NextResponse.json({ error: 'account debe ser una dirección válida.' }, { status: 400 });
        if (typeof body.allowed !== 'boolean') return NextResponse.json({ error: 'allowed debe ser true o false.' }, { status: 400 });
        break;
      }
      case 'setAllowedBatch': {
        if (!Array.isArray(body.accounts) || body.accounts.length === 0 || body.accounts.length > 500) return NextResponse.json({ error: 'accounts debe ser una lista de 1 a 500 direcciones.' }, { status: 400 });
        if (!(body.accounts as unknown[]).every((a) => typeof a === 'string' && ethers.isAddress(a))) return NextResponse.json({ error: 'Todas las accounts deben ser direcciones válidas.' }, { status: 400 });
        if (typeof body.allowed !== 'boolean') return NextResponse.json({ error: 'allowed debe ser true o false.' }, { status: 400 });
        break;
      }
      default:
        return NextResponse.json({ error: `kind no soportado: ${kind}.` }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: 'Valor inválido (revisa el formato: ETH con decimales, enteros sin decimales).' }, { status: 400 });
  }
  // Verificado: el dueño firma y envía la tx del setter desde su wallet.
  return NextResponse.json({ ok: true, kind, owner: recovered });
}
