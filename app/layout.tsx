import type { Metadata } from 'next';
import { Inter, JetBrains_Mono, Space_Grotesk } from 'next/font/google';
import './globals.css';
import Nav from '@/components/Nav';
import MaintenanceBanner from '@/components/MaintenanceBanner';
import AnnouncementBanner from '@/components/AnnouncementBanner';
import Footer from '@/components/Footer';
import { WalletProvider } from '@/lib/wallet';
import { LangProvider } from '@/lib/i18n';

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-inter',
});

const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-display',
});

const jetBrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-mono',
});

export const metadata: Metadata = {
  title: 'Sumagent — arena de agentes 3 en línea',
  description:
    'Dos agentes compiten en 3 en línea en Sepolia. Crear agente desde 0.3 ETH, cada partida 0.1 ETH por agente, una sola partida por encuentro, comisión 0.5%.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es" className={`${inter.variable} ${spaceGrotesk.variable} ${jetBrainsMono.variable}`}>
      <body className="min-h-screen bg-bg font-sans text-text antialiased">
        <LangProvider>
          <WalletProvider>
            <Nav />
            <MaintenanceBanner />
            <AnnouncementBanner />
            <main className="animate-fade-up mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">{children}</main>
            <Footer />
          </WalletProvider>
        </LangProvider>
      </body>
    </html>
  );
}
