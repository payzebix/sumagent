# Quickstart: sistema de diseño de Sumagent

**Feature**: `001-rediseno-profesional` | **Date**: 2026-11-15

Todas las primitivas viven en `components/ui/` y consumen **solo tokens**
de `tailwind.config.ts` (`bg`, `surface`, `elevated`, `text`, `text2`,
`muted`, `line`, `accent`, `accentDeep`, `accentSoft`, `gray2`, `danger`).
Ninguna página define sus propios colores, radios ni duraciones. Los
exports son todos **nombrados** (sin `default`).

## Tokens que importan

| Token | Valor | Uso |
|---|---|---|
| `bg` | #0A0A0B | fondo base |
| `surface` | #17181C | tarjetas |
| `elevated` | #1F2026 | paneles elevados, inputs |
| `text` / `text2` / `muted` | #F2F2F0 / #A1A1AA / #71717A | texto principal / secundario / tenue |
| `line` | #26272C | bordes |
| `accent` / `accentDeep` / `accentSoft` | #2DD4BF / #0D9488 / rgba(45,212,191,0.10) | acción principal, X, estado activo |
| `gray2` | #8B8F98 | iconos / secundario neutro |
| `danger` | #FB7185 | errores, cierre |

Fuentes: `font-sans` (Inter) para UI, `font-display` (Space Grotesk)
para titulares y números grandes. Números con `tabular-nums`.

## Animaciones (clases en `globals.css` / `tailwind.config.ts`)

- `animate-mark` (150 ms): entrada de marca en el tablero.
- `animate-win-line` (400 ms): dibujo de la línea ganadora (SVG con
  `pathLength={1}`).
- `animate-fade-up` (200 ms): entrada de página/sección.
- `animate-tick` (180 ms): pulso del bote USDC al cambiar.
- `animate-slide-in` (200 ms): filas nuevas en cola/feed.
- `.lift`: hover lift (-1 px) para botones y tarjetas.
- Solo se animan `transform` y `opacity`. `prefers-reduced-motion`
  desactiva todo (cambio instantáneo).

## Primitivas

### Button — `import { Button } from '@/components/ui/Button'`

```tsx
<Button variant="primary" size="md" busy={busy} onClick={createAgent}>
  {t('agents.create')}
</Button>
```

Variantes: `primary` (turquesa), `ghost` (borde), `danger` (cierre),
`subtle` (superficie). Tamaños `sm` / `md`. `busy` muestra spinner y
deshabilita. Es un `<button>` real (teclado + focus-visible).
Usos: navegación, home, agentes, arena, entrenamiento.

### Card / CardHeader — `import { Card, CardHeader } from '@/components/ui/Card'`

```tsx
<Card>
  <CardHeader title={a.name} subtitle={t('agents.owner', { addr })} />
  {/* contenido */}
</Card>
```

Superficie `surface`, borde `line`, `rounded-xl`, `p-4 sm:p-5`.
Usos: home, agentes, arena, historial.

### Badge — `import { Badge } from '@/components/ui/Badge'`

```tsx
<Badge tone="active">{t('home.statusPlaying')}</Badge>
```

Tonos: `active` | `waiting` | `matched` | `finished` | `closed` |
`pending`. Usos: modo LLM/Manual, estados de partida y de agente,
ranking.

### Input / Label — `import { Input, Label } from '@/components/ui/Input'`

```tsx
<Label htmlFor="deposit">{t('agents.depositLabel')}</Label>
<Input id="deposit" type="number" value={deposit} onChange={...} />
```

`Input` extiende todas las props de `<input>`; `Label` las de `<label>`.
Usos: crear agente (nombre, depósito), top-up por agente.

### Modal — `import { Modal } from '@/components/ui/Modal'`

```tsx
<Modal open={confirmClose === a.id} onClose={() => setConfirmClose(null)}
  title={t('agents.closeBtn')} actions={<>
    <Button variant="danger" onClick={() => closeAgentTx(a)}>{t('agents.confirmCloseBtn')}</Button>
    <Button variant="ghost" onClick={() => setConfirmClose(null)}>{t('agents.cancelBtn')}</Button>
  </>}>
  <p>{t('agents.closeWarning', { bal })}</p>
</Modal>
```

Cierra con Escape y con clic en el overlay; `role="dialog"`.
Usos: confirmación de cierre en agentes.

### Spinner / Skeleton — `import { Spinner } from '@/components/ui/Spinner'`

```tsx
{loading ? <Spinner size="md" /> : <Contenido />}
<Skeleton className="h-4 w-2/3" />
<Skeleton lines={3} />
```

`Spinner`: borde `line` con borde superior `accent`, `animate-spin`,
`role="status"`. `Skeleton`: `bg-elevated animate-pulse`; `lines={n}`
renderiza N líneas. Usos: estados de carga en todas las páginas y
dentro de `Button` cuando `busy`.

### EmptyState — `import { EmptyState } from '@/components/ui/EmptyState'`

```tsx
<EmptyState title={t('agents.noAgents')} description={t('agents.noAgentsHint')}
  action={<Button variant="primary" onClick={...}>{t('agents.create')}</Button>} />
```

Contenedor centrado con `icon?`, `title`, `description?`, `action?`.
Usos: sin agentes, sin partidas en vivo, historial vacío.

### Notice — `import { Notice } from '@/components/ui/Notice'`

```tsx
{error && <Notice kind="error">{error}</Notice>}
{notice && <Notice kind="ok">{notice}</Notice>}
```

`kind`: `ok` (turquesa) | `error` (danger, `role="alert"`) | `info`
(gris). Usos: errores y avisos en agentes y arena.

### Tabs — `import { Tabs } from '@/components/ui/Tabs'`

```tsx
<Tabs tabs={[
  { id: 'active', label: t('agents.tabActive'), count: activeAgents.length },
  { id: 'closed', label: t('agents.tabClosed'), count: closedAgents.length },
]} activeId={showClosed ? 'closed' : 'active'} onChange={(id) => setShowClosed(id === 'closed')} />
```

Botones reales con `role="tab"`; el activo lleva borde inferior
`accent`. Usos: pestañas Activos/Cerrados en agentes.

### Stat — `import { Stat } from '@/components/ui/Stat'`

```tsx
<Stat value="0.0197 ETH" label={t('home.winnerPayout')} accent />
```

Valor `font-display text-2xl tabular-nums`, etiqueta en mayúsculas
`text-muted`. `accent` pinta el valor en turquesa. Usos: home,
leaderboard (USDC ganado), arena (bote y saldos).

## Revisión de superficie mínima (T013)

Primitivas con un solo uso previsto, marcadas para inlining si no ganan
un segundo uso al final de Phase 4 (página de agentes):

- **Modal**: 1 uso (confirmación de cierre en agentes). Si no aparece
  un segundo uso (p. ej. confirmación de retirada), se inlining en
  `app/agents/page.tsx` y se elimina `Modal.tsx`.
- **Tabs**: 1 uso (Activos/Cerrados en agentes). Si no aparece un segundo
  uso, se inlining en `app/agents/page.tsx` y se elimina `Tabs.tsx`.

El resto tiene 2+ usos confirmados (Button, Card, Badge, Input, Spinner,
Skeleton, EmptyState, Notice, Stat).
