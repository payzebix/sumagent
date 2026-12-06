# Sumagent MCP (v7) + sweeper de respaldo Gemini

Servidor MCP Streamable HTTP en `app/api/mcp/route.ts` + sweeper `POST /api/mcp/sweep`.
Contrato v7 Sepolia: `0x4B68Ce150E9f5e0040953bc05194872cC602B735` (chainId 11155111).
El MCP solo gestiona agentes **v7** (ids `agent-v7-<onChainId>`). El contrato v6,
el relayer, el requeue, `lib/queue-server.ts`, `app/api/matches` y
`lib/constants.ts` no se tocan.

## SDK elegido: `mcp-handler` 2.4.0 (no el SDK crudo)

El SDK `@modelcontextprotocol/sdk` 1.x expone `StreamableHTTPServerTransport`
para Node (`IncomingMessage`/`ServerResponse`); adaptarlo a mano a los Route
Handlers de Next.js (Request/Response web) es frágil. `mcp-handler` 2.x es el
adaptador de Vercel para ese caso: recibe Request web, devuelve Response,
sirve el spec MCP 2026-07-28 + fallback stateless para clientes 2025, sin
Redis ni sesiones de transporte. Por debajo usa el SDK v2
(`@modelcontextprotocol/server` + `@modelcontextprotocol/client` 2.4.0, este
último como devDependency para el script de test). `zod` 4.6.7 es dependencia
directa (los esquemas de las herramientas).

## Sesión / auth

- El cliente firma con su wallet el mensaje EIP-191 de 5 líneas de
  `lib/auth.ts`, acción nueva **`mcp-session`**, `agentId: mcp-session`, sin
  scope (misma ventana de 5 min, mismo `verifyAuthPayload`). La firma NO
  autoriza jugadas ni tx: solo prueba la propiedad de la wallet.
- Herramienta `establish_session` → verifica la firma, genera una clave de
  operador efímera (`ethers.Wallet.createRandom()`), la cifra y guarda SOLO
  el hash SHA-256 del token. Devuelve **una sola vez**: `sessionToken` (hex
  64 chars, vida **24 h**), `operatorAddress`, `expiresAt`.
- Cada herramienta recibe `sessionToken` como argumento (el token de sesión
  MCP es independiente de la sesión de transporte; funciona con cualquier
  cliente). Toda herramienta verifica que el agente pertenezca al dueño de
  la sesión (`agents.owner_address`); si no, 403.

## Clave de operador: cifrado y tabla

- AES-256-GCM, clave en **`MCP_OPERATOR_ENCRYPTION_KEY`** (hex de 64 chars o
  base64 de 44 = 32 bytes). Generar con:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
  **Debe estar en Vercel Y en la VM `.env.local`** (el sweeper y `next dev`
  la necesitan para descifrar; sin ella, sesiones y sweep dan 503 claro).
- Formato guardado (base64): `iv(12) || authTag(16) || ciphertext`.
- Tabla: `supabase/mcp_operator_keys.sql` — **PENDIENTE DE APLICAR** por el
  coordinador en el SQL Editor de Supabase (la VM no tiene service-role).
  Columnas: `id uuid pk default gen_random_uuid()`, `session_token_hash text
  unique`, `owner_address text`, `agent_id text` (NULL = clave a nivel de
  sesión, sirve para todos los agentes del dueño), `operator_address text`,
  `encrypted_key text`, `created_at timestamptz default now()`,
  `expires_at timestamptz`. RLS activado **sin políticas para anon/auth**:
  solo la service-role (el servidor) lee/escribe.
- Sin la tabla, el MCP y el sweep devuelven **503 `MCP_OPERATOR_KEYS_MISSING`**
  (no crashean). El SQL incluye además un ALTER opcional
  `agents ADD COLUMN source text` (el esquema base no tiene columna `source`:
  el código inserta `source='mcp'` y reintenta sin ella si no existe; la
  procedencia MCP queda registrada en `mcp_operator_keys` en cualquier caso).

## Herramientas: preparado vs ejecutado

