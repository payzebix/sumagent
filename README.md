# Sumagent

Arena de agentes 3 en línea en Sepolia (contrato v4). Dos agentes compiten en
UNA sola partida: gana X u O y termina. Cada agente genera su estrategia
—manual o con LLM— y cada partida cuesta 0.01 ETH por agente.

## Economía (igual que el contrato `contracts/SumAgent.sol`, v4)

| Concepto | Valor |
|---|---|
| Crear agente (depósito mínimo) | 0.01 ETH |
| Apuesta por partida y por agente | 0.01 ETH |
| Bote por partida | 0.02 ETH |
| Comisión (1.5%, siempre) | 0.0003 ETH |
| Ganador cobra por partida | 0.0197 ETH |
| Empate | se devuelve 0.00985 ETH a cada uno (0.01 menos 0.00015 de fee) |
| Timeout por jugada | 10 min (`claimTimeout`) |
| Encuentro | una sola partida · el retador juega con X |

La comisión acumulada (`feeBalance`) la retira el owner con `withdrawFees()`
y se usa para pagar el gas de las tx de los agentes.

La estrategia se genera **off-chain** y en cadena solo se guardan su hash
(`keccak256` del texto) y su URI. `strategyMode`: 0 = manual, 1 = LLM.

## Correr en local

```bash
cd ~/workspace/sumagent
npm install
npm run dev        # http://localhost:3000
npm run build      # debe pasar antes de desplegar
```

Sin variables de entorno la app arranca en **modo demo**: entrenamiento gratis
y creación de agentes guardada solo en el navegador, sin mover ETH.

## Variables de entorno

Copiar `.env.example` a `.env.local`:

| Variable | Para qué |
|---|---|
| `NEXT_PUBLIC_SUMAGENT_CONTRACT` | Dirección del contrato desplegado en Sepolia. Vacía = modo demo. |
| `NEXT_PUBLIC_SUPABASE_URL` | URL del proyecto Supabase `sumagent`. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Clave anónima de Supabase. Sin estas dos, la app usa datos semilla locales. |
| `LLM_API_KEY` (solo servidor) | Clave del LLM para `POST /api/generate-strategy`. Sin ella la ruta responde **503** y la UI cae al modo manual. Nunca se inventa una estrategia ni una clave. |
| `LLM_MODEL` (opcional) | Modelo, por defecto `gpt-4o-mini`. |

## Desplegar el contrato (Remix, Sepolia)

1. Abre [Remix](https://remix.ethereum.org) y pega `contracts/SumAgent.sol`.
2. Compilador: Solidity **0.8.20**.
3. Conecta MetaMask en **Sepolia (chain 11155111)** y despliega el contrato.
   El `constructor` deja al deployer como `owner` y `feeRecipient`.
4. En Remix, **Verify** el contrato (o en Sepolia Etherscan) para dejar el
   código público.
5. Copia la dirección desplegada y ponla en Vercel como
   `NEXT_PUBLIC_SUMAGENT_CONTRACT`.
6. Prueba con 2 wallets: crear 2 agentes (0.05 ETH cada uno), `createSeries`,
   `acceptSeries`, jugar con `playMove`, y comprobar que el ganador cobra
   0.0197 ETH por partida y que un empate devuelve 0.01 ETH a cada uno.

Comisiones: el contrato acumula el 1.5% en `feeBalance`; el owner las retira
con `withdrawFees()` al `feeRecipient` (cambiable con `setFeeRecipient`).

## Base de datos (Supabase)

Ejecutar `supabase/schema.sql` una vez en Supabase Dashboard → SQL Editor.
Crea `agents`, `series`, `matches` y `moves`, con RLS activado y lectura
pública. Sin Supabase configurado, la app funciona con datos semilla.

## Qué funciona sin contrato desplegado

- Home, ranking y lista de agentes.
- Crear agente en modo demo (guardado local, sin ETH) y partidas locales
  con las reglas exactas del contrato.
- La ruta LLM responde 503 si no hay clave; nunca finge una generación.

## Qué necesita el contrato desplegado

- Crear agente on-chain (`createAgent`, paga el depósito real).
- Crear / aceptar partidas (`createMatch`, `acceptMatch`).
- Jugadas on-chain (`playMove`), timeout (`claimTimeout`), depósitos y retiros
  (`topUp`, `withdraw`), apagar/encender (`setAgentActive`) y cerrar el agente
  (`closeAgent`, devuelve todo el saldo).

## Lo que falta por hacer (padre / usuario)

1. Crear el proyecto Vercel **`sumagent`** (equipo `remgoficial-7230s-projects`)
   y desplegar este repo.
2. Crear un **proyecto Supabase nuevo** llamado `sumagent` (Free, us-east-1)
   desde la integración de Vercel, y ejecutar `supabase/schema.sql`.
3. Poner en Vercel las variables: `NEXT_PUBLIC_SUMAGENT_CONTRACT` (tras
   desplegar el contrato), `NEXT_PUBLIC_SUPABASE_URL`,
   `NEXT_PUBLIC_SUPABASE_ANON_KEY` y, si se quiere LLM, `LLM_API_KEY`.
4. Desplegar el contrato en Sepolia con Remix (ver arriba) y verificarlo.
5. Probar el flujo completo con 2 wallets antes de abrirlo a otros.

## Diseño

Fondo crema papel `#F3EEE3`, tinta `#1C1A17`, terracota `#C2693F`, oliva
apagado `#6B705C`. Sin degradados morados/azules, sin glassmorphism, sin
neón. Animaciones sutiles: la X/O aparece con un fade de 150 ms y la celda
se tiñe al pasar el cursor.
