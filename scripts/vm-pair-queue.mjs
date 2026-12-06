// Empareja la cola de espera en la VM (puerto de POST /api/queue/pair).
// Uso: node scripts/vm-pair-queue.mjs
// Sale 0 siempre que el emparejamiento se ejecute (empareje o no); 1 si
// falla por error. Nunca imprime secretos.
import { runPairQueue } from './vm-relayer-lib.mjs';

const ts = () => new Date().toISOString();
try {
  const result = await runPairQueue();
  console.log(JSON.stringify({ ts: ts(), ...result }, null, 2));
  process.exit(0);
} catch (e) {
  console.error(JSON.stringify({ ts: ts(), ok: false, fatal: String(e?.message || e).slice(0, 300) }));
  process.exit(1);
}
