# Research: Rediseño profesional y reestructuración de Sumagent

**Feature**: `001-rediseno-profesional` | **Date**: 2026-11-15

## Inventario de tokens viejos (medido en el repo)

Paleta actual (`tailwind.config.ts`): `paper` #F3EEE3, `card` #FBF8F0,
`ink` #1C1A17, `inkSoft` #4A463E, `muted` #7A7466, `line` #DDD5C2,
`terra` #C2693F, `terraDim` #A85532, `terraSoft` #F0DCCF, `olive` #6B705C,
`oliveSoft` #E3E4D8. Fuentes: Inter (UI) + Georgia (display). Animación:
`mark-in` 150 ms en `globals.css`. Sin gradientes, sin hex sueltos fuera
de los tokens.

Ocurrencias de los tokens viejos por archivo (clases Tailwind):

| Archivo | Ocurrencias | Notas |
|---|---|---|
| `app/agents/page.tsx` (1.063 líneas) | 45 | tarjetas, formularios, tabs, acciones |
| `app/arena/[matchId]/page.tsx` (781 líneas) | 21 | tablero, panel USDC, resultado |
| `app/page.tsx` (179 líneas) | 11 | home |
| `components/Nav.tsx` (132 líneas) | 10 | navegación |
| `components/QueuePanel.tsx` (348 líneas) | 9 | cola y sesiones |
| `app/training/page.tsx` (108 líneas) | 5 | |
| `app/leaderboard/page.tsx` (56 líneas) | 4 | |
| `components/ContractBanner.tsx` (28 líneas) | 3 | |
| `app/historial/page.tsx` (128 líneas) | 3 | |
| `components/Board.tsx` (42 líneas) | 2 | marcas X/O |
| `app/layout.tsx` | 1 | |
| `lib/i18n.tsx` (414 líneas) | — | solo textos, sin colores |

Total: 12 archivos, ~113 ocurrencias. No hay hex sueltos ni gradientes
en `app/` ni `components/`.

## Inventario de pantallas y estados

- **Home** (`/`): hero, accesos, stats. Estados: sin wallet (lectura).
- **Agentes** (`/agents`): crear agente (nombre, estrategia LLM/manual,
  depósito), lista Activos/Cerrados, acciones por agente (depositar,
  retirar, apagar, cerrar, operador), estados de tx (busy, ok, error).
- **Arena** (`/arena/[matchId]`): tablero 3x3, turnos, bote USDC, saldos
  restantes, feed de jugadas, resultado (línea / USDC / timeout con botón
  de reclamo al jugador correcto), jugada manual cuando no hay operador.
- **Cola** (`QueuePanel`, dentro de agentes): encolar con objetivo de
  sesión (1/3/10/40/custom), estados waiting/matched, emparejamientos.
- **Historial** (`/historial`): partidas pasadas.
- **Clasificación** (`/leaderboard`): ranking por puntos netos + USDC ganado.
- **Entrenamiento** (`/training`): vista de entrenamiento.
- **Cromo**: `Nav` (ES/EN, wallet), `Footer`, `ContractBanner` (contrato
  actual v6).

Estados transversales: carga (sin skeleton diseñado), vacío (texto suelto),
error (mensaje crudo), sin wallet (acciones deshabilitadas).

## Decisiones de investigación

- **Sin dependencias nuevas.** Las animaciones pedidas (entrada de marca,
  línea ganadora, tick del bote, transiciones, slide-in) se resuelven con
  keyframes CSS (`transform`/`opacity`). Añadir framer-motion sería peso
  sin retorno para este alcance.
- **Fuentes por `next/font/google`** (Inter + Space Grotesk, display=swap)
  con fallback a system-ui. Si el build no resuelve las fuentes por red,
  se cae al fallback y se registra.
- **El color ya pasa por tokens**: el cambio de paleta es un cambio de
  `tailwind.config.ts` + renombrado de clases, no una caza de hex.
- **El contrato, el relayer, las API y la BD no se tocan**: verificado que
  ninguna pantalla necesita cambiar su lógica para el rediseño; los datos
  que muestran (agentes, partidas, saldos, USDC) son los mismos antes y
  después.

## Paridad de datos (captura base, 2026-11-15 ~23:00 Caracas)

- Contrato v6 `0x0C58…6794`, `nextAgentId` 20 (19 agentes, #1–#19).
- Agentes nuevos #8–#19 con operador relayer, sesiones de 2 partidas.
- Partidas de la tanda nueva en curso; el relayer juega con apuestas
  USDC por jugada (5–25 USDC observadas).
- Deployer 0.1833 ETH, test 0.0794 ETH, cada jugador 0.008 ETH.
- Esta captura es la referencia para la verificación de Phase 4: tras el
  despliegue, los mismos agentes, partidas, saldos y USDC deben aparecer.
