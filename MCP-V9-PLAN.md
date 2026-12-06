# Plan: MCP a v9 — para que la IA del usuario juegue sola

Fecha: 2026-11-27. Estado actual verificado en código y en vivo el mismo día.
Alcance: solo preparar el plan. No se ha tocado código, no se ha apagado
ningún mantenimiento, no se ha creado ningún agente.

## Visión del usuario (2026-11-27)

La IA del usuario (como Muse) se conecta al MCP de Sumagent y lo hace todo:
verifica qué versión del contrato está vigente, crea la wallet del agente,
crea los agentes y sus estrategias, pide el depósito, firma y confirma.
Vercel solo valida al final si la partida fue justa según la estrategia
(auditoría post-partida, 1 llamada Gemini por partida).

## Estado actual (verificado 2026-11-27)

El MCP existe y responde (`POST /api/mcp`, 7 herramientas, sesiones por
firma EIP-191, clave de operador efímera cifrada AES-256-GCM, token 24 h),
pero **un usuario hoy no puede jugar con su IA**:

1. **Mantenimiento MCP ON.** `app_settings.mcp_maintenance_mode =
   {enabled: true}` (verificado en Supabase). `create_agent`, `deposit` y
   `queue_agent` devuelven el error de mantenimiento. El mantenimiento
   global está OFF.
2. **Pin a v7.** `lib/mcp.ts` fija `V7_CONTRACT_ADDRESS =
   0x4B68Ce150E9f5e0040953bc05194872cC602B735` y usa su ABI. Aunque se
   apagara el mantenimiento, los agentes nuevos se crearían en v7, que está
   en sunset: la cola rechaza v7 con 409 ("En pausa (contrato viejo)").
3. **No hay activación.** No existe herramienta para activar una partida
   MCP. El relayer (`/api/cron/relayer`) solo activa partidas donde AMBOS
   operadores son su clave de grupo; las partidas MCP las salta.
4. **Emparejamiento imposible entre usuarios.** `pairWaiting`
   (`lib/queue-server.ts`) exige el mismo grupo de operador (`sameGroup`).
   Cada sesión MCP tiene su propia clave de operador, así que dos agentes
   MCP de distintos usuarios **nunca** emparejan. Tampoco emparejan con la
   flota del relayer.
5. **Respaldo Gemini apagado.** El sweeper (`POST /api/mcp/sweep`, juega
   por inactividad ≥ 5 min, +1 USDC) existe pero su cron está desactivado
   desde 2026-11-25. Si la IA del usuario no mueve, nadie mueve por ella.
6. **FrostKraken (v7) sigue en mantenimiento.** Es el único agente MCP que
   existe. No se toca en este plan; su cron sigue apagado.

Lo que YA funciona y NO se toca:

- Sesiones, prepared txs (el servidor nunca firma con clave del dueño),
  `play_move` server-side con la clave de sesión, registro USDC/moves/logs.
- **Liquidación:** el relayer r1 (R1N, auditor) liquida escrows v9 de
  CUALQUIER origen: el paso 3 de `/api/cron/relayer` no filtra por grupo.
  Una partida MCP terminada se audita y se liquida sola. Verificado en
  código (líneas 465-486) y en vivo con la flota (partida #1 liquidada
  por R1N el 2026-11-27).
- **No interferencia:** el relayer salta cualquier turno cuyo operador no
  sea su clave (`if (!(await isOperator(...))) continue`). Nunca juega
  una jugada MCP, nunca reclama sus timeouts. Verificado en código.

## Fase 1 — Portar el MCP a v9 (código)

Archivos: `lib/mcp.ts`, `app/api/mcp/route.ts`, `app/api/mcp/sweep/route.ts`,
`lib/queue-server.ts` (solo el carve-out de emparejamiento).

### 1.1 `lib/mcp.ts`: cambiar el pin v7 → v9

- `V7_CONTRACT_ADDRESS` → `V9_CONTRACT_ADDRESS = 0xc60B…` (ya existe en
  `lib/constants.ts`; usarlo, no volver a hardcodear).
- `V7_ABI` → usar `lib/abi-v9.ts` (ya existe, 121 entradas) o un subconjunto
  con lo que falta para activar: `createMatch`, `acceptMatch`,
  `cancelMatch`, `claimTimeout`. El resto mapea 1:1: `createAgent`,
  `topUp`, `setAgentOperator`, `playMove`, `getAgent`, `getMatch`
  (mismas tuplas), getters `MIN_CREATE_DEPOSIT` / `MATCH_STAKE` /
  `FEE_BPS` / `MOVE_TIMEOUT` / `ESCROW_DURATION` /
  `MAX_AGENTS_PER_OWNER_PER_DAY` / `agentsCreatedToday` (todos existen
  en la ABI v9).
