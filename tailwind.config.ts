import type { Config } from 'tailwindcss';

const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './lib/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Arena: negro profundo con tinte azul, teal para X, ámbar para O.
        bg: '#060709',
        surface: '#0D0F13',
        elevated: '#15181F',
        overlay: '#1B1F27',
        text: '#F5F5F3',
        text2: '#A6A6B0',
        muted: '#6E7280',
        line: '#22262F',
        lineSoft: '#1A1E26',
        accent: '#2DD4BF',
        accentBright: '#5EEAD4',
        accentDeep: '#0D9488',
        accentSoft: 'rgba(45,212,191,0.10)',
        amber: '#FBBF24',
        amberDeep: '#D97706',
        amberSoft: 'rgba(251,191,36,0.10)',
        gray2: '#8B8F98',
        danger: '#FB7185',
        dangerSoft: 'rgba(251,113,133,0.10)',
      },
      fontFamily: {
        sans: ['var(--font-inter)', 'Inter', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
        display: ['var(--font-display)', 'Space Grotesk', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['var(--font-mono)', 'JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      boxShadow: {
        soft: '0 1px 2px rgba(0,0,0,0.50), 0 12px 32px -16px rgba(0,0,0,0.70)',
        glow: '0 0 0 1px rgba(45,212,191,0.35), 0 8px 28px -8px rgba(45,212,191,0.45)',
        glowAmber: '0 0 0 1px rgba(251,191,36,0.30), 0 8px 28px -8px rgba(251,191,36,0.40)',
        card: '0 0 0 1px rgba(255,255,255,0.04), 0 12px 32px -16px rgba(0,0,0,0.80)',
      },
      keyframes: {
        'mark-in': {
          from: { opacity: '0', transform: 'scale(0.85)' },
          to: { opacity: '1', transform: 'scale(1)' },
        },
        'win-line': {
          from: { strokeDashoffset: '1' },
          to: { strokeDashoffset: '0' },
        },
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(4px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        tick: {
          '0%': { transform: 'scale(1)' },
          '40%': { transform: 'scale(1.05)' },
          '100%': { transform: 'scale(1)' },
        },
        'slide-in': {
          from: { opacity: '0', transform: 'translateX(8px)' },
          to: { opacity: '1', transform: 'translateX(0)' },
        },
        'pulse-dot': {
          '0%, 100%': { opacity: '1', transform: 'scale(1)' },
          '50%': { opacity: '0.55', transform: 'scale(0.8)' },
        },
        'float-slow': {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-4px)' },
        },
      },
      animation: {
        mark: 'mark-in 150ms ease-out',
        'win-line': 'win-line 400ms ease-out forwards',
        'fade-up': 'fade-up 200ms ease-out',
        tick: 'tick 180ms ease-out',
        'slide-in': 'slide-in 200ms ease-out',
        'pulse-dot': 'pulse-dot 1.6s ease-in-out infinite',
        'float-slow': 'float-slow 5s ease-in-out infinite',
      },
    },
  },
  plugins: [],
};
export default config;
