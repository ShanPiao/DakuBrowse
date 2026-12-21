import { createSignal } from 'solid-js';

export type ThemeId = 'obsidian' | 'nordic' | 'moss' | 'amber' | 'paper';

export interface ThemeMeta {
  id: ThemeId;
  swatchBg: string;
  swatchAccent: string;
  light?: boolean;
  terminal: {
    background: string;
    foreground: string;
    cursor: string;
    selectionBackground: string;
  };
}

export const THEMES: readonly ThemeMeta[] = [
  {
    id: 'obsidian',
    swatchBg: '#12141a',
    swatchAccent: '#38bdf8',
    terminal: {
      background: '#07080b',
      foreground: '#e4e4e7',
      cursor: '#38bdf8',
      selectionBackground: 'rgba(56, 189, 248, 0.25)'
    }
  },
  {
    id: 'nordic',
    swatchBg: '#151e2e',
    swatchAccent: '#60a5fa',
    terminal: {
      background: '#090e17',
      foreground: '#e2e8f0',
      cursor: '#60a5fa',
      selectionBackground: 'rgba(96, 165, 250, 0.25)'
    }
  },
  {
    id: 'moss',
    swatchBg: '#101b16',
    swatchAccent: '#34d399',
    terminal: {
      background: '#060b09',
      foreground: '#e2f1ea',
      cursor: '#34d399',
      selectionBackground: 'rgba(52, 211, 153, 0.24)'
    }
  },
  {
    id: 'amber',
    swatchBg: '#1c1712',
    swatchAccent: '#f59e0b',
    terminal: {
      background: '#0b0907',
      foreground: '#f3ece4',
      cursor: '#f59e0b',
      selectionBackground: 'rgba(245, 158, 11, 0.24)'
    }
  },
  {
    id: 'paper',
    swatchBg: '#f8fafc',
    swatchAccent: '#0284c7',
    light: true,
    terminal: {
      background: '#0f172a',
      foreground: '#e2e8f0',
      cursor: '#38bdf8',
      selectionBackground: 'rgba(56, 189, 248, 0.28)'
    }
  }
] as const;

const STORAGE_KEY = 'mybrowser.console.theme';

function isThemeId(value: string | null): value is ThemeId {
  return value !== null && THEMES.some(item => item.id === value);
}

function initialTheme(): ThemeId {
  try {
    const query = new URLSearchParams(window.location.search).get('theme');
    if (isThemeId(query)) return query;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isThemeId(stored)) return stored;
  } catch { /* storage can be disabled */ }
  return 'obsidian';
}

function applyThemeAttr(id: ThemeId): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = id;
  }
}

const initial = initialTheme();
applyThemeAttr(initial);

const [theme, setThemeSignal] = createSignal<ThemeId>(initial);

export { theme };

export function setTheme(next: ThemeId): void {
  setThemeSignal(next);
  applyThemeAttr(next);
  try { window.localStorage.setItem(STORAGE_KEY, next); } catch { /* memory only */ }
}

export function currentThemeMeta(): ThemeMeta {
  return THEMES.find(item => item.id === theme()) ?? THEMES[0];
}
