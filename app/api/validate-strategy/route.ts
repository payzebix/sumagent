import { NextResponse } from 'next/server';
import { validateStrategy } from '@/lib/strategy';
import type { PromptLang } from '@/lib/strategy';

// POST /api/validate-strategy { text, lang? }
// Análisis por REGLAS de una estrategia MCP (sin LLM): puntaje 0–100,
// veredicto válida (≥70) / débil (40–69) / inválida (<40) y checklist.
// La creación de un agente MCP se bloquea si es inválida y se advierte
// si es débil. La creación con LLM no necesita esta validación.
// lang 'es'|'en': las reglas entienden ambos idiomas y las etiquetas del
// checklist salen en ese idioma.
export async function POST(req: Request) {
  let text = '';
  let lang: PromptLang = 'es';
  try {
    const body = await req.json();
    text = String(body?.text || '');
    if (body?.lang === 'en') lang = 'en';
  } catch {
    text = '';
  }
  if (!text.trim()) {
    return NextResponse.json({ error: 'Falta el texto de la estrategia.' }, { status: 400 });
  }
  return NextResponse.json(validateStrategy(text, lang));
}
