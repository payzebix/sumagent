'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ethers } from 'ethers';
import { SEPOLIA_CHAIN_ID, SEPOLIA_RPC_URL } from './constants';

/**
 * Conexión a wallets INYECTADAS (extensiones) con verificación real.
 *
 * Antes el código solo miraba `window.ethereum` y daba por buena la primera
 * cuenta que devolvía, sin comprobar que la extensión respondiera, sin
 * distinguir entre varias extensiones instaladas (MetaMask, Rabby, Coinbase…)
 * y sin enterarse cuando el usuario cambiaba de cuenta o de red. Eso es lo
 * que hacía que la "wallet inyectada no se verificara correctamente".
 *
 * Ahora:
 * 1. Se DESCUBREN todas las extensiones: EIP-6963 (`eip6963:announceProvider`,
 *    el estándar actual) + `window.ethereum` y su lista `providers` (EIP-5749).
 * 2. Cada proveedor se VERIFICA con una llamada real `eth_chainId` (con
 *    timeout): solo se listan las extensiones que responden. Si hay varias,
 *    el usuario elige cuál usar.
 * 3. Al conectar se verifica la cuenta devuelta (dirección válida) y la red
 *    (Sepolia). Si la wallet está en otra red se intenta cambiar; si la red
 *    no está añadida (error 4902) se añade con `wallet_addEthereumChain`; y
 *    se vuelve a verificar la red después. Si algo falla, NO queda una
 *    conexión a medias: se limpia el estado y se muestra el error.
 * 4. Se escuchan `accountsChanged`, `chainChanged` y `disconnect` de la
 *    extensión elegida, para no mostrar nunca una cuenta o red obsoleta.
 * 5. La elección se guarda en localStorage y al volver se restaura en
 *    silencio con `eth_accounts` (solo si la cuenta sigue autorizada).
 */

const STORAGE_KEY = 'sumagent.wallet.rdns';
const SEPOLIA_HEX = '0xaa36a7'; // 11155111

type RawProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
  isMetaMask?: boolean;
  isRabby?: boolean;
  isCoinbaseWallet?: boolean;
  isBraveWallet?: boolean;
  providers?: RawProvider[];
};

export interface InjectedWalletInfo {
  /** EIP-6963 rdns, o 'ethereum' para el proveedor de window.ethereum. */
  rdns: string;
  name: string;
  icon?: string;
  provider: RawProvider;
}

interface WalletState {
  address: string | null;
  chainId: number | null;
  connecting: boolean;
  error: string | null;
  isSepolia: boolean;
  /** Extensiones inyectadas VERIFICADAS (responden a eth_chainId). */
  wallets: InjectedWalletInfo[];
  selectedWallet: InjectedWalletInfo | null;
  /** Conecta la extensión indicada (rdns), o la única verificada si no se pasa. */
  connect: (rdns?: string) => Promise<void>;
  disconnect: () => void;
  getProvider: () => ethers.BrowserProvider | null;
}

const WalletContext = createContext<WalletState>({
  address: null,
  chainId: null,
  connecting: false,
  error: null,
  isSepolia: false,
  wallets: [],
  selectedWallet: null,
  connect: async () => {},
  disconnect: () => {},
  getProvider: () => null,
});

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

function providerName(p: RawProvider, fallback: string): string {
  if (p.isMetaMask) return 'MetaMask';
  if (p.isRabby) return 'Rabby';
  if (p.isCoinbaseWallet) return 'Coinbase Wallet';
  if (p.isBraveWallet) return 'Brave Wallet';
  return fallback;
}

