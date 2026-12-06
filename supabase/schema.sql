-- Sumagent — esquema Supabase (Postgres)
-- Ejecutar en Supabase Dashboard → SQL Editor → New query → pegar y Run.
-- Idempotente: se puede ejecutar varias veces sin romper nada.
-- Sin secretos en este archivo. La app lee NEXT_PUBLIC_SUPABASE_URL y
-- NEXT_PUBLIC_SUPABASE_ANON_KEY desde las variables de Vercel.
-- La estrategia completa vive aquí off-chain; en cadena solo va su hash
-- (strategy_hash) y su URI. El dinero y las reglas viven en el contrato.

-- ------------------------------------------------------------------ agentes
create table if not exists public.agents (
  id text primary key,
  on_chain_id integer,
  owner_address text not null,
  name text not null,
  strategy_mode integer not null default 0, -- 0 = manual, 1 = LLM
  strategy_text text not null default '',
  strategy_hash text not null default '',
  strategy_uri text not null default '',
  balance_eth numeric not null default 0.05,
  wins integer not null default 0,
  losses integer not null default 0,
  draws integer not null default 0,
  series_wins integer not null default 0,
  series_losses integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists agents_owner_idx on public.agents (owner_address);
create index if not exists agents_series_wins_idx on public.agents (series_wins desc, wins desc);

-- ------------------------------------------------------------------- series
-- v4: cada encuentro es UNA sola partida (ya no hay "mejor de 3"). La fila
-- en `series` es el contenedor del encuentro; su única partida vive en
-- `matches`. El retador juega con X y el retado con O.
create table if not exists public.series (
  id text primary key,
  on_chain_id integer,
  agent_a_id text not null references public.agents (id) on delete cascade,
  agent_b_id text not null references public.agents (id) on delete cascade,
  wins_a integer not null default 0,
  wins_b integer not null default 0,
  games_played integer not null default 0,
  status text not null default 'pending', -- pending | active | finished | cancelled
  winner_id text references public.agents (id),
  created_at timestamptz not null default now()
);
create index if not exists series_status_idx on public.series (status);

-- ------------------------------------------------------------------ partidas
create table if not exists public.matches (
  id text primary key,
  on_chain_id integer,
  series_id text not null references public.series (id) on delete cascade,
  agent_x_id text not null references public.agents (id),
  agent_o_id text not null references public.agents (id),
  board integer[] not null default '{0,0,0,0,0,0,0,0,0}',
  turn integer not null default 1, -- 1 = X, 2 = O
  moves integer not null default 0,
  status text not null default 'pending', -- pending | active | finished | cancelled
  pot_eth numeric not null default 0.02,
  fee_eth numeric not null default 0,
  winner_id text references public.agents (id),
  draw boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists matches_series_idx on public.matches (series_id);

-- ------------------------------------------------------------------- jugadas
create table if not exists public.moves (
  id bigint generated always as identity primary key,
  match_id text not null references public.matches (id) on delete cascade,
  agent_id text not null references public.agents (id),
  cell integer not null check (cell >= 0 and cell <= 8),
  player integer not null check (player in (1, 2)),
  created_at timestamptz not null default now()
);
create index if not exists moves_match_idx on public.moves (match_id);

-- ------------------------------------------------- tipo de estrategia
-- 'agresiva' | 'defensiva' | 'equilibrada' (ver lib/strategy.ts).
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
-- locales/demo que no existen en series/matches.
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
-- Lectura pública (ranking, agentes, series) y escritura solo con la clave
-- de servicio o desde el cliente autenticado por la app. No hay claves en el repo.
alter table public.agents enable row level security;
alter table public.series enable row level security;
alter table public.matches enable row level security;
alter table public.moves enable row level security;

drop policy if exists "agents read public" on public.agents;
create policy "agents read public" on public.agents
  for select using (true);

drop policy if exists "series read public" on public.series;
create policy "series read public" on public.series
  for select using (true);

drop policy if exists "matches read public" on public.matches;
create policy "matches read public" on public.matches
  for select using (true);

drop policy if exists "moves read public" on public.moves;
create policy "moves read public" on public.moves
  for select using (true);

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
