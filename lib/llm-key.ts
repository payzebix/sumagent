// Rotación de claves LLM (Gemini): LLM_API_KEY (IA 1), LLM_API_KEY_2 (IA 2),
// LLM_API_KEY_3 (IA 3), LLM_API_KEY_4 (IA 4, otra cuenta/proyecto).
// Cada llamada a chat/completions prueba las claves
// en orden aleatorio hasta que una responda OK, así el límite gratis
// (~500/día por clave) se reparte entre las 4 y si una está agotada (429)
// se usa otra en la misma llamada. Sin ninguna LLM_API_KEY, cae a
// OPENAI_API_KEY como antes. Las claves nunca salen del servidor.
type ChatMessage = { role: string; content: string };

export function llmApiKeys(): string[] {
  const keys = [process.env.LLM_API_KEY, process.env.LLM_API_KEY_2, process.env.LLM_API_KEY_3, process.env.LLM_API_KEY_4]
    .map((k) => k?.trim())
    .filter((k): k is string => Boolean(k));
  if (keys.length > 0) return keys;
  const openai = process.env.OPENAI_API_KEY?.trim();
  return openai ? [openai] : [];
}

function shuffled<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function llmModel(): string {
  return process.env.LLM_MODEL?.trim() || 'gemini-3.5-flash-lite';
}

function llmBaseUrl(model: string): string {
  return (
    process.env.LLM_BASE_URL?.trim() ||
    (model.startsWith('gemini')
      ? 'https://generativelanguage.googleapis.com/v1beta/openai'
      : 'https://api.openai.com/v1')
  ).replace(/\/$/, '');
}

/**
 * Llama a chat/completions probando las claves LLM en orden aleatorio
 * hasta que una responda OK. Devuelve la Response de la clave que
 * respondió OK, o la última Response fallida si ninguna lo hizo, o null
 * si no hay claves configuradas o todas fallaron por red/timeout.
 * El cuerpo de la Response NO se lee aquí: lo lee quien llama.
 */
export async function callLlmChatCompletions(args: {
  messages: ChatMessage[];
  temperature: number;
  timeoutMs: number;
}): Promise<Response | null> {
  const keys = shuffled(llmApiKeys());
  if (keys.length === 0) return null;
  const model = llmModel();
  const baseUrl = llmBaseUrl(model);
  let lastRes: Response | null = null;
  for (const key of keys) {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(args.timeoutMs),
        body: JSON.stringify({ model, temperature: args.temperature, messages: args.messages }),
      });
      if (res.ok) return res;
      lastRes = res;
    } catch {
      // Timeout o red con esta clave: probar la siguiente.
    }
  }
  return lastRes;
}
