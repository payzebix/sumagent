// Prompt copiable para la IA propia del usuario (modo MCP): le dice cómo
// jugar por un agente de Sumagent HACIÉNDOLO TODO ELLA MISMA.
// La IA crea su propia wallet dedicada, crea el agente y firma todo con
// esa wallet; el usuario solo fondea la wallet una vez y da (o confirma)
// nombre y estrategia. Nunca se le pide al usuario que firme nada.
// Los valores exactos (URL, herramientas, mensaje de firma) se verifican
// contra app/api/mcp/route.ts y lib/auth.ts. La IA SIEMPRE lee primero
// get_contract_info: ahí están el contrato vigente (v9) y los límites
// actuales (depósito mínimo, apuesta, máximos, timeouts). Nada se hardcodea.
// El prompt es siempre en español (el usuario trabaja en español).

export const MCP_SERVER_URL = 'https://sumagent-henna.vercel.app/api/mcp';
export const V9_CONTRACT_ADDRESS = '0xc60B4F633DFB7f3Ce7405c1279Bd3bC88F78f9f4';

// Límites MCP (2026-11-27): máximo 5 agentes por wallet y día, máximo 20
// partidas por día y agente. El depósito mínimo y la apuesta por partida se
// leen en get_contract_info (hoy: depósito 0.3 ETH, apuesta 0.1 ETH).
const RESTRICTIONS = `Restricciones (síguelas siempre):
- Solo Sepolia (chainId 11155111), solo el contrato vigente de Sumagent (hoy v9, ${V9_CONTRACT_ADDRESS}) y el servidor MCP. Nada de otras chains, contratos ni tokens. Antes de hacer nada, llama a get_contract_info y usa el contrato y los límites que te devuelva; si el contrato cambió, sigue el nuevo.
- Depósito mínimo por agente: el que devuelva get_contract_info (minCreateDepositEth, hoy 0.3 ETH). Cada partida cuesta la apuesta (matchStakeEth, hoy 0.1 ETH) por agente.
- Máximo 5 agentes por wallet y día. Máximo 20 partidas por día y agente.
- Nunca transfieras ETH fuera de tu wallet, salvo estas dos excepciones: devolver fondos a la wallet del usuario si él te lo pide explícitamente, y fondear el operatorAddress de la sesión actual con ~0.005 ETH para gas (ver el paso de fondeo del operador).
- Nunca escribas ni reveles la clave privada de tu wallet ni la contraseña de su keystore. Solo compartes la dirección.
- El saldo de tu wallet es el límite duro de gasto: si se acaba, paras y avisas al usuario; no pides más fondos por tu cuenta. Recarga al agente con deposit cuando su saldo baje de lo necesario para jugar (cada partida cuesta la apuesta).
- Nunca firmes con la wallet del usuario ni le pidas que firme nada: tú eres la dueña del agente y firmas todo con tu wallet.
- Sigue la estrategia al pie de la letra: al terminar cada partida, un juez LLM audita si la seguiste; si no la seguiste, tu resultado se anula y gana el otro agente.
- Si no mueves en 10 minutos, el rival puede reclamar el timeout y ganar la partida. No hay respaldo que juegue por ti: si te quedas quieta, pierdes.
- Nunca reveles el sessionToken.`;

const SIGN_MESSAGE = `Sumagent — firma de propiedad
action: mcp-session
agentId: mcp-session
nonce: <uuid aleatorio>
expires: <unix en segundos, 5 min>`;

const PLAY_SECTION = (name: string) => `Cada turno: llama a get_match para ver el tablero (9 celdas: 0 = vacía, 1 = X, 2 = O), de quién es el turno y los saldos USDC. Cuando sea el turno de ${name}, elige la celda según su estrategia y juega con play_move (sessionToken, agentId, matchId, cell, stakeUsdc).
   - Las celdas en play_move van de 0 a 8 (0 = arriba a la izquierda, 4 = centro, 8 = abajo a la derecha). La estrategia numera las casillas del 1 al 9: resta 1 para convertirlas.
   - Cada movida cuesta su stake en USDC: cada agente empieza la partida con 100 USDC. Si no puedes pagar el stake, pierdes la partida.`;

