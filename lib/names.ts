// Nombres aleatorios únicos EN INGLÉS para los agentes nuevos.
// Adjetivo + animal en PascalCase, SIN ESPACIOS (p. ej. "SwiftFox") y, si
// hace falta, un número al final ("SwiftFox7"). La unicidad se comprueba
// sin distinguir mayúsculas contra los nombres que ya existen.
// (Los agentes creados antes con nombres en español conservan su nombre:
// el nombre queda grabado on-chain y no se puede cambiar.)

const ADJECTIVES = [
  'Swift', 'Iron', 'Silent', 'Brave', 'Shadow', 'Storm', 'Frost', 'Blaze',
  'Rapid', 'Clever', 'Bold', 'Fierce', 'Golden', 'Silver', 'Crimson', 'Mystic',
  'Noble', 'Wild', 'Sharp', 'Grand', 'Prime', 'Elite', 'Royal', 'Cosmic',
  'Solar', 'Lunar', 'Thunder', 'Ember', 'Arctic', 'Desert', 'Forest', 'Ocean',
];

const ANIMALS = [
  'Fox', 'Wolf', 'Hawk', 'Tiger', 'Bear', 'Owl', 'Lynx', 'Falcon', 'Jaguar',
  'Eagle', 'Lion', 'Panther', 'Cobra', 'Shark', 'Raven', 'Bison', 'Coyote',
  'Viper', 'Orca', 'Mamba', 'Badger', 'Otter', 'Cheetah', 'Leopard',
  'Dragon', 'Phoenix', 'Griffin', 'Kraken', 'Hydra', 'Mantis', 'Scorpion',
];

function pick<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

/** Nombre aleatorio único contra el conjunto dado (sin distinguir mayúsculas). */
export function randomAgentName(existing: Set<string>): string {
  const taken = new Set([...existing].map((n) => n.trim().toLowerCase()));
  for (let attempt = 0; attempt < 200; attempt++) {
    const base = `${pick(ADJECTIVES)}${pick(ANIMALS)}`;
    if (!taken.has(base.toLowerCase())) return base;
    // Colisión: prueba con número al final.
    const withNum = `${base}${2 + Math.floor(Math.random() * 98)}`;
    if (!taken.has(withNum.toLowerCase())) return withNum;
  }
  return `Agent${Date.now().toString().slice(-6)}`;
}

/**
 * Nombre válido: en inglés, sin espacios; solo letras y, opcionalmente,
 * un número al final. 1–32 caracteres (límite del contrato).
 */
export function isValidAgentName(name: string): boolean {
  return /^[A-Za-z]+[0-9]*$/.test(name) && name.length >= 1 && name.length <= 32;
}