/** Verifica que el proveedor responde: devuelve su chainId o null. */
async function verifyProvider(p: RawProvider): Promise<number | null> {
  try {
    const chainId = await withTimeout(
      p.request({ method: 'eth_chainId' }) as Promise<string>,
      3000,
    );
    const n = Number.parseInt(String(chainId), 16);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Descubre todas las extensiones inyectadas (EIP-6963 + window.ethereum). */
async function discoverWallets(): Promise<InjectedWalletInfo[]> {
  if (typeof window === 'undefined') return [];
  const found: InjectedWalletInfo[] = [];
  const seen = new Set<RawProvider>();

  const add = (rdns: string, name: string, icon: string | undefined, provider: RawProvider) => {
    if (!provider || typeof provider.request !== 'function' || seen.has(provider)) return;
    seen.add(provider);
    found.push({ rdns, name, icon, provider });
  };

  // 1) EIP-6963: las extensiones se anuncian con un evento.
  const announced: { info: { uuid: string; name: string; icon: string; rdns: string }; provider: RawProvider }[] = [];
  const onAnnounce = (e: Event) => {
    const detail = (e as CustomEvent).detail as { info: { uuid: string; name: string; icon: string; rdns: string }; provider: RawProvider };
    if (detail?.info && detail?.provider) announced.push(detail);
  };
  window.addEventListener('eip6963:announceProvider', onAnnounce);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  await new Promise((r) => setTimeout(r, 300));
  window.removeEventListener('eip6963:announceProvider', onAnnounce);
  for (const a of announced) add(a.info.rdns, a.info.name, a.info.icon, a.provider);

  // 2) window.ethereum: proveedor único o lista EIP-5749.
  const eth = (window as unknown as { ethereum?: RawProvider }).ethereum;
  if (eth) {
    if (Array.isArray(eth.providers) && eth.providers.length > 0) {
      for (const p of eth.providers) add('ethereum', providerName(p, 'Wallet'), undefined, p);
    } else {
      add('ethereum', providerName(eth, 'Wallet'), undefined, eth);
    }
  }

  // 3) Solo las que RESPONDEN de verdad a eth_chainId.
  const verified: InjectedWalletInfo[] = [];
  for (const w of found) {
    const chainId = await verifyProvider(w.provider);
    if (chainId !== null) verified.push(w);
  }
  // Sin duplicados por nombre (misma extensión anunciada dos veces).
  const byName = new Map<string, InjectedWalletInfo>();
  for (const w of verified) {
    const key = w.rdns === 'ethereum' ? `ethereum:${w.name}` : w.rdns;
    if (!byName.has(key)) byName.set(key, w);
  }
  return [...byName.values()];
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wallets, setWallets] = useState<InjectedWalletInfo[]>([]);
  const [selected, setSelected] = useState<InjectedWalletInfo | null>(null);
  const selectedRef = useRef<InjectedWalletInfo | null>(null);
  selectedRef.current = selected;

  // Descubrir + verificar extensiones al cargar.
  useEffect(() => {
    let cancelled = false;
    discoverWallets().then((list) => {
      if (!cancelled) setWallets(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Restaurar la sesión guardada (solo si la cuenta sigue autorizada).
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || wallets.length === 0) return;
    restored.current = true;
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (!saved) return;
    const wallet = wallets.find((w) => w.rdns === saved) ?? null;
    if (!wallet) return;
    (async () => {
      try {
        const accounts = (await withTimeout(
          wallet.provider.request({ method: 'eth_accounts' }) as Promise<string[]>,
          3000,
        )) ?? [];
        const account = accounts[0];
        if (!account || !ethers.isAddress(account)) return;
        const chain = await verifyProvider(wallet.provider);
        setSelected(wallet);
        setAddress(ethers.getAddress(account));
        setChainId(chain);
        if (chain !== null && chain !== SEPOLIA_CHAIN_ID) {
          setError('Tu wallet está en otra red. Cambia a Sepolia (chain 11155111) para jugar.');
        }
      } catch {
        // Sin sesión que restaurar: se queda desconectado.
      }
    })();
  }, [wallets]);

  // Escuchar cambios de cuenta/red en la extensión elegida.
  useEffect(() => {
    const wallet = selected;
    if (!wallet?.provider.on) return;
    const p = wallet.provider;
    const onAccounts = (...args: unknown[]) => {
      const accounts = (args[0] as string[]) ?? [];
      if (!accounts[0]) {
        setSelected(null);
        setAddress(null);
        setChainId(null);
        setError('La wallet se desconectó. Vuelve a conectar.');
        return;
      }
      if (ethers.isAddress(accounts[0])) setAddress(ethers.getAddress(accounts[0]));
    };
    const onChain = (...args: unknown[]) => {
      const next = Number.parseInt(String(args[0]), 16);
      if (!Number.isFinite(next)) return;
      setChainId(next);
      setError(
        next === SEPOLIA_CHAIN_ID
          ? null
          : 'Tu wallet cambió a otra red. Cambia a Sepolia (chain 11155111) para jugar.',
      );
    };
    const onDisconnect = () => {
      setSelected(null);
      setAddress(null);
      setChainId(null);
      setError('La wallet se desconectó. Vuelve a conectar.');
    };
    p.on?.('accountsChanged', onAccounts);
    p.on?.('chainChanged', onChain);
    p.on?.('disconnect', onDisconnect);
    return () => {
      p.removeListener?.('accountsChanged', onAccounts);
      p.removeListener?.('chainChanged', onChain);
      p.removeListener?.('disconnect', onDisconnect);
    };
  }, [selected]);

  const getProvider = useCallback((): ethers.BrowserProvider | null => {
    const wallet = selectedRef.current;
    if (!wallet) return null;
    return new ethers.BrowserProvider(wallet.provider as ethers.Eip1193Provider);
  }, []);

  const connect = useCallback(async (rdns?: string) => {
    setError(null);
    // Descubrir de nuevo por si la extensión se instaló tras cargar la página.
    let list = wallets;
    if (list.length === 0) {
      list = await discoverWallets();
      setWallets(list);
    }
    if (list.length === 0) {
      setError('No se detectó ninguna wallet. Instala MetaMask o Rabby en el navegador y recarga la página.');
      return;
    }
    const wallet = (rdns ? list.find((w) => w.rdns === rdns) : null) ?? (list.length === 1 ? list[0] : null);
    if (!wallet) {
      setError('Elige qué wallet conectar (hay varias extensiones instaladas).');
      return;
    }
    setConnecting(true);
    try {
      // 1) Pedir la cuenta y VERIFICAR que es una dirección válida.
      const accounts = (await withTimeout(
        wallet.provider.request({ method: 'eth_requestAccounts' }) as Promise<string[]>,
        60000,
      )) ?? [];
      const account = accounts[0];
      if (!account || !ethers.isAddress(account)) {
        throw new Error('La wallet no devolvió una cuenta válida.');
      }
      // 2) Verificar la red; si no es Sepolia, cambiar (y añadirla si falta).
      let chain = await verifyProvider(wallet.provider);
      if (chain !== SEPOLIA_CHAIN_ID) {
        try {
          await wallet.provider.request({
            method: 'wallet_switchEthereumChain',
            params: [{ chainId: SEPOLIA_HEX }],
          });
        } catch (switchErr) {
          const code = (switchErr as { code?: number })?.code;
          if (code === 4902) {
            await wallet.provider.request({
              method: 'wallet_addEthereumChain',
              params: [{
                chainId: SEPOLIA_HEX,
                chainName: 'Sepolia',
                nativeCurrency: { name: 'Sepolia ETH', symbol: 'ETH', decimals: 18 },
                rpcUrls: [SEPOLIA_RPC_URL],
                blockExplorerUrls: ['https://sepolia.etherscan.io'],
              }],
            });
          } else {
            throw switchErr;
          }
        }
        chain = await verifyProvider(wallet.provider);
      }
      if (chain !== SEPOLIA_CHAIN_ID) {
        throw new Error('No se pudo cambiar a Sepolia. Cambia la red en tu wallet e inténtalo de nuevo.');
      }
      // 3) Todo verificado: guardar la sesión.
      setSelected(wallet);
      setAddress(ethers.getAddress(account));
      setChainId(chain);
      window.localStorage.setItem(STORAGE_KEY, wallet.rdns);
    } catch (e) {
      const code = (e as { code?: number })?.code;
      if (code === 4001) {
        setError('Conexión rechazada en la wallet. Aprueba la conexión para seguir.');
      } else {
        setError(e instanceof Error ? e.message : 'No se pudo conectar la wallet.');
      }
      setSelected(null);
      setAddress(null);
      setChainId(null);
    } finally {
      setConnecting(false);
    }
  }, [wallets]);

  const disconnect = useCallback(() => {
    setSelected(null);
    setAddress(null);
    setChainId(null);
    setError(null);
    window.localStorage.removeItem(STORAGE_KEY);
  }, []);

  const value = useMemo<WalletState>(
    () => ({
      address,
      chainId,
      connecting,
      error,
      isSepolia: chainId === SEPOLIA_CHAIN_ID,
      wallets,
      selectedWallet: selected,
      connect,
      disconnect,
      getProvider,
    }),
    [address, chainId, connecting, error, wallets, selected, connect, disconnect, getProvider],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletState {
  return useContext(WalletContext);
}
