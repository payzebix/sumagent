'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useWallet } from '@/lib/wallet';
import { useLang } from '@/lib/i18n';
import { shortAddress } from '@/lib/store';
import { Button } from '@/components/ui/Button';

const LINKS: { href: string; key?: string; label?: string }[] = [
  { href: '/', key: 'nav.home' },
  { href: '/agents', key: 'nav.agents' },
  { href: '/torneos', key: 'nav.tournaments' },
  { href: '/historial', key: 'nav.history' },
  { href: '/leaderboard', key: 'nav.leaderboard' },
  { href: '/status', label: 'Estado' },
];

export default function Nav() {
  const pathname = usePathname();
  const { address, connecting, error, connect, disconnect, wallets, selectedWallet } = useWallet();
  const { lang, setLang, t } = useLang();
  const [showPicker, setShowPicker] = useState(false);

  async function onConnectClick() {
    if (wallets.length > 1) {
      setShowPicker((v) => !v);
      return;
    }
    // 0 o 1 wallets verificadas: conectar directo (con 0, muestra el error).
    await connect();
  }

  async function pickWallet(rdns: string) {
    setShowPicker(false);
    await connect(rdns);
  }

  return (
    <header className="sticky top-0 z-40 border-b border-line/70 bg-bg/80 backdrop-blur-md">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
        <Link href="/" className="group flex items-center gap-2.5 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          <span aria-hidden="true" className="grid h-9 w-9 grid-cols-3 gap-[2px] rounded-lg border border-line bg-surface p-[5px] shadow-card transition-colors group-hover:border-accent/50">
            <span className="rounded-[2px] bg-accent/25" />
            <span className="flex items-center justify-center font-display text-[11px] font-bold leading-none text-accent">X</span>
            <span className="rounded-[2px] bg-amber/20" />
            <span className="rounded-[2px] bg-lineSoft" />
            <span className="flex items-center justify-center font-display text-[11px] font-bold leading-none text-amber">O</span>
            <span className="rounded-[2px] bg-lineSoft" />
            <span className="rounded-[2px] bg-accent/15" />
            <span className="rounded-[2px] bg-lineSoft" />
            <span className="flex items-center justify-center font-display text-[11px] font-bold leading-none text-accent">X</span>
          </span>
          <span className="font-display text-2xl font-bold tracking-tight text-text">
            Sum<span className="text-accent">agent</span>
          </span>
        </Link>
        <span className="hidden rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium tracking-wide text-muted sm:inline">
          {t('nav.badge')}
        </span>
        <nav className="ml-auto flex flex-wrap items-center gap-1">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className={`rounded-full px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                pathname === l.href
                  ? 'bg-accentSoft font-medium text-accent shadow-[inset_0_0_0_1px_rgba(45,212,191,0.25)]'
                  : 'text-text2 hover:bg-elevated hover:text-text'
              }`}
            >
              {l.label ?? (l.key ? t(l.key) : l.href)}
            </Link>
          ))}
        </nav>
        <div className="flex items-center rounded-full border border-line bg-surface p-0.5 text-xs font-medium" role="group" aria-label="Language / Idioma">
          <button
            type="button"
            onClick={() => setLang('es')}
            aria-pressed={lang === 'es'}
            className={`rounded-full px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${lang === 'es' ? 'bg-accentSoft text-accent' : 'text-text2 hover:bg-elevated'}`}
          >
            ES
          </button>
          <button
            type="button"
            onClick={() => setLang('en')}
            aria-pressed={lang === 'en'}
            className={`rounded-full px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${lang === 'en' ? 'bg-accentSoft text-accent' : 'text-text2 hover:bg-elevated'}`}
          >
            EN
          </button>
        </div>
        <div className="relative flex items-center gap-2">
          {address ? (
            <>
              <span className="rounded-full border border-line bg-surface px-2.5 py-1 font-mono text-xs text-text2">
                {selectedWallet ? `${selectedWallet.name} · ` : ''}{shortAddress(address)}
              </span>
              <Button variant="ghost" size="sm" onClick={disconnect}>
                {t('nav.disconnect')}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                size="sm"
                onClick={onConnectClick}
                busy={connecting}
              >
                {connecting ? t('nav.connecting') : wallets.length > 1 ? t('nav.connectMultiple') : t('nav.connect')}
              </Button>
              {showPicker && wallets.length > 1 && (
                <div className="animate-fade-up absolute right-0 top-full z-20 mt-2 w-64 rounded-xl border border-line bg-surface p-2 shadow-soft">
                  <p className="px-2 pb-1 pt-1 text-xs text-muted">
                    {t('nav.pickerTitle', { n: wallets.length })}
                  </p>
                  {wallets.map((w) => (
                    <button
                      key={w.rdns + w.name}
                      onClick={() => pickWallet(w.rdns)}
                      disabled={connecting}
                      className="flex w-full items-center justify-between rounded-md px-3 py-2 text-left text-sm font-medium text-text hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                    >
                      <span>{w.name}</span>
                      <span className="text-xs text-muted">{t('nav.verified')}</span>
                    </button>
                  ))}
                  <p className="px-2 pb-1 pt-1 text-xs text-muted">
                    {t('nav.pickerHint')}
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {error && (
        <p className="mx-auto max-w-6xl px-4 pb-2 text-xs text-danger sm:px-6">{error}</p>
      )}
    </header>
  );
}