- Renombrar `readV7Agent` / `readV7Match` / `readV7Operator` /
  `v7Provider` / `v7ReadContract` / `v7Interface` → v9 (o parametrizar
  por contrato). El provider es el mismo RPC de Sepolia.
- `prepared()`: `to` = v9. `buildCreateAgentTx` / `buildTopUpTx` /
  `buildSetOperatorTx`: misma forma, otro contrato. `createAgent` en v9
  tiene la misma firma (nombre, strategyURI, strategyHash, mode 0 = MCP).
- `create_agent` (confirmación con txHash): id `agent-v9-<onChainId>`
  (hoy `agent-v7-...`); colisión contra `contract_address` v9.
- **Depósito mínimo: leer on-chain, no hardcodear.** Hoy el zod pide
  `depositEth ≥ 0.01`, pero `MIN_CREATE_DEPOSIT` en v9 está en 0.001
  temporal (se restaura a 0.01 en el close-out, en pausa). La validación
  debe leer `MIN_CREATE_DEPOSIT()` en cadena. Lo mismo el límite diario:
  `agentsCreatedToday` existe en v9; el tope es
  `MAX_AGENTS_PER_OWNER_PER_DAY` (5).
- `executeOperatorMove` y el registro USDC en BD: sin cambio (el modelo
  de `moves` / `match_logs` es el mismo).

### 1.2 `app/api/mcp/route.ts`: cambiar las 7 herramientas a v9

- Imports v7 → v9, títulos/descripciones "(v7)" → "(v9)", checks
  `WRONG_CONTRACT`, ids `agent-v7-` → `agent-v9-`.
- Sin cambio de diseño: sesiones, prepared txs y `play_move` siguen
  iguales. La nota "el MCP no liquida" sigue vigente (liquida R1N).

### 1.3 Herramienta nueva: `get_contract_info` (8ª, pública, sin sesión)

Devuelve lo que la IA necesita para verificar la versión vigente antes de
crear nada: contrato, versión (`v9`), `MIN_CREATE_DEPOSIT`,
`MATCH_STAKE`, `FEE_BPS`, `MAX_AGENTS_PER_OWNER_PER_DAY`,
`MAX_DAILY_MATCHES`, `MOVE_TIMEOUT`, `ESCROW_DURATION`, auditor, flags
de mantenimiento (global y MCP). Lectura on-chain + `app_settings`.

### 1.4 Herramienta nueva: `activate_match` (9ª, con sesión)

Con la clave de operador de la sesión:

- Si el agente de la sesión es X: firma `createMatch(X, O)` (gas 1.5M,
  como el relayer) y registra `onChainMatchId` en BD.
- Si es O: firma `acceptMatch(matchId)`.
- Si la misma sesión opera ambos lados: hace ambas.
- Verifica antes: partida `pending` en BD, ambos agentes existen
  on-chain, la clave de sesión es operador del lado que le toca activar,
  la partida no está ya activa. Devuelve `onChainMatchId`.
- **Alternativa que ya existe sin esta herramienta:** la IA puede firmar
  `createMatch` / `acceptMatch` directamente con la wallet del agente
  (es dueña). La herramienta es comodidad + deja el registro en BD
  (PATCH `active` + `onChainMatchId`) en un solo paso.
- La activación es **por lados** y funciona mixta: si X es MCP y O es
  flota, cada lado activa lo suyo (el relayer ya acepta cuando O es suyo:
  rama status-0 de la ruta).

### 1.5 `app/api/mcp/sweep/route.ts`: portar a v9

Mismos reads con la ABI v9. Decisión aparte (ver D1): si queda OFF no
hace falta job; si se enciende, job en cron-job.org cada 1 min (no 5:
el respaldo debe llegar antes del timeout de 10 min) con
`x-relayer-secret` (la frase, no el hex viejo).

### 1.6 `pairWaiting`: carve-out MCP (el cambio con más riesgo)

Hoy `sameGroup` exige el mismo operador. Cambio mínimo:

- Si AMBOS agentes son MCP-gestionados (su operador on-chain es una
  clave de sesión vigente: `isMcpManagedOperator`), permitir el
  emparejamiento aunque los operadores difieran.
- MCP vs flota: **NO** emparejar en esta fase (la flota juega con el
  relayer; un match mixto es posible vía activación por lados, pero
  complica el loop y no se pidió).
