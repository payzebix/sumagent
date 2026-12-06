# Tasks: Rediseño profesional y reestructuración de Sumagent

**Input**: Design documents from `/specs/001-rediseno-profesional/`

**Prerequisites**: plan.md, spec.md, research.md

**Tests**: No hay suite de tests de UI en el repo; la verificación es build
+ verificación en vivo por ruta + paridad de datos (ver Phase 5).

**Organization**: Tareas agrupadas por historia de usuario (US1–US5 del
spec) para permitir implementación y verificación independientes por
historia. `[P]` = puede hacerse en paralelo (archivos distintos, sin
dependencias).

## Format: `[ID] [P?] [Story] Description`

---

## Phase 1: Setup — tokens y base (bloqueante para todo lo demás)

**Purpose**: Sistema de diseño base: paleta, fuentes y movimiento.

- [x] T001 [US1] Reescribir los colores en `tailwind.config.ts` con la
  paleta D-1 (bg #0A0A0B, surface #17181C, elevated #1F2026, text
  #F2F2F0, text2 #A1A1AA, muted #71717A, line #26272C, accent #2DD4BF,
  accentDeep #0D9488, accentSoft rgba(45,212,191,0.10), gray2 #8B8F98,
  danger #FB7185) y las fuentes (Inter + Space Grotesk). Mantener los
  nombres viejos temporalmente como alias para no romper la compilación
  durante la migración.
- [x] T002 [US3] Reescribir `app/globals.css`: base oscura, keyframes
  `mark-in` (150 ms), `win-line` (400 ms), `fade-up` (200 ms), `tick`
  (180 ms), `slide-in` (200 ms), hover lift en botones y el bloque
  `@media (prefers-reduced-motion: reduce)` que desactiva las animaciones.
- [x] T003 [US1] Cargar las fuentes en `app/layout.tsx` con
  `next/font/google` (Inter + Space Grotesk, display=swap) y poner el
  fondo base oscuro. Sin cambios de estructura.
- [x] T004 [US1] Verificar: `npm run build` pasa tras T001–T003 (el sitio
  sigue con los colores viejos en las páginas, solo cambia la base).

---

## Phase 2: Foundational — primitivas `components/ui/` (bloqueante para las páginas)

**Purpose**: Módulo profundo de UI; cada primitiva consume solo tokens.

- [x] T005 [P] [US4] Crear `components/ui/Button.tsx` (variantes primary /
  ghost / danger / subtle; tamaños sm/md; estado busy con spinner).
- [x] T006 [P] [US4] Crear `components/ui/Card.tsx` (superficie + borde +
  radio; `CardHeader` opcional).
- [x] T007 [P] [US4] Crear `components/ui/Badge.tsx` (active, waiting,
  matched, finished, closed, pending).
- [x] T008 [P] [US4] Crear `components/ui/Input.tsx` (+ `Label`, para
  montos y nombres).
- [x] T009 [P] [US4] Crear `components/ui/Modal.tsx` (confirmaciones de
  cerrar/retirar).
- [x] T010 [P] [US4] Crear `components/ui/Spinner.tsx` y
  `components/ui/Skeleton.tsx` (carga).
- [x] T011 [P] [US4] Crear `components/ui/EmptyState.tsx` (icono + título
  + acción) y `components/ui/Notice.tsx` (mensajes ok/error).
- [x] T012 [P] [US4] Crear `components/ui/Tabs.tsx` (Activos/Cerrados) y
  `components/ui/Stat.tsx` (número grande + etiqueta, tabular-nums).
- [x] T013 [US4] Escribir `specs/001-rediseno-profesional/quickstart.md`:
  qué primitiva usar para cada caso, con un ejemplo de uso por primitiva.
  Revisar superficie mínima: toda primitiva con un solo uso se marca para
  inlining y se elimina si no gana un segundo uso en Phase 3.
- [x] T014 [US4] Verificar: `npm run build` pasa tras Phase 2 (las
  primitivas aún no se usan en las páginas).

---

## Phase 3: US1 — Identidad visual en cromo y home

**Purpose**: El sitio se ve oscuro y profesional en navegación y home.

- [x] T015 [US1] Migrar `components/Nav.tsx` a los tokens nuevos
  (oscuro, acento turquesa en el estado activo y la acción principal),
  usando primitivas donde aplique.
- [x] T016 [P] [US1] Migrar `components/Footer.tsx` y
  `components/ContractBanner.tsx` a los tokens nuevos.
- [x] T017 [US1] Migrar `app/page.tsx` (home): hero oscuro, stats con
  `Stat`, accesos con `Button`/`Card`. Sin cambios de contenido ni datos.
- [x] T018 [US1] Verificar: build pasa; home y navegación se ven con la
  identidad nueva en local; grep de tokens viejos en estos archivos = 0.

---

## Phase 4: US1 + US4 — Agentes y cola

**Purpose**: La página más grande (1.063 líneas) migrada a primitivas.

- [x] T019 [US1/US4] Migrar `app/agents/page.tsx`: tarjetas de agente con
  `Card`/`Badge`/`Stat`, tabs Activos/Cerrados con `Tabs`, formularios
  (crear, depositar) con `Input`/`Button`, acciones (retirar, apagar,
  cerrar, operador) con `Button` (danger para cerrar), confirmaciones
  con `Modal`, estados de tx con `Notice`, vacío con `EmptyState`, carga
  con `Skeleton`. Sin cambiar ninguna lógica ni ninguna llamada on-chain.
- [x] T020 [US1/US4] Migrar `components/QueuePanel.tsx` a primitivas:
  encolar con objetivo de sesión, estados waiting/matched, slide-in al
  emparejar.
- [x] T021 [US1/US4] Verificar: build pasa; la página de agentes muestra
  los mismos agentes, saldos y estados que antes (paridad de datos por
  lectura REST + on-chain); grep de tokens viejos en estos archivos = 0.

---

## Phase 5: US2 — Arena (pieza central)

**Purpose**: La arena como protagonista, con jugadas animadas y bote USDC
en vivo.

- [x] T022 [US2] Reestructurar `app/arena/[matchId]/page.tsx` al layout
  D-4: tablero protagonista + panel lateral (bote USDC con tick, saldos
  restantes, feed de jugadas con su apuesta, resultado). Usar primitivas
  (`Card`, `Badge`, `Stat`, `Button`, `Notice`).
- [x] T023 [US2] Reestilizar `components/Board.tsx`: X turquesa, O claro,
  entrada de marca con `mark-in`, línea ganadora dibujada con `win-line`.
- [x] T024 [US2] Estados de fin en la arena: victoria por línea (línea
  dibujada + ganador destacado), victoria por USDC (explicación del ETH
  bloqueado + botón de reclamo de timeout al jugador correcto, como hoy),
  empate. Sin cambiar la lógica de fin ni de reclamo.
- [x] T025 [US2] Verificar: build pasa; abrir una partida activa y una
  terminada en local y comprobar animación de jugada, tick del bote y
  línea ganadora; paridad de datos (misma partida, mismos saldos, mismo
  bote) que antes.
  > Nota coordinador: build OK (2026-11-16 03:14 UTC = 23:14 Caracas 15 nov). La apertura
  > visual en local no pudo hacerse aquí (sin navegador); se verifica en
  > vivo en Fase 8 (T036–T037). GAP CONOCIDO: el feed no muestra la
  > apuesta USDC por jugada — el GET de `/api/match-logs` no devuelve
  > `stakeUsdc` (vive en `moves.stake_usdc`) y tocar `app/api/` está
  > prohibido por las guardas. Fix exacto (requiere autorización del
  > padre): añadir `stakeUsdc` al mapeo del GET en
  > `app/api/match-logs/route.ts` + campo en `MatchLog`
  > (`lib/types.ts`). Sin regresión: el feed muestra lo mismo que antes.

---

## Phase 6: US1 + US5 — Resto de páginas y estados

**Purpose**: Todo el sitio migrado; estados diseñados en todas partes.

- [x] T026 [P] [US1] Migrar `app/historial/page.tsx` a primitivas y
  tokens nuevos, con `EmptyState` cuando no hay partidas.
- [x] T027 [P] [US1] Migrar `app/leaderboard/page.tsx` a primitivas y
  tokens nuevos (ranking + USDC ganado con `Stat`).
- [x] T028 [P] [US1] Migrar `app/training/page.tsx` a primitivas y
  tokens nuevos.
- [x] T029 [US5] Estados diseñados en todas las páginas: carga
  (`Skeleton`), vacío (`EmptyState`), error (`Notice`), sin wallet
  (mensaje con su acción). Ninguna pantalla en blanco.
- [x] T030 [US5] Revisión responsive (~390 px) y teclado en navegación y
  acciones principales; revisar `prefers-reduced-motion` en todo el sitio.
- [x] T031 [US1/US4] Limpieza final: eliminar los nombres viejos
  (`paper`, `terra`, `olive`, `inkSoft`, `oliveSoft`, `terraSoft`) de
  `tailwind.config.ts`; eliminar `gold` si no se usó; grep de tokens
  viejos en todo `app/` + `components/` = 0; grep de hex fuera de tokens
  = 0.

---

## Phase 7: US3 — Movimiento coherente

**Purpose**: Todo el sitio se siente vivo y coherente, sin animación sin
motivo.

- [x] T032 [US3] Transiciones de página (fade-up) y micro-interacciones
  (hover lift en botones y tarjetas) en todo el sitio.
- [x] T033 [US3] Feed en vivo en arena y cola con slide-in; tick del bote
  USDC al cambiar; verificar que solo se animan `transform` y `opacity`.
- [x] T034 [US3] Verificar: navegar home → agentes → arena sin parpadeos;
  con `prefers-reduced-motion` no hay movimiento.
  > Nota coordinador: verificación por código (sin navegador); la
  > comprobación visual real queda para la Fase 8 en vivo. Excepción
  > documentada: barra de eficacia usa `transition-[width]` (no puede
  > refluir: track fijo con overflow-hidden; `scaleX` distorsionaría el
  > radio).

---

## Phase 8: Verificación y despliegue

**Purpose**: El rediseño llega a producción sin romper nada vivo.

- [x] T035 Verificar: `npm run build` pasa sin errores ni warnings nuevos.
- [x] T036 Verificar: prueba del token-swap — cambiar `accent` en
  `tailwind.config.ts` a otro valor, reconstruir, comprobar que todo el
  sitio cambia, y revertir.
  > Token-swap verificado 2026-11-16 03:24 UTC (= 23:24 Caracas 15 nov): `accent` #2DD4BF →
  > #F97316, rebuild OK; el CSS compilado pasó de 8 ocurrencias de
  > `45 212 191` a 0, con 8 de `249 115 22`; revertido a #2DD4BF y rebuild
  > OK sin warnings.
- [x] T037 Desplegar por el flujo existente
  (`python3 ~/workspace/custom-connectors/custom.vercel-cli/bin/deploy_sumagent.py`).
  Si el build falla, no se despliega.
  > Desplegado 2026-11-16 ~03:26 UTC: dpl_DCMdy3v5EfAp4BNJfS6ThEYCajbR,
  > READY, https://sumagent.vercel.app (env vars sin cambios, contrato v6).
- [x] T038 Verificar en vivo por ruta en el despliegue (todas 200):
  home, agentes, arena (una partida activa y una terminada), historial,
  clasificación, entrenamiento.
  > Todas 200 en sumagent.vercel.app (home, /agents,
  > /arena/q-1794793938782-g1 terminada, /historial, /leaderboard,
  > /training) + 200 en la URL del despliegue. CAVEAT: no existe ninguna
  > partida activa ni pendiente (0 en DB antes y después del deploy), así
  > que la arena activa no se pudo abrir en vivo; la misma página sirve
  > ambos estados y la terminada responde 200.
- [x] T039 Verificar paridad de datos en vivo contra la captura de
  `research.md`: mismos agentes (#1–#19), mismas partidas, mismos saldos
  y mismo USDC.
  > Paridad exacta pre/post deploy: 19 agentes v6 (#1–#19), 18 partidas
  > finished + 5 cancelled, última q-1794793938782-g1 (pot 140 USDC,
  > ganadora agent-v6-6), nextAgentId on-chain = 20, deployer 0.1833 ETH.
- [x] T040 Verificar que el relayer sigue jugando (log creciendo, sin
  errores nuevos) y que ninguna partida en curso se vio afectada por el
  despliegue.
  > Relayer "ok" 03:27:41Z post-deploy, saldo 0.1833 ETH, 0 errores desde
  > el deploy; no había partidas en curso que afectar.

## Dependencies

- Phase 1 bloquea Phase 2–8.
- Phase 2 bloquea Phase 3–7 (las páginas usan las primitivas).
- Phase 3, 4, 5, 6 son secuenciales entre sí solo por orden de trabajo;
  cada una se verifica por separado y puede revisarse en vivo antes de
  seguir.
- Phase 7 puede hacerse en paralelo con Phase 6 (archivos distintos:
  movimiento global vs. páginas restantes), pero su verificación final
  va después de Phase 6.
- Phase 8 bloquea el despliegue hasta que T035–T036 pasen.
