import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import { ApiError } from '../lib/api';
import { errorMessage, t } from '../i18n';
import { adapterReady, getControlPlane, type CheckResult, type Persona, type PersonaCheckpoint } from '../services';
import { activeEndpoint } from '../stores/endpoints';
import { refreshRuntime, setSelectedInstanceId } from '../stores/runtime';
import { CheckIcon, ChevronIcon, PlayIcon, PlusIcon, RefreshIcon, ShieldIcon } from './Icons';

interface LocalePreset {
  locale: string;
  label: string;
  acceptLanguage: string;
  country: string;
  timezones: string[];
}

const localePresets: LocalePreset[] = [
  { locale: 'en-US', label: 'English (United States)', acceptLanguage: 'en-US,en;q=0.9', country: 'US', timezones: ['America/Los_Angeles', 'America/New_York', 'America/Chicago', 'America/Denver'] },
  { locale: 'en-GB', label: 'English (United Kingdom)', acceptLanguage: 'en-GB,en;q=0.9', country: 'GB', timezones: ['Europe/London'] },
  { locale: 'en-CA', label: 'English (Canada)', acceptLanguage: 'en-CA,en;q=0.9', country: 'CA', timezones: ['America/Toronto'] },
  { locale: 'en-IE', label: 'English (Ireland)', acceptLanguage: 'en-IE,en;q=0.9', country: 'IE', timezones: ['Europe/Dublin'] },
  { locale: 'en-IN', label: 'English (India)', acceptLanguage: 'en-IN,en;q=0.9', country: 'IN', timezones: ['Asia/Kolkata'] },
  { locale: 'en-SG', label: 'English (Singapore)', acceptLanguage: 'en-SG,en;q=0.9', country: 'SG', timezones: ['Asia/Singapore'] },
  { locale: 'en-AU', label: 'English (Australia)', acceptLanguage: 'en-AU,en;q=0.9', country: 'AU', timezones: ['Australia/Sydney'] },
  { locale: 'de-DE', label: 'Deutsch (Deutschland)', acceptLanguage: 'de-DE,de;q=0.9', country: 'DE', timezones: ['Europe/Berlin'] },
  { locale: 'fr-FR', label: 'Français (France)', acceptLanguage: 'fr-FR,fr;q=0.9', country: 'FR', timezones: ['Europe/Paris'] },
  { locale: 'fr-CA', label: 'Français (Canada)', acceptLanguage: 'fr-CA,fr;q=0.9', country: 'CA', timezones: ['America/Toronto'] },
  { locale: 'es-ES', label: 'Español (España)', acceptLanguage: 'es-ES,es;q=0.9', country: 'ES', timezones: ['Europe/Madrid'] },
  { locale: 'pt-BR', label: 'Português (Brasil)', acceptLanguage: 'pt-BR,pt;q=0.9', country: 'BR', timezones: ['America/Sao_Paulo'] },
  { locale: 'it-IT', label: 'Italiano (Italia)', acceptLanguage: 'it-IT,it;q=0.9', country: 'IT', timezones: ['Europe/Rome'] },
  { locale: 'nl-NL', label: 'Nederlands (Nederland)', acceptLanguage: 'nl-NL,nl;q=0.9', country: 'NL', timezones: ['Europe/Amsterdam'] },
  { locale: 'pl-PL', label: 'Polski (Polska)', acceptLanguage: 'pl-PL,pl;q=0.9', country: 'PL', timezones: ['Europe/Warsaw'] },
  { locale: 'ru-RU', label: 'Русский (Россия)', acceptLanguage: 'ru-RU,ru;q=0.9', country: 'RU', timezones: ['Europe/Moscow'] },
  { locale: 'tr-TR', label: 'Türkçe (Türkiye)', acceptLanguage: 'tr-TR,tr;q=0.9', country: 'TR', timezones: ['Europe/Istanbul'] },
  { locale: 'ar-SA', label: 'العربية (السعودية)', acceptLanguage: 'ar-SA,ar;q=0.9', country: 'SA', timezones: ['Asia/Riyadh'] },
  { locale: 'hi-IN', label: 'हिन्दी (भारत)', acceptLanguage: 'hi-IN,hi;q=0.9', country: 'IN', timezones: ['Asia/Kolkata'] },
  { locale: 'ja-JP', label: '日本語 (日本)', acceptLanguage: 'ja-JP,ja;q=0.9', country: 'JP', timezones: ['Asia/Tokyo'] },
  { locale: 'ko-KR', label: '한국어 (대한민국)', acceptLanguage: 'ko-KR,ko;q=0.9', country: 'KR', timezones: ['Asia/Seoul'] },
  { locale: 'zh-CN', label: '简体中文 (中国)', acceptLanguage: 'zh-CN,zh;q=0.9', country: 'CN', timezones: ['Asia/Shanghai'] },
  { locale: 'zh-TW', label: '繁體中文 (台灣)', acceptLanguage: 'zh-TW,zh;q=0.9', country: 'TW', timezones: ['Asia/Taipei'] },
  { locale: 'zh-HK', label: '繁體中文 (香港)', acceptLanguage: 'zh-HK,zh;q=0.9', country: 'HK', timezones: ['Asia/Hong_Kong'] }
];

