-- Modo actualización programada de Sumagent (maintenance mode).
-- Aplicar en el Supabase dashboard (SQL editor), proyecto AseMarket
-- (ewjarnembeuhselidlng). Idempotente: todo con IF NOT EXISTS.
--
-- Tabla genérica de ajustes de la app (clave/valor): hoy solo guarda
-- `maintenance_mode` ({"enabled": bool}, por defecto false). El código
-- degrada a OFF si esta tabla aún no existe, así que la app sigue
-- funcionando sin esta migración — pero el interruptor de mantenimiento
-- no podrá encenderse hasta aplicarla.
--
-- Lectura pública (SELECT) para que el relayer, el requeue y el banner
-- de la UI lean el flag con la anon key; solo el servidor (service-role,
-- que salta RLS) lo escribe, y solo con la firma del dueño on-chain
-- (ver app/api/admin/maintenance).

create table if not exists public.app_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.app_settings (key, value)
values ('maintenance_mode', '{"enabled": false}'::jsonb)
on conflict (key) do nothing;

alter table public.app_settings enable row level security;

drop policy if exists "app_settings read public" on public.app_settings;
create policy "app_settings read public" on public.app_settings
  for select using (true);
