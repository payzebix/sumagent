-- Auditoría post-partida v7 + libro de la casa (USDC off-chain).
-- Aplicar en el Supabase dashboard (SQL editor), proyecto AseMarket
-- (ewjarnembeuhselidlng). NO se puede aplicar desde la VM (sin
-- service-role local). Idempotente: todo con IF NOT EXISTS.
--
-- 1) usdc_house_ledger: cada USDC que va a la casa, con su motivo.
--    - 'match_fee': fee normal del bote (0.5% desde v7; antes 1.5%).
--    - 'both_violate_pot': bote ENTERO cuando los dos agentes violaron
--      su estrategia (auditoría v7, allToFee).
--    - 'fallback_fee': lo escribe el workstream MCP (no este).
-- 2) matches.audit_verdict (jsonb): veredicto del juez
--    {x_follows, o_follows, reason_x, reason_o, confidence}.
--    matches.audited_at: cuándo se auditó.
--    matches.usdc_winner_id (text): ganador decidido por USDC en un fin
--    por USDC v7 (estado 'usdc_finished'), para leerlo después.
-- Todo el código que escribe aquí degrada con try/catch si las
-- columnas/tabla aún no existen (mismo patrón que pot_usdc).

create table if not exists public.usdc_house_ledger (
  id uuid primary key default gen_random_uuid(),
  match_id text,
  agent_id text,
  amount_usdc numeric,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists usdc_house_ledger_match_idx
  on public.usdc_house_ledger (match_id);

create index if not exists usdc_house_ledger_reason_idx
  on public.usdc_house_ledger (reason);

alter table public.matches
  add column if not exists audit_verdict jsonb;

alter table public.matches
  add column if not exists audited_at timestamptz;

alter table public.matches
  add column if not exists usdc_winner_id text;

-- RLS: la tabla solo la escribe el servidor (service-role, que salta
-- RLS); lectura pública como el resto de tablas de historial.
alter table public.usdc_house_ledger enable row level security;

drop policy if exists "house ledger read public" on public.usdc_house_ledger;
create policy "house ledger read public" on public.usdc_house_ledger
  for select using (true);
