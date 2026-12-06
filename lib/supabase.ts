import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || '';
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || '';

export const SUPABASE_CONFIGURED = url.length > 0 && anonKey.length > 0;

/** null cuando Supabase no está configurado: la app usa datos semilla locales. */
export const supabase: SupabaseClient | null = SUPABASE_CONFIGURED
  ? createClient(url, anonKey)
  : null;