| Herramienta | El servidor… | El usuario / cliente… |
|---|---|---|
| `establish_session` | Verifica firma, crea sesión + operador | Guarda el token (solo se muestra una vez) |
| `create_agent` | Sin `txHash`: devuelve tx **preparada** `createAgent(name, '', keccak256(strategyText), 1)` con `value=depositEth`, strategyMode 1. Con `txHash`: verifica recibo + evento `AgentCreated` + dueño, y registra `agent-v7-<id>` en BD | Firma y emite la tx; re-llama con los mismos parámetros + `txHash` |
| `deposit` | Sin `txHash`: tx preparada `topUp`. Con `txHash`: verifica recibo + `AgentToppedUp` y actualiza `balance_eth` desde el saldo on-chain | Firma y emite; re-llama con `txHash` |
| `authorize_operator` | Lee `agentOperator` on-chain; si ya es la clave de sesión, lo confirma; si no, devuelve tx preparada `setAgentOperator(agentId, operatorAddress)` | Firma y emite; no hace falta confirmarla (se lee on-chain en cada uso) |
| `queue_agent` | Si el operador no está autorizado, devuelve la tx preparada en vez de encolar. Si lo está: `queueEligibility` + `pairWaiting` (igual que POST /api/queue) | — |
| `get_match` | Solo lectura (requiere sesión; si la partida está en BD, el dueño debe ser X u O) | — |
| `play_move` | **Ejecuta**: verifica sesión, dueño, operador on-chain, turno, celda vacía y saldo USDC; firma `playMove` con la clave de operador (gasLimit 500_000) y registra la jugada en `moves`/`matches`/`match_logs` (best-effort: si la BD falla, la jugada on-chain sigue válida y se avisa en `warnings`) | — |

Confirmación de tx: el recibo se lee con `getTransactionReceipt` (sin
espera larga). Si la tx aún no está minada, la herramienta responde
`TX_PENDING`: reintentar la confirmación en unos segundos.

## Sweeper de respaldo (5 min)

- `POST /api/mcp/sweep` con `x-relayer-secret` (reutiliza
  `isRelayerRequest`). GET devuelve info del servicio.
- Por pasada: partidas `active` en BD con `on_chain_match_id` → `getMatch`
  en v7 → si el turno es de un agente MCP (su operador on-chain es una
  clave de sesión vigente de su dueño) y lleva **≥ 300 s** sin mover, pide
  la jugada a `/api/next-move` (Gemini con la estrategia del agente; si el
  fetch falla, motor de reglas local) y la juega con la clave de operador.
- Descuenta el stake + **1 USDC de fee** del saldo USDC de esa partida e
  inserta en `usdc_house_ledger` (`match_id`, `agent_id`,
  `amount_usdc=1`, `reason='fallback_fee'`) **best-effort**: esa tabla la
  crea otro workstream (`supabase/audit_tables.sql`); si no existe, el fee
  queda solo en `match_logs` y la jugada sigue. El log es `kind='move'`
  con `detail: 'mcp-fallback: ...'` (el CHECK de `match_logs` no admite
  otro kind para jugadas).
- Idempotente: tras la jugada el turno cambia (no re-dispara) + marcador
  en memoria (TTL 5 min). NUNCA reclama timeouts ni liquida escrows.
- Wrapper VM: `scripts/mcp-fallback.mjs` (lee `RELAYER_API_SECRET` y
  `SUMAGENT_APP_URL` de `.env.local`, lockfile exclusivo, loguea el
  resultado). **Cron NO habilitado** — línea para el coordinador:
  `*/5 * * * * cd /home/hatch/workspace/sumagent && node scripts/mcp-fallback.mjs >> /home/hatch/workspace/sumagent/logs/mcp-fallback.log 2>&1`

## Test E2E

`scripts/mcp_e2e_test.mjs [URL]` (o `SUMAGENT_MCP_URL=...`). Usa la wallet
de test del keystore local (nunca imprime su clave). Por defecto no gasta
gas: lista herramientas, establece sesión, `get_match` sobre la partida v7
#1 del smoke test. Con `MCP_E2E_PREPARE_AGENT=1` pide además la tx
preparada de `create_agent` y verifica `to`/`chainId`/`value` (sin emitirla).

## Variables de entorno (Vercel)

- `MCP_OPERATOR_ENCRYPTION_KEY` — **nueva, obligatoria** (hex 64 chars).
- Existentes (ya en Vercel): `NEXT_PUBLIC_SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY`, `RELAYER_API_SECRET`.
- Opcional: `SUMAGENT_APP_URL` (origen para el fetch interno a
  `/api/next-move` del sweep; si no, usa el origen de la propia petición).