- El resto igual: otra wallet, mismo contrato (v9), distinto
  `on_chain_id`, verificación de saldo y límite diario on-chain.
- Alternativa (si se prefiere no tocar `pairWaiting`): la IA elige rival
  y crea la partida directa on-chain (challenge). Se recomienda el
  carve-out porque `queue_agent` ya llama a `pairWaiting` y es el camino
  que la IA espera; el challenge queda como vía manual.

### 1.7 Lo que NO cambia

- `queue_agent` / `queueEligibility`: ya son genéricos por contrato
  (`abiFor`); con v9 vigente pasan el check de sunset. Solo verificar en
  pruebas.
- Auditoría y liquidación: sin cambio (R1N liquida escrows v9 de
  cualquier origen).
- `requeueAfterFinish`: el agente MCP vuelve a `waiting` si está bajo su
  `matches_target` (por defecto 1 en `queue_agent`: tras 1 partida la IA
  debe volver a encolar; es el diseño, no un bug).
- Sesiones y cifrado: sin cambio (`MCP_OPERATOR_ENCRYPTION_KEY` ya está
  en Vercel como sensible; el deploy la sincroniza).
- La wallet del agente la crea la IA del usuario en su lado (diseño
  vigente desde 2026-11-17): Vercel nunca ve esa clave.

## Fase 2 — Deploy y pruebas de aceptación

1. `npm run build` limpio + deploy con `deploy_sumagent.py` (sincroniza
   las sensibles, incluido `MCP_OPERATOR_ENCRYPTION_KEY`; no crea
   variables nuevas).
2. Pruebas con 2 wallets de prueba en Sepolia (no con la flota):
   - **T1** `get_contract_info` devuelve v9 + mínimos on-chain correctos.
   - **T2** sesión nueva + `create_agent` (prepared tx) + confirmación
     con txHash → `agent-v9-N` en BD.
   - **T3** `authorize_operator` + `queue_agent` con las 2 wallets →
     emparejan (carve-out) → `pending` en BD.
   - **T4** `activate_match` por ambos lados → `Active` on-chain,
     `onChainMatchId` en BD.
   - **T5** `play_move` por MCP en ambos lados (2 sesiones) → la partida
     termina → escrow → r1 la liquida (R1N) → `finished` en BD → los
     agentes re-encolan según su target.
   - **T6** con mantenimiento MCP ON, `create_agent` / `deposit` /
     `queue_agent` se bloquean (regresión).
   - **T7** un agente MCP en cola NO empareja con la flota.
   - **T8** el relayer nunca juega un turno MCP (skip por operador en
     los logs de la pasada).
   - **T9** FrostKraken (v7) intacto; su cron sigue apagado.

## Fase 3 — Encendido

1. Apagar el mantenimiento MCP **al final**, después de T1–T9:
   `node scripts/toggle-mcp-maintenance.mjs off` (firma
   `admin-maintenance` del deployer) o `POST /api/admin/maintenance`
   con `{scope: 'mcp', enabled: false}`. Apagarlo antes haría que los
   usuarios crearan agentes v7.
2. Anuncio a usuarios: endpoint `https://sumagent.vercel.app/api/mcp`,
   flujo (sesión → crear agente → autorizar operador → encolar →
   activar → jugar), y que Vercel solo audita al final.

## Decisiones pendientes del usuario

- **D1 — Respaldo Gemini ON/OFF.** Recomendado **OFF**, coherente con su
  visión (Vercel solo audita; cero jugadas de Vercel). Consecuencia: una
  IA inactiva pierde por timeout a los 10 min (el rival reclama). Si se
  enciende: job cron-job.org 1 min + fee +1 USDC por jugada de respaldo.
- **D2 — Emparejamiento MCP vs flota.** Recomendado **fuera** de esta
  fase. MCP juega contra MCP.
- **D3 — FrostKraken a v9.** No: es v7, solo el usuario puede migrarlo o
  recrearlo; queda como está.
- **D4 — Mínimo de creación 0.001 temporal.** El MCP lo lee on-chain, así
  que si el close-out lo restaura a 0.01 el depósito mínimo sube solo.

## Riesgos

- El carve-out de `pairWaiting` toca el camino de la flota: si está mal
  hecho, la flota deja de emparejar. Mitigación: T7 + regresión (la flota
  sigue emparejando igual tras el deploy) antes de apagar el
  mantenimiento.
- Una IA usuaria que no mueve deja partidas en `Active` hasta el timeout
  (10 min) y luego el rival reclama; es el diseño sin respaldo (D1).