const timezoneCountry: Record<string, string> = {
  'America/Los_Angeles': 'US', 'America/New_York': 'US', 'America/Chicago': 'US', 'America/Denver': 'US',
  'America/Toronto': 'CA', 'America/Sao_Paulo': 'BR',
  'Europe/London': 'GB', 'Europe/Dublin': 'IE', 'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE', 'Europe/Amsterdam': 'NL', 'Europe/Madrid': 'ES',
  'Europe/Rome': 'IT', 'Europe/Warsaw': 'PL', 'Europe/Moscow': 'RU', 'Europe/Istanbul': 'TR',
  'Asia/Singapore': 'SG', 'Asia/Tokyo': 'JP', 'Asia/Seoul': 'KR', 'Asia/Shanghai': 'CN',
  'Asia/Taipei': 'TW', 'Asia/Hong_Kong': 'HK', 'Asia/Kolkata': 'IN', 'Asia/Riyadh': 'SA',
  'Australia/Sydney': 'AU'
};

function validTimezone(value: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(); return true; }
  catch { return false; }
}

function timezoneLabel(value: string): string {
  const city = value.split('/').pop()?.replaceAll('_', ' ') ?? value;
  return `${city} — ${value}`;
}

export default function PersonaList() {
  const [personas, setPersonas] = createSignal<Persona[]>([]);
  const [selectedId, setSelectedId] = createSignal('');
  const [message, setMessage] = createSignal('');
  const [messageTone, setMessageTone] = createSignal<'neutral' | 'ok' | 'warn' | 'error'>('neutral');
  const [audit, setAudit] = createSignal<CheckResult | null>(null);
  const [formOpen, setFormOpen] = createSignal(true);
  const [creating, setCreating] = createSignal(false);
  const [launchingId, setLaunchingId] = createSignal<string | null>(null);
  const [snapshotOpen, setSnapshotOpen] = createSignal('');
  const [snapshots, setSnapshots] = createSignal<Record<string, PersonaCheckpoint[]>>({});
  const [snapshotLabel, setSnapshotLabel] = createSignal('');
  const [snapshotBusy, setSnapshotBusy] = createSignal('');

  const [label, setLabel] = createSignal(t('persona.defaultLabel'));
  const [locale, setLocale] = createSignal('en-US');
  const [acceptLanguage, setAcceptLanguage] = createSignal('en-US,en;q=0.9');
  const [timezone, setTimezone] = createSignal('America/Los_Angeles');
  const [country, setCountry] = createSignal('US');
  const [proxy, setProxy] = createSignal('http://127.0.0.1:1080');
  const [engineMajor] = createSignal(159);
  const [useGeoip, setUseGeoip] = createSignal(false);

  const currentLocale = createMemo(() =>
    localePresets.find(preset => preset.locale === locale()) ?? localePresets[0]);
  const timezoneOptions = () => currentLocale().timezones;

  const checks = createMemo(() => ({
    label: label().trim().length > 0,
    locale: /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale()),
    acceptLanguage: acceptLanguage().toLowerCase().startsWith(locale().toLowerCase()),
    engine: engineMajor() === 159,
    timezone: validTimezone(timezone()),
    country: !timezoneCountry[timezone()] || timezoneCountry[timezone()] === country(),
    proxy: /^(https?|socks[45]):\/\/[^\s]+$/i.test(proxy().trim())
  }));

  function checkLabel(name: string): string {
    switch (name) {
      case 'label': return t('persona.check.label');
      case 'locale': return t('persona.check.locale');
      case 'acceptLanguage': return t('persona.check.acceptLanguage');
      case 'engine': return t('persona.check.engine');
      case 'timezone': return t('persona.check.timezone');
      case 'country': return t('persona.check.country');
      case 'proxy': return t('persona.check.proxy');
      default: return name;
    }
  }

  const checkEntries = createMemo(() => Object.entries(checks()));
  const failedChecks = createMemo(() =>
    checkEntries().filter(([, ok]) => !ok).map(([name]) => checkLabel(name)));
  const passedCount = createMemo(() => checkEntries().filter(([, ok]) => ok).length);
  const valid = createMemo(() => passedCount() === checkEntries().length);

  const applyLocale = (value: string) => {
    const preset = localePresets.find(item => item.locale === value) ?? localePresets[0];
    setLocale(preset.locale);
    setAcceptLanguage(preset.acceptLanguage);
    setTimezone(preset.timezones[0]);
    setCountry(preset.country);
  };

  const applyTimezone = (value: string) => {
    setTimezone(value);
    const preset = localePresets.find(item => item.locale === locale());
    if (preset) setCountry(preset.country);
  };

  const notify = (text: string, tone: 'neutral' | 'ok' | 'warn' | 'error' = 'neutral') => {
    setMessage(text);
    setMessageTone(tone);
  };

  const notifyError = (error: unknown) => {
    const tone = error instanceof ApiError && (error.status === 409 || error.status === 429) ? 'warn' : 'error';
    const base = errorMessage(error);
    const suffix = error instanceof ApiError && error.retryAfterSeconds ? ` (${error.retryAfterSeconds}s)` : '';
    notify(base + suffix, tone);
  };

  const load = async (autoCollapse = false) => {
    const endpoint = activeEndpoint();
    if (!endpoint?.token || !adapterReady()) {
      setPersonas([]);
      setFormOpen(true);
      return;
    }
    try {
      const list = await getControlPlane().listPersonas(endpoint);
      setPersonas(list);
      if (autoCollapse && list.length > 0) setFormOpen(false);
      if (list.length === 0) setFormOpen(true);
      if (messageTone() === 'error') notify('');
    } catch (error) { notifyError(error); }
  };

  createEffect(() => {
    if (!adapterReady()) return;
    const endpoint = activeEndpoint();
    void endpoint?.token;
    void load(true);
  });

  const create = async () => {
    const endpoint = activeEndpoint();
    if (!endpoint) { notify(t('persona.connectFirst'), 'warn'); return; }
    if (!valid()) {
      notify(t('persona.fixChecksItems', { items: failedChecks().join(', ') }), 'warn');
      return;
    }
    setCreating(true);
    try {
      const created = await getControlPlane().createPersona(endpoint, {
        label: label().trim(),
        engineMajor: engineMajor(),
        locale: locale(),
        acceptLanguage: acceptLanguage().trim(),
        timezone: timezone(),
        egress: { mode: 'proxy', country: country(), sticky: true, endpoint: proxy().trim() }
      });
      setSelectedId(created.id);
      await load(false);
      setFormOpen(false);
      notify(t('persona.created', { label: created.label }), 'ok');
    } catch (error) { notifyError(error); }
    finally { setCreating(false); }
  };

  const validate = async (id: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    try {
      const report = await getControlPlane().validatePersona(endpoint, id);
      setAudit(report);
      notify(
        report.ok ? t('persona.validationPassed') : report.errors?.join('; ') ?? t('persona.validationFailed'),
        report.ok ? 'ok' : 'error'
      );
    } catch (error) { notifyError(error); }
  };

  const auditPersona = async (id: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    try {
      setAudit(await getControlPlane().auditPersona(endpoint, id));
    } catch (error) { notifyError(error); }
  };

  const launch = async (id: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    setLaunchingId(id);
    try {
      const result = await getControlPlane().launchPersona(endpoint, id, {
        headless: true,
        geoip: useGeoip()
      });
      setSelectedInstanceId(result.instance.id);
      await refreshRuntime(endpoint);
      notify(t('persona.launched', { id: result.instance.id }), 'ok');
    } catch (error) { notifyError(error); }
    finally { setLaunchingId(null); }
  };

  const loadSnapshots = async (id: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    try {
      const list = await getControlPlane().listCheckpoints(endpoint, id);
      setSnapshots(previous => ({ ...previous, [id]: list }));
    } catch (error) { notifyError(error); }
  };

  const toggleSnapshots = async (id: string) => {
    if (snapshotOpen() === id) { setSnapshotOpen(''); return; }
    setSnapshotOpen(id);
    setSnapshotLabel('');
    await loadSnapshots(id);
  };

  const checkpointAction = async (id: string, action: 'create' | 'restore' | 'clone' | 'delete', ckptId?: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    setSnapshotBusy(`${id}:${action}`);
    try {
      if (action === 'create') {
        await getControlPlane().createCheckpoint(endpoint, id, snapshotLabel().trim() || undefined);
        setSnapshotLabel('');
        notify(t('persona.snapshotCreated'), 'ok');
      } else if (action === 'restore' && ckptId) {
        await getControlPlane().restoreCheckpoint(endpoint, id, ckptId);
        notify(t('persona.snapshotRestored'), 'ok');
      } else if (action === 'clone' && ckptId) {
        await getControlPlane().cloneCheckpoint(endpoint, id, ckptId, snapshotLabel().trim() || undefined);
        await load(false);
        notify(t('persona.snapshotCloned'), 'ok');
      } else if (action === 'delete' && ckptId) {
        await getControlPlane().deleteCheckpoint(endpoint, id, ckptId);
        notify(t('persona.snapshotDeleted'), 'ok');
      }
      await loadSnapshots(id);
    } catch (error) { notifyError(error); }
    finally { setSnapshotBusy(''); }
  };

  const bannerClass = () => {
    switch (messageTone()) {
      case 'ok': return 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok-text)]';
      case 'warn': return 'border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn-text)]';
      case 'error': return 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-text)]';
      default: return 'border-[var(--border-subtle)] bg-[var(--chip-bg)] text-[var(--text-secondary)]';
    }
  };

  return (
    <section class="panel flex min-h-0 flex-col gap-2.5 p-3">
      {/* Header */}
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <h2 class="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">{t('persona.title')}</h2>
          <span class="chip rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
            {personas().length}
          </span>
        </div>
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            class="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            onClick={() => setFormOpen(open => !open)}
          >
            <Show when={formOpen()} fallback={<PlusIcon class="h-3 w-3" />}>
              <ChevronIcon class="h-3 w-3 rotate-180" />
            </Show>
            <span>{formOpen() ? t('persona.hideForm') : t('persona.new')}</span>
          </button>
          <button
            type="button"
            class="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            onClick={() => void load(false)}
          >
            <RefreshIcon class="h-3 w-3" />
            <span>{t('persona.refresh')}</span>
          </button>
        </div>
      </div>

      {/* Collapsible Creation Form */}
      <Show when={formOpen()}>
        <div class="space-y-2.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
          <div class="grid grid-cols-2 gap-2">
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]">
              {t('persona.label')}
              <input class="field mt-1 w-full px-2 py-1 text-xs" value={label()} onInput={e => setLabel(e.currentTarget.value)} />
            </label>
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]">
              {t('persona.locale')}
              <select class="field mt-1 w-full px-2 py-1 text-xs" value={locale()} onChange={e => applyLocale(e.currentTarget.value)}>
                <For each={localePresets}>{preset => (
                  <option value={preset.locale}>{preset.label} — {preset.locale}</option>
                )}</For>
              </select>
            </label>
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]">
              {t('persona.timezone')}
              <select class="field mt-1 w-full px-2 py-1 font-mono text-xs" value={timezone()} onChange={e => applyTimezone(e.currentTarget.value)}>
                <For each={timezoneOptions()}>{zone => (
                  <option value={zone}>{timezoneLabel(zone)}</option>
                )}</For>
              </select>
            </label>
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]" title={t('persona.autoHint')}>
              {t('persona.acceptLanguage')}
              <div class="field mt-1 w-full truncate px-2 py-1 font-mono text-xs text-[var(--text-muted)]">{acceptLanguage()}</div>
            </label>
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]" title={t('persona.autoHint')}>
              {t('persona.country')}
              <div class="field mt-1 w-full px-2 py-1 font-mono text-xs uppercase text-[var(--text-muted)]">{country()}</div>
            </label>
            <label class="text-[10.5px] font-medium text-[var(--text-muted)]">
              {t('persona.proxy')}
              <input class="field mt-1 w-full px-2 py-1 font-mono text-xs" value={proxy()} onInput={e => setProxy(e.currentTarget.value)} placeholder="http://127.0.0.1:1080" />
              <span class="mt-1 block font-mono text-[9.5px] text-[var(--text-faint)]">{t('persona.proxyHint')}</span>
            </label>
          </div>

          <p class="text-[10px] leading-snug text-[var(--text-muted)]">{t('persona.autoHint')}</p>

          <div class="flex flex-wrap items-center gap-1 text-[10px]">
            <span class="mr-1 font-mono tabular-nums text-[var(--text-faint)]">
              {t('persona.checksSummary', { passed: passedCount(), total: checkEntries().length })}
            </span>
            <For each={checkEntries()}>{([name, ok]) => (
              <span class={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono ${
                ok
                  ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok-text)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-text)]'
              }`}>
                <span class={`h-1.5 w-1.5 rounded-full ${ok ? 'bg-[var(--ok)]' : 'bg-[var(--danger)]'}`} />
                {checkLabel(name)}
              </span>
            )}</For>
          </div>

          <Show when={failedChecks().length > 0}>
            <p class="text-[10px] leading-snug text-[var(--danger-text)]">
              {t('persona.fixChecksItems', { items: failedChecks().join(', ') })}
            </p>
          </Show>

          <div class="flex items-center justify-end pt-0.5">
            <button
              type="button"
              disabled={!valid() || creating()}
              class="btn-primary w-full px-3 py-1.5 text-xs disabled:opacity-40"
              onClick={() => void create()}
            >
              {creating() ? t('persona.creating') : t('persona.create')}
            </button>
          </div>
        </div>
      </Show>

      {/* Launch GeoIP alignment toggle */}
      <label class="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--border-faint)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--text-muted)] select-none transition hover:border-[var(--border-strong)]">
        <span class="truncate">{t('persona.geoip')}</span>
        <input
          type="checkbox"
          class="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
          checked={useGeoip()}
          onChange={event => setUseGeoip(event.currentTarget.checked)}
        />
      </label>

      {/* Status feedback banner */}
      <Show when={message()}>
        <div class={`rounded-lg border px-2.5 py-1.5 font-mono text-[11px] leading-snug ${bannerClass()}`}>
          {message()}
        </div>
      </Show>

      {/* Persona Cards */}
      <div class="scroll-pane max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
        <For each={personas()}>{(persona) => {
          const isSelected = () => selectedId() === persona.id;
          const isLaunching = () => launchingId() === persona.id;
          return (
            <div
              class={`p-2.5 ${isSelected() ? 'card-active' : 'card-idle'}`}
              onClick={() => setSelectedId(persona.id)}
            >
              <div class="flex items-center justify-between gap-2">
                <span class="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{persona.label}</span>
                <div class="flex shrink-0 items-center gap-1">
                  <span class="chip rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {persona.locale}
                  </span>
                  <span class="chip rounded px-1.5 py-0.5 font-mono text-[10px]">
                    {persona.egress.country}
                  </span>
                </div>
              </div>
              <p class="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-faint)]">
                {persona.id} · {persona.timezone}
              </p>
              <div class="mt-2 flex items-center justify-between gap-1.5">
                <div class="flex items-center gap-1">
                  <button
                    type="button"
                    class="btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
                    onClick={e => { e.stopPropagation(); void toggleSnapshots(persona.id); }}
                  >
                    <ChevronIcon class={`h-2.5 w-2.5 transition ${snapshotOpen() === persona.id ? 'rotate-180' : ''}`} />
                    {t('persona.snapshots')}
                  </button>
                  <button
                    type="button"
                    class="btn-secondary px-2 py-0.5 text-[11px]"
                    onClick={e => { e.stopPropagation(); void validate(persona.id); }}
                  >
                    {t('persona.validate')}
                  </button>
                  <button
                    type="button"
                    class="btn-secondary px-2 py-0.5 text-[11px]"
                    onClick={e => { e.stopPropagation(); void auditPersona(persona.id); }}
                  >
                    {t('persona.audit')}
                  </button>
                </div>
                <button
                  type="button"
                  disabled={isLaunching()}
                  class="btn-primary inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] disabled:opacity-50"
                  onClick={e => { e.stopPropagation(); void launch(persona.id); }}
                >
                  <PlayIcon class="h-2.5 w-2.5" />
                  <span>{isLaunching() ? t('persona.launching') : t('persona.launch')}</span>
                </button>
              </div>
              <Show when={snapshotOpen() === persona.id}>
                <div
                  class="mt-2 space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2"
                  onClick={e => e.stopPropagation()}
                >
                  <div class="flex items-center gap-1.5">
                    <input
                      class="field min-w-0 flex-1 px-2 py-1 text-[11px]"
                      placeholder={t('persona.snapshotLabel')}
                      value={snapshotLabel()}
                      onInput={e => setSnapshotLabel(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      disabled={snapshotBusy().startsWith(persona.id + ':')}
                      class="btn-secondary px-2 py-1 text-[10.5px] disabled:opacity-50"
                      onClick={() => void checkpointAction(persona.id, 'create')}
                    >
                      {t('persona.snapshotCreate')}
                    </button>
                  </div>
                  <For each={snapshots()[persona.id] ?? []}>{(checkpoint) => (
                    <div class="flex items-center gap-1.5 rounded-md border border-[var(--border-faint)] bg-[var(--bg-input)] px-2 py-1 text-[10.5px]">
                      <span class="min-w-0 flex-1 truncate font-mono">
                        {checkpoint.label || checkpoint.ckptId}
                        <span class="ml-1 text-[var(--text-faint)]">· {Math.max(0.1, checkpoint.sizeBytes / 1_048_576).toFixed(1)} MB</span>
                      </span>
                      <button
                        type="button"
                        disabled={snapshotBusy().startsWith(persona.id + ':')}
                        class="btn-secondary px-1.5 py-0.5 text-[10px] disabled:opacity-50"
                        onClick={() => void checkpointAction(persona.id, 'restore', checkpoint.ckptId)}
                      >
                        {t('persona.snapshotRestore')}
                      </button>
                      <button
                        type="button"
                        disabled={snapshotBusy().startsWith(persona.id + ':')}
                        class="btn-secondary px-1.5 py-0.5 text-[10px] disabled:opacity-50"
                        onClick={() => void checkpointAction(persona.id, 'clone', checkpoint.ckptId)}
                      >
                        {t('persona.snapshotClone')}
                      </button>
                      <button
                        type="button"
                        disabled={snapshotBusy().startsWith(persona.id + ':')}
                        class="btn-secondary px-1.5 py-0.5 text-[10px] disabled:opacity-50"
                        onClick={() => void checkpointAction(persona.id, 'delete', checkpoint.ckptId)}
                      >
                        {t('persona.snapshotDelete')}
                      </button>
                    </div>
                  )}</For>
                  <Show when={!(snapshots()[persona.id] ?? []).length}>
                    <p class="px-1 text-[10.5px] text-[var(--text-faint)]">{t('persona.noSnapshots')}</p>
                  </Show>
                </div>
              </Show>
            </div>
          );
        }}</For>

        <Show when={!personas().length}>
          <p class="px-1 py-1 text-[11px] text-[var(--text-faint)]">
            {activeEndpoint()?.token ? t('persona.noPersonas') : t('persona.connectFirst')}
          </p>
        </Show>
      </div>

      {/* Audit Modal */}
      <Show when={audit()}>
        <div
          class="fixed inset-0 z-50 grid place-items-center p-4 backdrop-blur-sm"
          style={{ background: 'var(--bg-modal-backdrop)' }}
          onClick={() => setAudit(null)}
        >
          <div
            class="panel max-h-[82vh] w-full max-w-lg overflow-hidden"
            style={{ 'box-shadow': 'var(--shadow-modal)' }}
            onClick={e => e.stopPropagation()}
          >
            <div class="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
              <div class="flex items-center gap-2">
                <ShieldIcon class={`h-4 w-4 ${audit()?.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'}`} />
                <h3 class="text-sm font-semibold text-[var(--text-primary)]">{t('persona.auditTitle')}</h3>
              </div>
              <button
                type="button"
                class="flex h-6 w-6 items-center justify-center rounded-md text-base leading-none text-[var(--text-muted)] transition hover:bg-[var(--btn-sec-hover)] hover:text-[var(--text-primary)]"
                onClick={() => setAudit(null)}
              >
                ×
              </button>
            </div>
            <div class="max-h-[calc(82vh-52px)] space-y-3 overflow-y-auto p-4">
              <div class="flex flex-wrap items-center gap-2">
                <span class={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  audit()?.ok
                    ? 'border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-text)]'
                }`}>
                  <Show when={audit()?.ok}><CheckIcon class="h-3 w-3" /></Show>
                  {audit()?.ok ? t('persona.pass') : t('persona.failed')}
                </span>
                <Show when={audit()?.networkIsolation}>
                  <span class="chip rounded-full px-2.5 py-0.5 font-mono text-[11px]">
                    {audit()?.networkIsolation}
                  </span>
                </Show>
              </div>
              <div class="divide-y divide-[var(--border-faint)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
                <For each={audit()?.checks ?? []}>{(check) => (
                  <div class="flex items-start gap-2.5 px-3 py-2 text-[11.5px]">
                    <span class={`mt-0.5 font-mono text-xs ${check.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'}`}>
                      {check.ok ? '✓' : '✗'}
                    </span>
                    <span class="shrink-0 font-mono text-[var(--text-secondary)]">{check.name}</span>
                    <span class="min-w-0 flex-1 break-all text-right font-mono text-[11px] text-[var(--text-faint)]">{check.detail}</span>
                  </div>
                )}</For>
              </div>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}
