# Implementation Plan: Rediseño profesional y reestructuración de Sumagent

**Branch**: `001-rediseno-profesional` | **Date**: 2026-11-15 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/001-rediseno-profesional/spec.md`

## Summary

Rediseño completo del frontend de Sumagent a una identidad oscura y
profesional (negro / gris / turquesa) y reestructuración del frontend en un
sistema de diseño con una sola fuente de tokens y primitivas compartidas. El
alcance es solo presentación y organización de código: el contrato v6, el
relayer, las rutas API, el esquema de Supabase, la economía y la
autenticación no cambian. Las partidas en curso sobreviven al despliegue.

Enfoque técnico: sustituir los tokens Tailwind actuales por la nueva paleta
en un solo archivo, crear `components/ui/` como módulo profundo (interfaz
pequeña: Button, Card, Badge, Input, Modal, Spinner, EmptyState, Tabs,
Notice, Stat), migrar las páginas en orden de visibilidad (navegación →
home → agentes → arena → resto), y cerrar con el sistema de movimiento
(animaciones CSS, sin dependencias nuevas) y la verificación de paridad de
comportamiento.

## Technical Context

**Language/Version**: TypeScript 5, Next.js 14.2.35 (App Router), React 18

**Primary Dependencies**: Tailwind CSS (config + PostCSS), ethers v6,
Supabase JS. Sin dependencias nuevas: las animaciones son keyframes CSS en
`globals.css`; las fuentes se cargan con `next/font/google`.

**Storage**: Supabase (Postgres, proyecto AseMarket) — sin cambios de esquema
en este feature. Lecturas on-chain por RPC Sepolia — sin cambios.

**Testing**: `npm run build` como puerta de calidad; verificación en vivo
por ruta en el despliegue de Vercel; paridad de datos (misma información
antes/después) por lectura REST + on-chain. No hay suite de tests de UI en
el repo; este feature no crea una.

**Target Platform**: Web responsive (móvil ~390 px y escritorio), ES por
defecto con toggle EN.

**Project Type**: Web application (Next.js) + contratos Foundry + relayer
Node — este feature toca solo el frontend web.

**Performance Goals**: Sin regresión de carga: mismo número de peticiones,
mismas lecturas. Animaciones 150–300 ms, solo transform/opacity (sin
re-layout). `prefers-reduced-motion` las desactiva.

**Constraints**: Sistema en vivo con 19 agentes y partidas con stakes
reales. Ningún cambio de comportamiento en crear agente, encolar, jugar,
cerrar, retirar, reclamar timeout ni liquidar USDC. Ningún cambio en las
rutas `/api/*` ni en sus respuestas.

**Scale/Scope**: 12 archivos usan los tokens viejos (~113 ocurrencias:
`app/agents/page.tsx` 45, `app/arena/[matchId]/page.tsx` 21, `app/page.tsx`
11, `components/Nav.tsx` 10, `components/QueuePanel.tsx` 9, resto <6).
Páginas grandes: agentes 1.063 líneas, arena 781 líneas. No hay hex
sueltos ni gradientes fuera de los tokens: el color ya pasa por Tailwind,
así que el cambio de paleta es un cambio de tokens + renombrado de clases.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-checked after Phase 1 design.*

- **I. On-Chain Truth**: PASS. La UI sigue leyendo saldos, estados y
  ganadores de cadena y BD; el rediseño no re-decide ninguna regla.
- **II. Minimal Surface**: PASS con vigilancia. Cada primitiva nueva debe
  tener al menos dos usos reales; si una primitiva queda con un solo uso,
  se inlining en la página. Sin componentes especulativos.
- **III. Explicit Authority**: PASS. Ningún flujo de firma cambia; el
  operador relayer no se toca.
- **IV. Verification-First**: PASS. Build antes de desplegar, verificación
  en vivo por ruta, paridad de datos antes/después. Un fallo de
  verificación detiene el despliegue.
- **V. Deep Modules, Small Interfaces**: PASS. `components/ui/` es un
  módulo profundo (interfaz pequeña, mucha implementación detrás); el
  seam de diseño es `tailwind.config` + `globals.css`.
- **VI. One Design System**: PASS. Este feature es la aplicación del
  principio: tras la migración, un grep de hex fuera de tokens debe dar 0.

## Project Structure

### Documentation (this feature)

```text
specs/001-rediseno-profesional/
├── spec.md              # Feature specification (aprobada)
├── plan.md              # This file
├── research.md          # Phase 0 output (inventario de tokens y páginas)
├── data-model.md        # N/A — sin cambios de modelo de datos
├── quickstart.md        # Phase 1 output (cómo usar el sistema de diseño)
├── contracts/           # N/A — sin cambios de API
└── tasks.md             # Phase 2 output (speckit.tasks — NO creado por plan)
```

### Source Code (repository root)

```text
app/
├── globals.css          # Tokens CSS: keyframes, reduced-motion, base oscura
├── layout.tsx           # Fuentes (Inter + Space Grotesk), fondo base
├── page.tsx             # Home rediseñada
├── agents/page.tsx      # Agentes + tarjetas con primitivas
├── arena/[matchId]/page.tsx  # Arena: tablero protagonista + panel USDC
├── historial/page.tsx
├── leaderboard/page.tsx
└── training/page.tsx
components/
├── ui/                  # NUEVO módulo profundo: Button, Card, Badge,
│   ├── Button.tsx       #   Input, Modal, Spinner, EmptyState, Tabs,
│   ├── Card.tsx         #   Notice, Stat, Skeleton
│   ├── Badge.tsx
│   ├── Input.tsx
│   ├── Modal.tsx
│   ├── Spinner.tsx
│   ├── EmptyState.tsx
│   ├── Tabs.tsx
│   ├── Notice.tsx
│   └── Stat.tsx
├── Board.tsx            # Reestilizado (X turquesa, O claro, línea ganadora)
├── Nav.tsx              # Reestilizado (oscuro, acento turquesa)
├── QueuePanel.tsx       # Reestilizado con primitivas
├── ContractBanner.tsx   # Reestilizado
└── Footer.tsx           # Reestilizado
tailwind.config.ts       # Tokens nuevos (única fuente de color/fuente)
lib/
├── i18n.tsx             # Sin cambios de claves; solo textos nuevos si hacen
│                        #   falta (estados vacíos), ES + EN
└── (sin cambios: abi, auth, constants, queue-server, strategy, store,
    supabase, tictactoe, types, wallet)
contracts/ scripts/ supabase/  # SIN CAMBIOS en este feature
```

## Design Decisions

### D-1 Paleta (tokens en `tailwind.config.ts`)

| Token viejo | Token nuevo | Valor | Uso |
|---|---|---|---|
| `paper` #F3EEE3 | `bg` | #0A0A0B | fondo base |
| `card` #FBF8F0 | `surface` | #17181C | tarjetas |
| — | `elevated` | #1F2026 | tarjetas elevadas / paneles |
| `ink` #1C1A17 | `text` | #F2F2F0 | texto principal |
| `inkSoft` #4A463E | `text2` | #A1A1AA | texto secundario |
| `muted` #7A7466 | `muted` | #71717A | texto tenue |
| `line` #DDD5C2 | `line` | #26272C | bordes |
| `terra` #C2693F | `accent` | #2DD4BF | acción principal, X, estado activo |
| `terraDim` #A85532 | `accentDeep` | #0D9488 | acento profundo, hover |
| `terraSoft` #F0DCCF | `accentSoft` | rgba(45,212,191,0.10) | fondos suaves de acento |
| `olive` #6B705C | `gray2` | #8B8F98 | iconos / secundario neutro |
| — | `danger` | #FB7185 | errores, cierre, peligro |
| — | `gold` | #FBBF24 | (solo si hace falta destacar USDC ganado; si no se usa, se elimina) |

Regla: los nombres viejos (`paper`, `terra`, `olive`, `inkSoft`) se
eliminan del config al final de la migración; un grep posterior debe dar 0.

### D-2 Tipografía

- UI: Inter (ya cargada) — se mantiene.
- Display/titulares/números grandes: Space Grotesk vía
  `next/font/google` (display=swap). Reemplaza a Georgia.
- Números de saldos y bote: tabular-nums para que no bailen al cambiar.

### D-3 Movimiento (keyframes en `globals.css`, sin dependencias)

- `mark-in`: entrada de marca en el tablero (scale 0.85→1 + fade, 150 ms).
- `win-line`: dibujo de la línea ganadora (stroke-dashoffset, 400 ms).
- `fade-up`: entrada de página/sección (opacity + translateY 4px, 200 ms).
- `tick`: pulso corto del bote USDC al cambiar (scale 1.04, 180 ms).
- `slide-in`: entrada de filas nuevas en cola/feed (translateX, 200 ms).
- Hover en botones: lift (-1px) + brillo turquesa (box-shadow), 150 ms.
- Todo bajo `@media (prefers-reduced-motion: reduce)` → animación
  desactivada (cambio instantáneo).
- Solo se animan `transform` y `opacity` (sin re-layout).

### D-4 Arena (pieza central)

Layout: tablero protagonista a la izquierda/centro, panel lateral con bote
USDC, saldos restantes de cada lado, feed de jugadas (cada jugada con su
apuesta) y resultado. X = turquesa, O = claro. Victoria por línea: la línea
se dibuja animada. Victoria por USDC: se explica el estado del ETH
bloqueado y se muestra el botón de reclamo de timeout al jugador correcto
(como hoy). La arena es la única página con un fondo ligeramente distinto
(radial sutil en turquesa al 4%, sin gradientes lineales).

### D-5 Primitivas `components/ui/` (módulo profundo)

Interfaz pequeña, un uso por primitiva documentado en `quickstart.md`:

- `Button`: variantes primary (turquesa) / ghost / danger / subtle;
  tamaños sm/md; estado busy con spinner.
- `Card`: superficie + borde + radio; `CardHeader` opcional.
- `Badge`: estados (active, waiting, matched, finished, closed, pending).
- `Input` + `Label`: montos y nombres.
- `Modal`: confirmaciones (cerrar, retirar).
- `Spinner`, `Skeleton`: carga.
- `EmptyState`: icono + título + acción.
- `Tabs`: Activos/Cerrados en agentes.
- `Notice`: mensajes ok/error (reemplaza los textos sueltos actuales).
- `Stat`: número grande + etiqueta (saldos, USDC, victorias).

Cada primitiva consume solo tokens. Ninguna página define sus propios
colores, radios ni duraciones.

### D-6 Qué NO cambia (guardas)

- Ningún archivo en `contracts/`, `scripts/`, `supabase/`, `app/api/`.
- Ninguna firma, ninguna ruta, ninguna respuesta de API, ningún campo de BD.
- Ninguna clave de `lib/i18n.tsx` cambia de significado; solo se añaden
  las necesarias para estados nuevos, en ES y EN.
- El deploy sigue siendo: build local → `deploy_sumagent.py` → verificar
  rutas en vivo. Si el build falla o una ruta no da 200, no se despliega.

## Phases

### Phase 0 — Research (salida: `research.md`)

- Inventario exacto de tokens viejos por archivo (ya medido: 12 archivos,
  ~113 ocurrencias) y de cada pantalla (qué muestra, qué estados tiene).
- Inventario de estados por página: carga, vacío, error, sin wallet.
- Decisión registrada: sin dependencias nuevas (CSS keyframes suficientes);
  fuentes por `next/font/google`.
- Verificación de base: captura de la paridad de datos antes del cambio
  (agentes, partidas activas, saldos) por REST + lectura on-chain, para
  comparar después.

### Phase 1 — Design (salidas: tokens, primitivas, `quickstart.md`)

1. `tailwind.config.ts`: paleta nueva (D-1), fuentes (D-2), sombras y
   radios. Eliminar nombres viejos al final de la fase, no antes.
2. `globals.css`: base oscura, keyframes (D-3), reduced-motion, scrollbar
   y selección en turquesa.
3. `layout.tsx`: fuentes Inter + Space Grotesk, fondo base, sin cambios de
   estructura.
4. `components/ui/` con las 10 primitivas (D-5), cada una con sus
   variantes y documentada en `quickstart.md` con un ejemplo de uso.
5. Prueba del token-swap: cambiar `accent` en un solo archivo y comprobar
   que todo el sitio cambia (esta prueba se repite al final).

### Phase 2 — Migración de páginas (en orden de visibilidad)

1. Navegación y cromo: `Nav`, `Footer`, `ContractBanner` (usan primitivas).
2. Home (`app/page.tsx`): hero oscuro, stats con `Stat`, accesos.
3. Agentes (`app/agents/page.tsx` + `QueuePanel`): tarjetas con `Card`,
   `Badge`, `Tabs` (Activos/Cerrados), formularios con `Input`/`Button`,
   estados vacío/carga/error con `EmptyState`/`Notice`.
4. Arena (`app/arena/[matchId]/page.tsx` + `Board.tsx`): layout D-4,
   animación de jugadas, línea ganadora, panel USDC con tick, feed de
   jugadas, estados de fin (línea / USDC / timeout).
5. Resto: `historial`, `leaderboard`, `training` con las mismas primitivas.
6. Limpieza: grep de tokens viejos = 0; eliminar `oliveSoft`/`terraSoft`
   y cualquier clase huérfana; `gold` solo si se usó, si no se elimina.

### Phase 3 — Movimiento y estados

1. Transiciones de página (fade-up) y micro-interacciones (hover lift).
2. Feed en vivo en arena y cola con slide-in; tick del bote al cambiar.
3. Estados diseñados en todas las páginas (carga con Skeleton, vacío con
   EmptyState, error con Notice, sin wallet con su mensaje).
4. Revisión responsive (~390 px y escritorio) y teclado.
5. Revisión reduced-motion.

### Phase 4 — Verificación y despliegue

1. `npm run build` pasa sin errores ni warnings nuevos.
2. Deploy por el flujo existente (`deploy_sumagent.py`).
3. Verificación en vivo por ruta: home, agentes, arena (una partida
   activa y una terminada), historial, clasificación, entrenamiento — todas
   200 y con los datos correctos.
4. Paridad de datos: mismos agentes, partidas, saldos y USDC que en la
   captura de Phase 0.
5. Prueba del token-swap repetida en el despliegue.
6. Confirmar que el relayer sigue jugando (log creciendo, sin errores
   nuevos) y que ninguna partida en curso se vio afectada.

## Risks

- **R-1 Regresión visual en arena/agentes (las páginas grandes).**
  Mitigación: migrarlas con sus estados actuales intactos, verificar en
  vivo cada una antes de seguir; no mezclar cambio visual con cambio de
  lógica en el mismo commit lógico.
- **R-2 El deploy interrumpe una partida en curso.** Mitigación: el
  despliegue no toca contrato, API ni BD; la arena lee el estado al
  cargar. Verificar con una partida activa antes y después.
- **R-3 Una primitiva con un solo uso (superficie mínima).** Mitigación:
  revisión al final de Phase 1: primitivas con un uso se inlining.
- **R-4 Fuentes de Google no cargan en build.** Mitigación:
  `next/font/google` con fallback a system-ui; si el build falla por
  red, usar fuentes del sistema y registrarlo.
- **R-5 Contraste insuficiente del turquesa sobre negro.** Mitigación:
  revisar contraste de `accent` sobre `bg` y `surface` antes de migrar
  las páginas; ajustar el tono en el token, no por página.

## Open Items (resueltos por el spec; sin pendientes de clarificación)

- Q1 turquesa: `#2DD4BF` / `#0D9488` sobre `#0A0A0B` (aprobado con el spec).
- Q2 tipografía: Inter + Space Grotesk (aprobado con el spec).
- Q3 marca: nombre Sumagent se mantiene; logotipo en turquesa con la
  nueva tipografía (aprobado con el spec).
- Q4 sonido: no en este feature (aprobado con el spec).
