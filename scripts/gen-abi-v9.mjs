// Genera lib/abi-v9.ts desde out/SumAgentV9.sol/SumAgentV9.json.
// Mismo formato que lib/abi-v8.ts: constructor primero, funciones
// ordenadas, eventos ordenados, strings human-readable con nombres de
// parámetros (estilo ethers v6: `uint256 ` con espacio si no tiene nombre,
// `uint256 indexed agentId` en eventos). Valida el formateador contra
// v8: `node scripts/gen-abi-v9.mjs --check-v8` regenera v8 y lo compara
// con lib/abi-v8.ts (sin contar el comentario de cabecera).
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function fmtType(p, isOutput) {
  if (p.type === 'tuple' || p.type.startsWith('tuple[')) {
    const inner = (p.components || []).map((c) => fmtParam(c, isOutput)).join(', ');
    const suffix = p.type.startsWith('tuple[') ? p.type.slice('tuple'.length) : '';
    return `tuple${suffix}(${inner})`;
  }
  return p.type;
}

function fmtParam(p, isOutput) {
  const t = fmtType(p, isOutput);
  // Estilo del archivo v8: un parámetro de ENTRADA sin nombre lleva un
  // espacio (`uint256 `); uno de SALIDA sin nombre no (`uint256`).
  if (p.name) return `${t} ${p.name}`;
  return isOutput ? t : `${t} `;
}

function fmtFn(f) {
  const inputs = (f.inputs || []).map((p) => fmtParam(p, false)).join(', ');
  let s = `function ${f.name}(${inputs})`;
  if (f.stateMutability === 'payable') s += ' payable';
  else if (f.stateMutability === 'view') s += ' view';
  else if (f.stateMutability === 'pure') s += ' pure';
  if (f.outputs && f.outputs.length > 0) {
    s += ` returns (${f.outputs.map((p) => fmtParam(p, true)).join(', ')})`;
  }
  return s;
}

function fmtEvent(e) {
  const inputs = (e.inputs || [])
    .map((p) => {
      const t = fmtType(p);
      const idx = p.indexed ? ' indexed' : '';
      return p.name ? `${t}${idx} ${p.name}` : `${t}${idx} `;
    })
    .join(', ');
  return `event ${e.name}(${inputs})`;
}

function formatAbi(abi) {
  const ctor = abi.filter((x) => x.type === 'constructor').map(() => 'constructor()');
  const fns = abi.filter((x) => x.type === 'function').map(fmtFn).sort();
  const evts = abi.filter((x) => x.type === 'event').map(fmtEvent).sort();
  return [...ctor, ...fns, ...evts];
}

const checkV8 = process.argv.includes('--check-v8');
const src = checkV8 ? 'SumAgentV8' : 'SumAgentV9';
const artifact = JSON.parse(readFileSync(join(ROOT, 'out', `SumAgent${src.slice(8)}.sol`, `${src}.json`), 'utf8'));
const lines = formatAbi(artifact.abi);

if (checkV8) {
  const existing = readFileSync(join(ROOT, 'lib', 'abi-v8.ts'), 'utf8');
  const existingLines = existing
    .split('\n')
    .filter((l) => l.trim().startsWith("'"))
    .map((l) => l.trim().replace(/^'/, '').replace(/'?,?$/, ''));
  const mine = lines;
  const same = existingLines.length === mine.length && existingLines.every((l, i) => l === mine[i]);
  console.log(`v8: existentes ${existingLines.length}, generadas ${mine.length}, iguales: ${same}`);
  if (!same) {
    for (let i = 0; i < Math.max(existingLines.length, mine.length); i++) {
      if (existingLines[i] !== mine[i]) console.log(`  línea ${i}: existente=${existingLines[i]} | generada=${mine[i]}`);
    }
  }
  process.exit(same ? 0 : 1);
}

const header = `// ABI de SumAgent v9 — parámetros ajustables + pausa de nuevas jugadas
// + fix freeBalance + transferencia + lotes + allowlist + torneos +
// referido. Compatible con v8 en Agent/Match/getAgent/getMatch/createAgent.
// Los getters MIN_CREATE_DEPOSIT/MATCH_STAKE/FEE_BPS/
// MAX_AGENTS_PER_OWNER_PER_DAY/MOVE_TIMEOUT/ESCROW_DURATION son idénticos;
// dailyMatchLimitFor pasa de pure a view (misma firma). Generada de
// contracts/SumAgentV9.sol vía out/SumAgentV9.sol/SumAgentV9.json
// (Solidity 0.8.20, Sepolia, 0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4).
// Solo se usa cuando el agente/partida vive en el contrato v9: la
// resolución por contrato está en lib/contract.ts (abiFor).
export const SUMAGENT_V9_ABI = [
`;
const body = lines.map((s) => `  '${s}',`).join('\n');
const footer = `
  // OJO: en ethers v6 el \`indexed\` va DESPUÉS del tipo (\`uint256 indexed
  // agentId\`), no antes. Con \`indexed\` antes, ethers marca TODOS los
  // eventos como fragmentos inválidos (los ignora en silencio) y parseLog
  // nunca reconoce nada: así se perdió el id on-chain del primer agente
  // creado desde la web (ShadowBear, agente 5, quedó como \`onchain-…\`
  // sin on_chain_id y la cola lo rechazaba).
] as const;
`;
writeFileSync(join(ROOT, 'lib', 'abi-v9.ts'), header + body + footer);
console.log(`abi-v9.ts: ${lines.length} entradas (${lines.filter((l) => l.startsWith('function')).length} funciones, ${lines.filter((l) => l.startsWith('event')).length} eventos)`);