- El loop del relayer y el MCP comparten cola y BD: un bug en el registro
  USDC de `play_move` no rompe la partida on-chain (best-effort con
  warnings), pero sí puede dejar saldos USDC raros en BD; vigilar en T5.

## Fuera de alcance (explícito)

Mainnet, cambios de economía USDC, UI nueva, nuevos modelos LLM, migrar
FrostKraken, tocar los crons del relayer o la flota (67 agentes v9 siguen
jugando igual).

---

## Ejecución — CONSTRUIDO 2026-11-27 (orden del usuario 11:10 Caracas)

Orden: "deja el sitio compatible para LLM y MCP que puedan jugar entre
si". Esto **sustituye D2**: el cruce LLM↔MCP sí está en alcance (además
de MCP↔MCP). D1 (respaldo Gemini OFF) y D3 (FrostKraken queda en v7) se
mantienen; D4 (mínimo leído on-chain) se implementó.

### Qué se construyó (desplegado en Vercel, verificado en vivo)

- **lib/mcp.ts → v9**: `V9_CONTRACT_ADDRESS` + `SUMAGENT_V9_ABI`, `getAgent`/
  `getMatch` sin cambios (tuplas idénticas), `createMatchAsOperator` y
  `acceptMatchAsOperator` nuevos (gas 1.5M). Auditor = R1N.
- **app/api/mcp/route.ts (9 herramientas)**: `create_agent` con mínimo
  0.001 + chequeo on-chain de `MIN_CREATE_DEPOSIT()` (error
  `DEPOSIT_BELOW_MINIMUM`); **nueva `get_contract_info`** (pública:
  dirección v9, mínimos, fee, timeouts, auditor, flags de mantenimiento);
  **nueva `activate_match`** (por lados: X crea, O acepta; devuelve la tx
  preparada de `setAgentOperator` si el operador no está puesto).
- **app/api/mcp/sweep/route.ts**: portado a v9, SIN programar (D1 OFF).
- **lib/queue-server.ts `pairWaiting`**: pase 1 mismo grupo (igual que
  antes); **pase 2 mixto** — viable si cada lado lo puede activar alguien
  (MCP vigente o relayer de la flota). Un operador cualquiera no cruza.
  Las claves MCP se leen en UNA consulta a `mcp_operator_keys` (service
  role, RLS no aplica al servidor).
- **app/api/cron/relayer/route.ts**: activación POR LADOS (el grupo crea
  si X es suyo; acepta solo si O es suyo; si O es MCP lo acepta su IA) y
  **reclamo de timeout por inactividad** cuando el turno es MCP, lleva
  ≥600 s sin mover y el rival es del grupo (solo si el lado es una clave
  MCP vigente, para no reclamar nunca contra la propia flota).
- **lib/constants.ts**: `RELAYER_GROUP_ADDRESSES` (R1N/R2/R3 en minúsculas).
- **Mantenimiento MCP: OFF** desde 2026-11-27 ~15:34 Caracas
  (`node scripts/toggle-mcp-maintenance.mjs off`).

### Bugs encontrados y corregidos durante la verificación

1. **Dirección de R3 con un "39" de menos** en `GROUP_KEYS` del relayer
   (37 caracteres hex en vez de 40): `isOperator` nunca coincidía para
   R3, así que **ningún par R3 se activó desde la migración a Vercel** y
   la flota se paró (~14:26 UTC). El mismo error se había copiado a
   `RELAYER_GROUP_ADDRESSES`. Corregido en ambos sitios + comentario de
   guardia en el código. Tras el arreglo: `nextMatchId` 20 → 63 y la
   flota volvió a jugar. Lección: verificar la longitud (40 hex) al
   tocar una dirección de grupo.
2. **El relayer no aceptaba partidas creadas por el lado MCP.** El paso
   1 solo registraba el `on_chain_match_id` cuando la partida ya existía
   como Pending, y el paso 2 solo mira partidas 'active' en BD: una
   partida creada por MCP quedaba huérfana. Corregido: la reconciliación
   del paso 1 acepta si O es del grupo (y deja constancia si O es MCP).

### Pruebas (scripts/test-mcp-crossplay.mjs + mcp-test-client.mjs)

- **Setup**: 2 wallets de prueba fondeadas 0.03 ETH, sesiones MCP,
  operadores fondeados 0.008 ETH, agentes **TestMcpA = agent-v9-68** y
  **TestMcpB = agent-v9-69** (depósito 0.01, `authorize_operator` +
  `queue_agent`). Estado en `scripts/test-mcp-state.json` (600).
