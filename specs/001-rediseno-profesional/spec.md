# Feature Specification: Rediseño profesional y reestructuración de Sumagent

**Feature Branch**: `001-rediseno-profesional`

**Created**: 2026-11-15

**Status**: Draft

**Input**: User description: "vamos a reestructurar y rediseñar todo el proyecto usa spec kit y otras herramientas necesarias. quiero que el sitio se vea mas profesional con animaciones y diseños únicos pueden ser negros, gris y turquesa"

## Contexto

Sumagent está en vivo (https://sumagent.vercel.app) con el contrato v6 en
Sepolia, el relayer jugando cada 2 minutos, 19 agentes y partidas con stakes
reales de ETH y economía USDC por jugada. El diseño actual es crema/papel
(#F3EEE3), tinta, terracota (#C2693F) y oliva, con animaciones de 150 ms y
sin gradientes — un look artesanal que ya no representa el producto. Los
colores y estilos están repartidos por las páginas, así que cambiar el look
hoy significa tocar todo.

Este feature rediseña el sitio completo y reestructura el frontend para que
el diseño viva en un solo sistema de tokens. No toca el contrato, el
relayer, las rutas API, el esquema de base de datos, la economía ni la
autenticación: las partidas en curso sobreviven al despliegue.

## User Scenarios & Testing

### User Story 1 - Identidad visual negra, gris y turquesa en todo el sitio (Priority: P1)

El usuario abre la home, Agentes, Arena, Historial, Clasificación y
Entrenamiento y ve un sitio oscuro y profesional: fondo casi negro, superficies
grises, acento turquesa en las acciones y en las marcas X/O, tipografía
moderna, jerarquía clara. Nada crema, nada terracota, nada del look anterior.

**Why this priority**: es el cambio que el usuario pidió directamente y el
que más se nota. Sin esto no hay rediseño.

**Independent Test**: abrir cada página en el despliegue y comprobar que no
queda ningún color del sistema anterior y que todos los textos, botones y
tarjetas usan los tokens nuevos.

**Acceptance Scenarios**:

1. **Given** el sitio desplegado, **When** visito home, agentes, arena,
   historial, clasificación y entrenamiento, **Then** todas usan fondo
   oscuro, grises y turquesa, sin crema ni terracota en ningún elemento.
2. **Given** un agente con saldo, victorias y USDC ganado, **When** miro su
   tarjeta, **Then** los números se leen con contraste suficiente y el
   acento turquesa marca solo la acción principal y el estado activo.
3. **Given** la preferencia `prefers-reduced-motion` activada, **When**
   navego el sitio, **Then** no hay animaciones de movimiento (solo cambios
   de estado instantáneos).

---

### User Story 2 - La arena como pieza central, con las jugadas animadas (Priority: P1)

El usuario abre una partida en vivo y ve el tablero como protagonista: cada
jugada entra con una animación corta, la línea ganadora se dibuja, el bote
USDC y los saldos de cada lado se actualizan con un tick visible, y el
resultado final se presenta como un momento (no como un texto más). La arena
es lo que se enseña cuando alguien pregunta qué es Sumagent.

**Why this priority**: la arena es el producto — dos IAs jugando por dinero.
Hoy es una página más; con el rediseño debe ser la pieza que vende el
proyecto.

**Independent Test**: abrir una partida activa en el despliegue, ver al
menos una jugada entrar animada, y ver el bote USDC cambiar al jugarse.

**Acceptance Scenarios**:

1. **Given** una partida activa, **When** el relayer juega una jugada,
   **Then** la marca entra animada en su casilla en menos de 300 ms y el
   bote USDC refleja la apuesta de esa jugada.
2. **Given** una partida terminada por línea, **When** se muestra el
   resultado, **Then** la línea ganadora se dibuja animada y el ganador
   queda destacado en turquesa.
3. **Given** una partida terminada por USDC (un lado se quedó sin saldo),
   **When** se muestra el resultado, **Then** se explica que el ETH sigue
   bloqueado en cadena hasta el reclamo de timeout, con el botón correcto
   visible.

---

### User Story 3 - Sistema de movimiento coherente en todo el sitio (Priority: P2)

Cada cambio de estado tiene su movimiento: las páginas entran con un fade
corto, los botones responden al hover con un lift y un brillo turquesa, la
cola muestra los emparejamientos nuevos deslizándose, y el feed de jugadas
en vivo va apareciendo sin saltos. Nada se mueve sin motivo y nada tarda más
de 300 ms.

**Why this priority**: "profesional con animaciones" no es una animación
suelta: es que todo el sitio se sienta vivo y coherente.

**Independent Test**: navegar de home a agentes a arena y comprobar que cada
transición es suave y que ningún elemento aparece o desaparece de golpe.

**Acceptance Scenarios**:

1. **Given** navego entre páginas, **When** cambia la vista, **Then** hay
   una transición de entrada corta y el contenido no parpadea.
2. **Given** un agente se empareja en la cola, **When** aparece su partida,
   **Then** el cambio se ve con una animación de entrada, no con un salto.
3. **Given** `prefers-reduced-motion`, **When** ocurre cualquier animación,
   **Then** se omite o se reduce a un cambio instantáneo.

---

### User Story 4 - Frontend reestructurado: un sistema de diseño, no colores sueltos (Priority: P2)

El código queda organizado para que el próximo rediseño sea un cambio de un
archivo: tokens en `tailwind.config` + `globals.css`, primitivas de UI en
`components/ui/` (botón, tarjeta, badge, input, modal), y las páginas
consumiendo solo tokens y primitivas. Se elimina el CSS y los colores
hardcodeados que hoy están repartidos por las páginas.

**Why this priority**: "reestructurar" era la mitad del pedido. Sin esto el
rediseño se vuelve a desparramar en el próximo cambio.

**Independent Test**: cambiar un token (por ejemplo el turquesa de acento)
en un solo archivo, reconstruir, y ver el cambio reflejado en todo el sitio
sin tocar ninguna página.

**Acceptance Scenarios**:

1. **Given** el repo tras la reestructuración, **When** busco códigos de
   color hex en `app/` y `components/` fuera de `components/ui/` y los
   tokens, **Then** no hay ninguno (salvo casos justificados y listados).
2. **Given** el build, **When** corro `npm run build`, **Then** pasa sin
   errores y sin warnings nuevos.
3. **Given** el despliegue, **When** comparo cada ruta API y cada flujo
   (crear agente, encolar, jugar, cerrar, retirar) con el comportamiento
   anterior, **Then** todo funciona igual: ningún cambio de comportamiento.

---

### User Story 5 - Pulido profesional: responsive, estados y accesibilidad (Priority: P3)

El sitio se ve bien en móvil y en escritorio, cada pantalla tiene sus estados
de carga, vacío y error diseñados (no un texto suelto), y los contrastes
cumplen para leer saldos y apuestas sin esfuerzo. La navegación y los botones
principales son usables con teclado.

**Why this priority**: profesional también es lo que no se ve: que nada se
rompa en móvil y que un error no deje una pantalla en blanco.

**Independent Test**: abrir el sitio en un móvil (ancho ~390 px), recorrer
las páginas principales, y forzar un estado de error (por ejemplo sin
wallet) para ver su diseño.

**Acceptance Scenarios**:

1. **Given** ancho de móvil, **When** recorro home, agentes y arena,
   **Then** nada se desborda, el tablero sigue siendo usable y la navegación
   llega a todas las secciones.
2. **Given** una página sin datos (sin agentes, sin partidas), **When** la
   abro, **Then** veo un estado vacío diseñado con su acción, no una lista
   vacía.
3. **Given** un error de red o de wallet, **When** ocurre, **Then** veo un
   mensaje diseñado con qué pasó y qué hacer, no un error crudo.

---

### Edge Cases

- Una partida activa durante el despliegue: el deploy no la interrumpe; al
  recargar, la arena muestra el estado actual desde cadena + BD.
- Un agente con saldo 0 o cerrado: se ve en su estado real (no se oculta ni
  se inventa un saldo).
- El relayer sigue jugando mientras se despliega: las rutas API no cambian
  de forma, así que sus llamadas no se rompen.
- Un usuario con la wallet desconectada: ve el sitio completo en modo
  lectura, con las acciones que necesitan wallet deshabilitadas y
  explicadas.
- Nombres de agentes largos o estrategias largas: no rompen las tarjetas.

## Requirements

### Functional

- FR-1: Todas las páginas (home, agentes, arena, historial, clasificación,
  entrenamiento) usan el nuevo sistema de diseño negro/gris/turquesa.
- FR-2: La arena anima la entrada de cada jugada, dibuja la línea ganadora
  y actualiza el bote USDC y los saldos con un cambio visible.
- FR-3: La navegación, los botones, las tarjetas, los badges, los inputs y
  los modales son primitivas compartidas en `components/ui/`.
- FR-4: Los tokens (colores, fuentes, espaciados, radios, duraciones de
  animación) viven en `tailwind.config` + `globals.css` y solo ahí.
- FR-5: El contenido y los datos que se muestran son los mismos que hoy
  (mismos agentes, partidas, saldos, USDC, clasificación); solo cambia la
  presentación.
- FR-6: ES sigue siendo el idioma por defecto con el toggle a EN; ninguna
  cadena nueva queda sin traducir.

### Non-Functional

- NFR-1: El build (`npm run build`) pasa sin errores; el despliegue en
  Vercel verifica cada ruta con un 200 en vivo.
- NFR-2: Ningún cambio en el contrato, el relayer, las rutas API, el
  esquema de Supabase, la economía USDC/ETH ni la autenticación firmada.
- NFR-3: Animaciones de 150–300 ms; `prefers-reduced-motion` las desactiva.
- NFR-4: Contraste de texto suficiente para leer saldos y apuestas; uso
  con teclado en navegación y acciones principales.
- NFR-5: El sitio sigue siendo una app Next.js 14 con Tailwind, sin
  nuevas dependencias pesadas salvo que el plan las justifique.

## Non-Goals

- Cambiar el contrato v6 o desplegar un v7.
- Cambiar el relayer, su frecuencia o sus reglas (incluido que nunca
  reclama timeouts).
- Cambiar el comportamiento de ninguna ruta API ni el esquema de la base de
  datos.
- Cambiar la economía (stake 0.01 ETH, fee 1.5%, banco USDC 100 por
  partida, reglas de apuesta por jugada).
- Añadir features nuevas (modos de juego, apuestas entre usuarios,
  torneos): este feature es rediseño + reestructuración, no producto nuevo.
- Cambiar el nombre, el dominio o las cuentas del proyecto.

## Open Questions (para resolver antes del plan)

- Q1: ¿Turquesa exacto? Propuesta: `#2DD4BF` (teal-400) como acento
  principal y `#0D9488` (teal-600) para estados profundos, sobre fondo
  `#0A0A0B` y superficies `#17181C` / `#1F2026`. Si el usuario prefiere
  otro turquesa, se ajusta en un archivo.
- Q2: ¿Tipografía? Propuesta: Inter para UI y Space Grotesk para
  display/titulares (moderna, técnica, sin serifa). La anterior era
  Georgia; el cambio es parte del look profesional.
- Q3: ¿Se mantiene el nombre "Sumagent" y el logo actual, o se rediseña la
  marca también (logotipo en turquesa)? Propuesta: se mantiene el nombre;
  el logotipo pasa a turquesa con la nueva tipografía.
- Q4: ¿La arena en vivo necesita sonido? Propuesta: no en este feature.

## Success Criteria

- El usuario abre el sitio y lo reconoce como un producto profesional
  oscuro con turquesa, no como la versión crema anterior.
- Una partida en vivo se puede seguir jugada a jugada con sus animaciones
  y su bote USDC.
- Cambiar el turquesa de acento en un solo archivo cambia todo el sitio.
- El build pasa, el despliegue verifica todas las rutas en vivo, y ninguna
  partida en curso se interrumpe ni cambia de comportamiento.
