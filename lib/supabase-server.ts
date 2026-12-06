import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Cliente de servidor con la service-role key. SOLO para rutas API del
// servidor (nunca se importa desde un componente cliente): la service-role
// salta RLS, así que la clave jamás debe llegar al navegador.
const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';

export const SUPABASE_SERVER_CONFIGURED = url.length > 0 && serviceKey.length > 0;

/** null cuando no hay service-role configurada: las rutas API degradan. */
export const supabaseServer: SupabaseClient | null = SUPABASE_SERVER_CONFIGURED
  ? createClient(url, serviceKey, { auth: { persistSession: false } })
  : null;