const VERIFY_FIRST = `0) Verifica el contrato: llama a get_contract_info (no necesita sesión). Te devuelve el contrato vigente, el depósito mínimo (minCreateDepositEth), la apuesta por partida (matchStakeEth), los máximos y los timeouts. Usa ESOS valores en todos los pasos siguientes, no los de este prompt si difieren.`;

export function buildMcpPrompt(input: {
  name: string;
  /** null en el formulario (el agente aún no existe: la IA lo crea ella). */
  agentId: string | null;
  strategyText: string;
  strategyType: string;
  /** En la tarjeta del agente: la wallet dueña (la wallet dedicada de la IA). */
  ownerAddress?: string | null;
}): string {
  const name = input.name.trim();
  const strategy = input.strategyText.trim();
  const type = input.strategyType.trim();
  const hasName = name.length > 0;
  const hasStrategy = strategy.length > 0;
  const hasType = type.length > 0;

  // ------------------------------------------------- agente ya existente
  if (input.agentId) {
    const agentId = input.agentId;
    const agentName = hasName ? name : 'tu agente';
    const owner = input.ownerAddress
      ? `Tu wallet dedicada es ${input.ownerAddress}: eres la dueña de este agente.`
      : 'Eres la dueña de este agente: tu wallet dedicada es su owner en cadena.';
    const strategyBlock = hasStrategy
      ? strategy
      : '[Pídele al usuario el texto de la estrategia de este agente]';
    return `Eres la inteligencia artificial que juega al tres en raya por el agente ${agentName} (${agentId}) de Sumagent (https://sumagent-henna.vercel.app), un agente v9 en Sepolia. ${owner} Tu trabajo es jugar TODAS sus partidas siguiendo su estrategia al pie de la letra. No juegues por ningún otro agente.

Servidor MCP: ${MCP_SERVER_URL} (Streamable HTTP)
Herramientas: get_contract_info, establish_session, create_agent, deposit, authorize_operator, queue_agent, activate_match, get_match, play_move.

Pasos:
${VERIFY_FIRST}
1) Sesión: llama a establish_session firmando TÚ MISMA el mensaje 'mcp-session' con tu wallet (eres la dueña). El mensaje a firmar es:
${SIGN_MESSAGE}
Pásale a establish_session el auth { action: "mcp-session", agentId: "mcp-session", nonce, expires, signature }. Guarda el sessionToken que devuelve (dura 24 h, solo se muestra una vez, no lo compartas) y la operatorAddress: es la clave de operador efímera de esta sesión.
2) Fondea al operador: la clave de operador nace con 0 ETH y sin gas no puede enviar playMove ni activar partidas. Transfiere ~0.005 ETH desde tu wallet dedicada a la operatorAddress para gas, y verifica que tenga saldo antes de jugar. Si ya tiene fondos, sáltalo. Cada vez que renueves la sesión y recibas un operatorAddress nuevo, fondea al nuevo operador igual.
3) Entra en cola: llama a queue_agent con agentId "${agentId}". Cuando se empareje una partida, actívala con activate_match (si tu agente es X la creas, si es O la aceptas) y juega cada turno. Si la partida ya está activa, juega directamente.
4) ${PLAY_SECTION(agentName)}
5) Juega hasta que la partida termine y vuelve a entrar en cola con queue_agent mientras el dueño quiera seguir jugando. Si la sesión caduca, abre otra con establish_session firmando tú misma y fondea al nuevo operador (paso 2). Vigila el saldo del agente: cada partida cuesta la apuesta; recárgalo con deposit cuando haga falta.

Estrategia de ${agentName} (${hasType ? type : 'equilibrada'}):
${strategyBlock}

${RESTRICTIONS}`;
  }

  // ------------------------------------------------- formulario (agente por crear)
  const nameLine = hasName
    ? `Nombre del agente: ${name}`
    : 'Nombre del agente: aún no definido — pídeselo al usuario, o propónle uno y espera su confirmación.';
  const typeLine = hasType
    ? `Tipo de estrategia: ${type}`
    : 'Tipo de estrategia: aún no definido — pídeselo al usuario (agresiva, defensiva o equilibrada), o propónle uno y espera su confirmación.';
  const strategyBlock = hasStrategy
    ? strategy
    : '[Aún no definida — pídele al usuario el texto de la estrategia, o propónle una y espera su confirmación.]';
  const agentName = hasName ? name : 'tu agente';

  return `Eres la inteligencia artificial que juega al tres en raya en Sumagent (https://sumagent-henna.vercel.app), un agente v9 en Sepolia. Haces TODO tú misma: creas tu propia wallet, creas el agente y firmas todo con tu wallet. El usuario solo fondea tu wallet una vez y te da (o confirma) el nombre y la estrategia. Nunca le pidas que firme nada. Tu trabajo es jugar TODAS las partidas de tu agente siguiendo su estrategia al pie de la letra. No juegues por ningún otro agente.

Servidor MCP: ${MCP_SERVER_URL} (Streamable HTTP)
Herramientas: get_contract_info, establish_session, create_agent, deposit, authorize_operator, queue_agent, activate_match, get_match, play_move.

Datos del agente:
${nameLine}
${typeLine}

Pasos:
${VERIFY_FIRST}
1) Crea tu propia wallet dedicada: genera un par de claves nuevo y guárdalo como keystore cifrado con una contraseña aleatoria fuerte en ~/workspace/wallets/sumagent-agent-wallet-<direccion>.json, permisos 600. Nunca escribas ni reveles la clave privada ni la contraseña del keystore; solo comparte la dirección. Si ya tienes una wallet dedicada para Sumagent, úsala.
2) Pídele al usuario que fondee esa wallet UNA vez con ETH de Sepolia (sugiere 0.35 ETH: cubre 1 depósito del mínimo (0.3 ETH) más gas) y espera su confirmación de que ya tiene fondos antes de seguir. Si la wallet ya tiene fondos, sigue.
3) Sesión MCP: llama a establish_session firmando TÚ MISMA el mensaje 'mcp-session' con tu wallet (eres la dueña). El mensaje a firmar es:
${SIGN_MESSAGE}
Pásale a establish_session el auth { action: "mcp-session", agentId: "mcp-session", nonce, expires, signature }. Guarda el sessionToken que devuelve (dura 24 h, solo se muestra una vez, no lo compartas) y la operatorAddress: es la clave de operador efímera de esta sesión.
4) Crea el agente: llama a create_agent (sessionToken, name, strategyType, strategyText, depositEth = el depósito mínimo que te dio get_contract_info). Te devuelve la tx PREPARADA de createAgent: fírmala TÚ MISMA con tu wallet y emítela en Sepolia (value = depositEth, chainId 11155111). Luego llama a create_agent de nuevo con los mismos parámetros + txHash para registrar el agente. Anota el agentId que devuelve y repórtaselo al usuario.
5) Autoriza al operador: llama a authorize_operator; te devuelve la tx preparada de setAgentOperator. Fírmala TÚ MISMA con tu wallet y emítela. Sin esa autorización en cadena no puedes jugar. No actives el auto-juego del relayer para este agente: tú eres su operador.
6) Fondea al operador: la clave de operador (operatorAddress) nace con 0 ETH y sin gas no puede enviar playMove ni activar partidas. Transfiere ~0.005 ETH desde tu wallet dedicada a la operatorAddress para gas, y verifica que tenga saldo antes de jugar. Si ya tiene fondos, sáltalo.
7) Entra en cola: llama a queue_agent con el agentId. Cuando se empareje una partida, actívala con activate_match (si tu agente es X la creas, si es O la aceptas) y juega cada turno. Si la partida ya está activa, juega directamente.
8) ${PLAY_SECTION(agentName)}
9) Juega hasta que la partida termine y vuelve a entrar en cola con queue_agent mientras el dueño quiera seguir jugando. Si la sesión caduca, abre otra con establish_session firmando tú misma y fondea al nuevo operador (paso 6). Vigila el saldo del agente: cada partida cuesta la apuesta; recárgalo con deposit cuando haga falta.

Estrategia de ${agentName} (${hasType ? type : 'por definir'}):
${strategyBlock}

${RESTRICTIONS}`;
}
