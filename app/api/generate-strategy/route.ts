import { NextResponse } from 'next/server';
import { sanitizeStrategy, strategySystemPrompt } from '@/lib/strategy';
import type { PromptLang } from '@/lib/strategy';
import { callLlmChatCompletions, llmApiKeys, llmModel } from '@/lib/llm-key';

// POST /api/generate-strategy { prompt }
// Genera una estrategia de 3 en línea con un LLM (endpoint OpenAI-compatible).
// Proveedor por defecto: Google Gemini gratis (aistudio.google.com/apikey,
// clave AIza...). LLM_BASE_URL permite cambiar de proveedor sin tocar código:
// Gemini: https://generativelanguage.googleapis.com/v1beta/openai
// OpenAI: https://api.openai.com/v1 — Groq: https://api.groq.com/openai/v1
// Si NO hay LLM_API_KEY configurada, responde 503 claro y NO inventa ninguna
// estrategia: la UI cae al modo MCP. La clave nunca sale del servidor.
export async function POST(req: Request) {
  if (llmApiKeys().length === 0) {
    return NextResponse.json(
      {
        error:
          'LLM no configurado: falta LLM_API_KEY en el servidor. Escribe la estrategia a mano en modo MCP.',
        code: 'LLM_NOT_CONFIGURED',
      },
      { status: 503 },
    );
  }

  let prompt = '';
  let lang: PromptLang = 'es';
  try {
    const body = await req.json();
    prompt = String(body?.prompt || '').trim();
    if (body?.lang === 'en') lang = 'en';
  } catch {
    prompt = '';
  }
  if (!prompt) {
    return NextResponse.json({ error: 'Falta el prompt.' }, { status: 400 });
  }

  const model = llmModel();
  try {
    // Rotación de claves LLM (IA 1/2/3): si una clave está agotada, la
    // llamada prueba otra en la misma petición.
    const res = await callLlmChatCompletions({
      messages: [
        {
          role: 'system',
          // El prompt (sistema + usuario) va en el idioma del sitio: en EN
          // la estrategia se genera en inglés.
          content: strategySystemPrompt(lang),
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0.7,
      timeoutMs: 45_000,
    });
    if (!res) {
      return NextResponse.json(
        { error: 'No se pudo contactar al LLM con ninguna clave configurada.', code: 'LLM_ERROR' },
        { status: 502 },
      );
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      return NextResponse.json(
        { error: `El proveedor LLM devolvió HTTP ${res.status}. Revisa la clave y el modelo. Detalle: ${detail}`, code: 'LLM_UPSTREAM_ERROR' },
        { status: 502 },
      );
    }
    const data = await res.json();
    const raw = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!raw) {
      return NextResponse.json(
        { error: 'El LLM devolvió una respuesta vacía.', code: 'LLM_EMPTY' },
        { status: 502 },
      );
    }
    // El modelo a veces devuelve markdown aunque se le pida texto plano:
    // se limpia aquí para que la estrategia nunca llegue con asteriscos.
    const strategy = sanitizeStrategy(raw);
    if (!strategy) {
      return NextResponse.json(
        { error: 'El LLM devolvió una respuesta vacía tras limpiarla.', code: 'LLM_EMPTY' },
        { status: 502 },
      );
    }
    return NextResponse.json({ strategy, model });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'No se pudo contactar al LLM.', code: 'LLM_ERROR' },
      { status: 502 },
    );
  }
}
