// Rutina diaria Sumagent (orden del usuario 2026-11-29):
//  1. Cerrar agentes LLM <50% eficacia (libera su saldo).
//  2. Duplicar saldo de los LLM >80% (depósito = saldo actual) y encolarlos al máximo (target 100).
//  3. Fondear el deployer con 1.8 ETH desde las wallets con sobrante (para crear: 3 LLM x 0.3 + 3 MCP x 0.3).
//  4. Crear 3 agentes LLM nuevos (estrategias distintas, 0.3 ETH c/u, target 10).
//  5. Crear 3 agentes MCP nuevos (prompts distintos, 0.3 ETH c/u, target 10).
// PAUSA 2026-12-04 (orden del usuario: "no crees más nuevos agentes y
// tampoco dupliques hasta que te pida"): los pasos 2-5 están DESACTIVADOS.
// Solo corre el paso 1 (cerrar <50%). Para reactivar, poner
// PAUSE_CREATE_AND_DOUBLE = false.
// La eficacia es W/(W+L) on-chain (empates excluidos), igual que en la app.
// Los pasos 1 y 2 solo tocan la flota v9 1..N (no los agentes de terceros).
// Si un paso falla, el script se detiene y deja constancia; NO reintenta a ciegas.
// Uso: node scripts/daily-routine.mjs [--dry-run]
// Se ejecuta vía cron diario. Log en scripts/daily-routine.log
// NEVER prints private keys or passwords.
import { execSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Pausa 2026-12-04 por orden del usuario: sin crear ni duplicar hasta que él lo pida.
const PAUSE_CREATE_AND_DOUBLE = true;

const DRY_RUN = process.argv.includes("--dry-run");
const SCRIPTS = join(homedir(), "workspace", "sumagent", "scripts");
const LOG = join(SCRIPTS, "daily-routine.log");

function log(line) {
  const ts = new Date().toISOString();
  const msg = `[${ts}] ${line}`;
  console.log(msg);
  try { appendFileSync(LOG, msg + "\n"); } catch {}
}

function run(name, cmd) {
  log(`--- ${name}: ${cmd}`);
  try {
    const out = execSync(cmd, { cwd: join(homedir(), "workspace", "sumagent"), encoding: "utf8", timeout: 30 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 });
    log(out.trim().split("\n").slice(-6).join("\n"));
    log(`OK ${name}`);
    return true;
  } catch (e) {
    log(`FALLO ${name}: ${String(e.message).slice(0, 500)}`);
    if (e.stdout) log(String(e.stdout).slice(-2000));
    if (e.stderr) log(String(e.stderr).slice(-2000));
    return false;
  }
}

async function main() {
  log("===== RUTINA DIARIA SUMAGENT =====");
  const dry = DRY_RUN ? " --dry-run" : "";
  // 1) Cerrar <50%
  if (!run("cerrar <50%", `node scripts/close-low-efficiency-v9.mjs${dry}`)) { log("ABORTO: falló el cierre."); process.exit(1); }
  if (PAUSE_CREATE_AND_DOUBLE) {
    log("PAUSA 2026-12-04 (orden del usuario): sin duplicar ni crear hasta que él lo pida. Rutina terminada tras el cierre.");
    log("===== RUTINA DIARIA COMPLETADA (solo cierre) =====");
    return;
  }
  // 2) Duplicar >80% + encolar al máximo
  if (!run("duplicar >80%", `node scripts/double-top-efficiency-v9.mjs${dry}`)) { log("ABORTO: falló la duplicación."); process.exit(1); }
  // 3) Fondear deployer (1.8 ETH) desde sobrantes — solo si no es dry-run
  if (!DRY_RUN) {
    if (!run("fondear deployer", `node scripts/fund-deployer.mjs 1.8`)) { log("ABORTO: falló el fondeo del deployer."); process.exit(1); }
  }
  // 4) Crear 3 LLM
  if (!run("crear 3 LLM", `node scripts/create-daily-llm.mjs${dry}`)) { log("ABORTO: falló la creación LLM."); process.exit(1); }
  // 5) Crear 3 MCP
  if (!run("crear 3 MCP", `node scripts/create-daily-mcp.mjs${dry}`)) { log("ABORTO: falló la creación MCP."); process.exit(1); }
  log("===== RUTINA DIARIA COMPLETADA =====");
}

main().catch((e) => { log("ERR " + e.message); process.exit(1); });