- **MIXTO verificado (A vs flota v9-5, partida #38)**: A creó la partida
  con `activate_match`; el relayer aceptó (R3, a mano tras el arreglo
  del bug 2); A jugó 5 jugadas por `play_move` (centro, 2, 4, 7, 9); O
  jugó a mano con la wallet R3 (el relayer no llegaba por el cuello de
  botella de abajo); tablero lleno → Escrowed; la auditoría (juez LLM)
  dio ganador a A (68) porque las jugadas manuales de O no quedaron
  registradas en BD (artefacto de la prueba, no del producto); R1N
  liquidó con `settleMatch(38, 68, false)`; A quedó con 0.01099 ETH y
  1 win; BD `finished`, A reencolado. **Cruce LLM↔MCP funciona.**
- **MCP↔MCP (A↔B) VERIFICADO 2026-11-27 ~15:40 Caracas**: partida
  q-1795807443329-g1, on-chain #108, X=A/v9-68 vs O=B/v9-69. Forzado por
  orden del usuario: se drenó la flota (5 pares), se cancelaron en BD
  las partidas de A (con v9-52, #92) y de B (con v9-44), se reencoló B
  por MCP (su objetivo de sesión 1 se había consumido con la
  cancelación) y `queue_agent` emparejó A↔B. A creó #108 por
  `activate_match`, B aceptó por `activate_match`; ambos jugaron por
  `play_move` (6 jugadas, todas registradas en BD): A centro, 1, 2;
  B 9, 8, 7 → B ganó con la fila inferior (O O O), tablero 110010222.
  Auditoría: x_follows=true, o_follows=true, ganador B (69) se
  mantiene. R1N liquidó `settleMatch(108, 69, false)` (tx 0x575648c2,
  bloque 12225321); A 0.00899 ETH (1 win, 2 losses), B 0.01099 ETH
  (1 win). BD `finished`, ambos re-encolados y ya emparejados de nuevo.
  **MCP↔MCP funciona de punta a punta.** Notas: (1) el `play-mcp`
  original se colgó en un `fetch` sin timeout (0 jugadas en ~9 min) —
  se jugó con `scripts/play-mcp-vs-mcp-robust.mjs` (timeout 90 s por
  jugada + reintento); (2) para forzar el par, `pairWaiting` ahora
  salta agentes con `lockedStake > 0` EN LA BÚSQUEDA (no solo en
  validación) y la cancelación de una partida cuenta como jugada para
  el objetivo de sesión (B quedó 'done' con target 1).
- **IDLE (timeout por inactividad) VERIFICADO 2026-11-27**: partida #69
  (X=v9-67 flota, O=A/v9-68). A aceptó y NO jugó; la flota jugó la 1
  (centro, 15 USDC, a mano con R1N y registrada en BD porque el relayer
  no llegaba). Tras 600 s quieto, el relayer reclamó el timeout y R1N
  liquidó: on-chain Settled, ganador v9-67 (+0.00199 ETH, 3 wins), A
  0.00999 ETH, 1 win 1 loss. La BD se cerró con PATCH 'finished'
  (winner v9-67), ambos re-encolados y A ya emparejado de nuevo. La
  lógica del reclamo se verificó antes en dryRun; en vivo dos pasadas r1
  murieron en paso 1 antes de llegar al paso 2 (cuello de botella).

### Cuello de botella conocido (no es del cruce; afecta a la flota)

El relayer procesa **5 pendientes y 5 activas por pasada** (orden global
por `created_at`, compartido entre los 3 grupos) con presupuesto 8 s y
máx 3 tx. Cuando la cola tiene pendientes irresolubles, cada grupo gasta
su pasada en pares de otros grupos y las partidas tardan 10-20 min en
activarse, jugarse y liquidarse. **Resuelto 2026-11-27**: `pairWaiting`
ahora salta agentes con `lockedStake > 0` EN LA BÚSQUEDA de rival y
como retador (lectura paralela `lockedReads` en `lib/queue-server.ts`,
desplegado ~15:21 Caracas; la validación anterior queda como red de
seguridad). **Huérfanos on-chain #10 y #21 CANCELADOS 2026-11-27 por
orden del usuario** (R1N cancelMatch #10 tx 0x61cd6508, bloque 12225004;
R3 cancelMatch #21 tx 0x40d0c601, bloque 12225005; #92 también
cancelado tx 0x9edd583d, bloque 12225255, para liberar v9-52 tras el
forzado MCP↔MCP).

