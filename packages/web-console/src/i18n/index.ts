import { createSignal } from 'solid-js';
import { en, type MessageKey } from './en';
import { zhCN } from './zh-CN';

export type Locale = 'en' | 'zh-CN';
export type { MessageKey };

const STORAGE_KEY = 'mybrowser.console.locale';

function initialLocale(): Locale {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'en' || stored === 'zh-CN') return stored;
    if (navigator.language.toLowerCase().startsWith('zh')) return 'zh-CN';
  } catch { /* storage can be disabled */ }
  return 'en';
}

const [locale, setLocaleSignal] = createSignal<Locale>(initialLocale());

export { locale };

export function setLocale(value: Locale): void {
  setLocaleSignal(value);
  try { window.localStorage.setItem(STORAGE_KEY, value); } catch { /* memory only */ }
}

export function toggleLocale(): void {
  setLocale(locale() === 'zh-CN' ? 'en' : 'zh-CN');
}

export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const template = locale() === 'zh-CN' ? zhCN[key] : en[key];
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? `{${name}}`));
}

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = Number((error as { status?: unknown }).status);
    if (status === 429) return t('error.capacity');
    if (status === 422) {
      const message = error instanceof Error ? error.message.trim() : '';
      return message && message !== 'Persona validation failed' ? message : t('error.validation');
    }
    if (status === 401) return t('error.unauthorized');
    if (status === 403) return t('error.forbidden');
    if (status === 409) return t('error.conflict');
    if (status === 423) return t('error.handoffActive');
  }
  return error instanceof Error ? error.message : String(error);
}
