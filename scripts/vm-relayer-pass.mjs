// Una pasada del relayer de Sumagent en la VM (puerto de la ruta Vercel
// app/api/cron/relayer/route.ts). Uso:
//   node scripts/vm-relayer-pass.mjs --group r1|r2|r3|rmcp [--dry-run]
// Sale 0 si la pasada terminó limpia (aunque haya acciones o TxPending),
// 1 si hubo un error FATAL o una acción ERROR. Nunca imprime secretos.
import { runRelayerPass } from './vm-relayer-lib.mjs';

const args = process.argv.slice(2);
const groupArg = args.find((a) => a.startsWith('--group='));
const group = (groupArg ? groupArg.slice('--group='.length) : args[args.indexOf('--group') + 1] || '').toLowerCase();
const dryRun = args.includes('--dry-run');
const ts = () => new Date().toISOString();

if (!['r1', 'r2', 'r3', 'rmcp'].includes(group)) {
  console.error(`[${ts()}] uso: node scripts/vm-relayer-pass.mjs --group r1|r2|r3|rmcp [--dry-run]`);
  process.exit(2);
}

try {
  const result = await runRelayerPass(group, { dryRun });
  console.log(JSON.stringify({ ts: ts(), ...result }, null, 2));
  const hasError = result.actions.some((a) => a.startsWith('ERROR') || a.startsWith('FATAL'));
  process.exit(result.ok && !hasError ? 0 : 1);
} catch (e) {
  console.error(JSON.stringify({ ts: ts(), ok: false, group, dryRun, fatal: String(e?.message || e).slice(0, 300) }));
  process.exit(1);
}
