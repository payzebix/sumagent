-- Sumagent MCP — claves de operador por sesión (v7).
-- Ejecutar en Supabase Dashboard → SQL Editor → New query → pegar y Run.
-- Idempotente: se puede ejecutar varias veces sin romper nada.
-- PENDIENTE DE APLICAR por el coordinador (la VM no tiene service-role).
-- Sin la tabla, el servidor MCP y el sweeper devuelven 503
-- MCP_OPERATOR_KEYS_MISSING (degradan, no crashean).
--
-- Seguridad:
-- - La clave privada del operador NUNCA se guarda en claro: se cifra con
--   AES-256-GCM (clave en MCP_OPERATOR_ENCRYPTION_KEY, 64 hex) y solo se
--   guarda el HASH SHA-256 del token de sesión (el token en claro solo se
--   muestra una vez, al crear la sesión). Si se filtra la BD, no se pueden
--   recuperar ni el token ni la clave privada.
-- - RLS activado y SIN políticas de lectura/escritura para anon/auth: solo
--   la service-role (el servidor, vía supabaseServer) puede leer/escribir.
--   No hay políticas `using (true)`: el cliente nunca toca esta tabla.

create table if not exists public.mcp_operator_keys (
  id uuid primary key default gen_random_uuid(),
  session_token_hash text not null unique,
  owner_address text not null,
  agent_id text, -- NULL: clave a nivel de sesión (sirve para todos los agentes del dueño)
  operator_address text not null,
  encrypted_key text not null, -- base64(iv 12 || authTag 16 || ciphertext) AES-256-GCM
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists mcp_operator_keys_owner_idx
  on public.mcp_operator_keys (owner_address, expires_at);
create index if not exists mcp_operator_keys_operator_idx
  on public.mcp_operator_keys (operator_address, expires_at);

alter table public.mcp_operator_keys enable row level security;
-- Sin políticas para anon/authenticated: solo service-role. (Postgres: con
-- RLS activado y sin políticas, anon/auth no pueden leer ni escribir.)

-- Limpieza: las sesiones caducadas se pueden borrar sin riesgo (el token ya
-- no valida y la clave de operador deja de usarse). Opcional, manual:
--   delete from public.mcp_operator_keys where expires_at < now();

-- ------------------------------------------------------------------ opcional
-- Procedencia MCP en agents: el esquema base de agents NO tiene columna
-- `source`. Si se quiere registrar 'mcp' en los agentes creados por MCP,
-- aplicar este ALTER (idempotente). El código inserta con source='mcp' y
-- reintenta sin ella si la columna no existe, así que NO es obligatorio.
alter table public.agents
  add column if not exists source text;
