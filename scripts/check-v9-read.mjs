// Lectura en cadena de v9 usando la ABI DE LA APP (lib/abi-v9.ts):
// verifica que la ABI cableada lee los parámetros ajustables del
// contrato desplegado. Uso: node scripts/check-v9-read.mjs
import { JsonRpcProvider, Contract, formatEther } from 'ethers';
import { SUMAGENT_V9_ABI } from '../lib/abi-v9.ts';
import { V9_CONTRACT_ADDRESS } from '../lib/constants.ts';

const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

async function main() {
  const provider = new JsonRpcProvider(RPC);
  const c = new Contract(V9_CONTRACT_ADDRESS, SUMAGENT_V9_ABI, provider);
  const [
    minDeposit, stake, maxDaily, maxAgentsDay, feeBps, moveTimeout,
    escrow, referralBps, paused, allowlist, totalOwed, feeBalance,
    owner, auditor, feeRecipient, nextAgentId, nextMatchId,
  ] = await Promise.all([
    c.MIN_CREATE_DEPOSIT(), c.MATCH_STAKE(), c.MAX_DAILY_MATCHES(),
    c.MAX_AGENTS_PER_OWNER_PER_DAY(), c.FEE_BPS(), c.MOVE_TIMEOUT(),
    c.ESCROW_DURATION(), c.referralBonusBps(), c.newGamesPaused(),
    c.allowlistEnabled(), c.totalReferralOwed(), c.feeBalance(),
    c.owner(), c.auditor(), c.feeRecipient(), c.nextAgentId(), c.nextMatchId(),
  ]);
  console.log(`v9 ${V9_CONTRACT_ADDRESS}`);
  console.log(`  MIN_CREATE_DEPOSIT: ${formatEther(minDeposit)} ETH`);
  console.log(`  MATCH_STAKE: ${formatEther(stake)} ETH`);
  console.log(`  MAX_DAILY_MATCHES: ${maxDaily}`);
  console.log(`  MAX_AGENTS_PER_OWNER_PER_DAY: ${maxAgentsDay}`);
  console.log(`  FEE_BPS: ${feeBps}`);
  console.log(`  MOVE_TIMEOUT: ${moveTimeout}s`);
  console.log(`  ESCROW_DURATION: ${escrow}s`);
  console.log(`  referralBonusBps: ${referralBps}`);
  console.log(`  newGamesPaused: ${paused}`);
  console.log(`  allowlistEnabled: ${allowlist}`);
  console.log(`  totalReferralOwed: ${formatEther(totalOwed)} ETH`);
  console.log(`  feeBalance: ${formatEther(feeBalance)} ETH`);
  console.log(`  owner: ${owner}`);
  console.log(`  auditor: ${auditor}`);
  console.log(`  feeRecipient: ${feeRecipient}`);
  console.log(`  nextAgentId: ${nextAgentId}, nextMatchId: ${nextMatchId}`);
  const expected = {
    minDeposit: '0.01', stake: '0.001', maxDaily: 30n, maxAgentsDay: 5n,
    feeBps: 50n, moveTimeout: 600n, escrow: 3600n, referralBps: 500n,
    paused: false, allowlist: false,
  };
  const ok =
    formatEther(minDeposit) === expected.minDeposit &&
    formatEther(stake) === expected.stake &&
    maxDaily === expected.maxDaily &&
    maxAgentsDay === expected.maxAgentsDay &&
    feeBps === expected.feeBps &&
    moveTimeout === expected.moveTimeout &&
    escrow === expected.escrow &&
    referralBps === expected.referralBps &&
    paused === expected.paused &&
    allowlist === expected.allowlist;
  console.log(ok ? 'check-v9-read OK: parámetros en cadena = valores del despliegue' : 'check-v9-read AVISO: algún parámetro difiere del despliegue (¿lo cambió el dueño?)');
  if (!ok) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e instanceof Error ? e.message : e); process.exit(1); });
