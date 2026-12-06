-- Sumagent — migración 2026-11-15: cola de espera, logs en vivo y límites
-- Ejecutar en Supabase Dashboard → SQL Editor → New query → pegar y Run.
-- Idempotente: se puede ejecutar varias veces sin romper nada.
-- ORDEN: esta es la ÚNICA migración nueva; va después de schema.sql (que ya
-- crea agents/series/matches/moves). Si schema.sql ya se corrió antes, solo
-- hace falta correr ESTE archivo.
-- NO hay secretos en este archivo.

-- ------------------------------------------------- tipo de estrategia
-- Columna opcional en agents: 'agresiva' | 'defensiva' | 'equilibrada'.
alter table public.agents
  add column if not exists strategy_type text
  check (strategy_type is null or strategy_type in ('agresiva', 'defensiva', 'equilibrada'));

-- ------------------------------------------- regeneraciones LLM (3/día)
create table if not exists public.strategy_regenerations (
  agent_id text not null,
  day date not null,
  count integer not null default 0 check (count >= 0),
  updated_at timestamptz not null default now(),
  primary key (agent_id, day)
);

-- ------------------------------------------------------- logs en vivo
-- Sin claves foráneas a propósito: los ids de serie/partida pueden ser
-- locales/demo (p. ej. local-s-...) que no existen en series/matches.
create table if not exists public.match_logs (
  id bigint generated always as identity primary key,
  match_id text not null,
  series_id text not null,
  agent_id text,
  kind text not null check (kind in ('game_start', 'move', 'win', 'draw', 'timeout', 'game_end')),
  cell integer check (cell is null or (cell >= 0 and cell <= 8)),
  board integer[],
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists match_logs_series_idx on public.match_logs (series_id, created_at);
create index if not exists match_logs_match_idx on public.match_logs (match_id, created_at);

-- ------------------------------------------------------- cola de espera
create table if not exists public.match_queue (
  agent_id text primary key,
  owner_address text not null default '',
  balance_eth numeric not null default 0,
  status text not null default 'waiting' check (status in ('waiting', 'matched')),
  enqueued_at timestamptz not null default now()
);
create index if not exists match_queue_waiting_idx
  on public.match_queue (status, enqueued_at);

-- ------------------------------------------------------------------------ RLS
-- Lectura pública (la cola y los logs se ven en la home y en la arena);
-- la escritura pasa por la service-role key del servidor (rutas /api/*),
-- nunca desde el cliente con la clave anónima.
alter table public.strategy_regenerations enable row level security;
alter table public.match_logs enable row level security;
alter table public.match_queue enable row level security;

drop policy if exists "strategy_regenerations read public" on public.strategy_regenerations;
create policy "strategy_regenerations read public" on public.strategy_regenerations
  for select using (true);

drop policy if exists "match_logs read public" on public.match_logs;
create policy "match_logs read public" on public.match_logs
  for select using (true);

drop policy if exists "match_queue read public" on public.match_queue;
create policy "match_queue read public" on public.match_queue
  for select using (true);
