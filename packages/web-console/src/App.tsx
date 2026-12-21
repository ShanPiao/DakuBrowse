import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import FlightTimeline from './components/FlightTimeline';
import HandoffBanner from './components/HandoffBanner';
import { ShieldIcon } from './components/Icons';
import LiveStage from './components/LiveStage';
import PersonaList from './components/PersonaList';
import Sidebar from './components/Sidebar';
import { errorMessage, t, type MessageKey } from './i18n';
import { adapterReady, getControlPlane, isDemoMode, type Handoff } from './services';
import { activeEndpoint } from './stores/endpoints';
import { instances, openStage, refreshRuntime } from './stores/runtime';
import { setTheme, theme, THEMES, type ThemeId } from './theme';

const themeLabelKey = (id: ThemeId): MessageKey => `theme.${id}` as MessageKey;

export default function App() {
  let timer: number | undefined;
  createEffect(() => {
    if (!adapterReady()) return;
    const endpoint = activeEndpoint();
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { void refreshRuntime(endpoint?.token ? endpoint : undefined); }, 250);
  });

  const current = () => activeEndpoint();
  const [handoffs, setHandoffs] = createSignal<Handoff[]>([]);
  const [now, setNow] = createSignal(Date.now());
  const [handoffBusy, setHandoffBusy] = createSignal('');
  const [handoffError, setHandoffError] = createSignal('');

  createEffect(() => {
    if (!adapterReady()) return;
    const endpoint = activeEndpoint();
    setHandoffs([]);
    setHandoffError('');
    if (!endpoint?.token) return;
    let disposed = false;
    void getControlPlane().listHandoffs(endpoint)
      .then(list => { if (!disposed) setHandoffs(list.filter(item => item.status === 'pending')); })
      .catch(() => undefined);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = getControlPlane().subscribeEvents(endpoint, {}, event => {
        if (!event.result || typeof event.result.handoffId !== 'string') return;
        const handoffId = event.result.handoffId;
        if (event.action === 'human_handoff_requested') {
          const next: Handoff = {
            handoffId,
            instanceId: String(event.result.instanceId ?? event.instanceId ?? ''),
            status: 'pending',
            reason: String(event.result.reason ?? ''),
            createdAt: String(event.result.createdAt ?? event.at ?? new Date().toISOString()),
            expiresAt: String(event.result.expiresAt ?? new Date().toISOString())
          };
          setHandoffs(current => [...current.filter(item => item.handoffId !== handoffId), next]);
        } else if (event.action === 'human_handoff_resolved') {
          setHandoffs(current => current.filter(item => item.handoffId !== handoffId));
        }
      });
    } catch { /* SSE is optional; the initial list is still available */ }
    onCleanup(() => { disposed = true; unsubscribe?.(); });
  });

  createEffect(() => {
    if (!handoffs().some(handoff => handoff.status === 'pending')) return;
    const ticker = window.setInterval(() => setNow(Date.now()), 1_000);
    onCleanup(() => window.clearInterval(ticker));
  });

  const resolveHandoff = async (handoff: Handoff, decision: 'resume' | 'abort') => {
    const endpoint = current();
    if (!endpoint) return;
    setHandoffBusy(handoff.handoffId);
    setHandoffError('');
    try {
      await getControlPlane().resolveHandoff(endpoint, handoff.instanceId, handoff.handoffId, decision);
      setHandoffs(current => current.filter(item => item.handoffId !== handoff.handoffId));
    } catch (error) {
      setHandoffError(errorMessage(error));
    } finally {
      setHandoffBusy('');
    }
  };

  return (
    <div class="flex h-screen min-h-[600px] overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <Sidebar />
      <main class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-topbar)] px-4">
          <div class="flex min-w-0 items-center gap-2.5">
            <h1 class="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">{t('app.title')}</h1>
            <span class="hidden text-[var(--text-ghost)] sm:inline">/</span>
            <Show when={current()} fallback={<span class="hidden text-xs text-[var(--text-faint)] sm:inline">{t('app.eyebrow')}</span>}>
              {(ep) => (
                <div class="hidden min-w-0 items-center gap-1.5 sm:flex">
                  <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${ep().token ? 'bg-[var(--ok)]' : 'bg-[var(--text-ghost)]'}`} />
                  <span class="truncate text-xs text-[var(--text-secondary)]">{ep().label}</span>
                  <span class="hidden font-mono text-[11px] text-[var(--text-faint)] lg:inline">{ep().baseUrl.replace(/^https?:\/\//, '')}</span>
                </div>
              )}
            </Show>
          </div>

          <div class="flex shrink-0 items-center gap-2">
            {/* Compact 5-theme swatch switcher */}
            <div
              role="group"
              aria-label={t('theme.label')}
              class="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--chip-bg)] px-2 py-1"
            >
              <For each={THEMES}>{(item) => {
                const active = () => theme() === item.id;
                const label = () => t(themeLabelKey(item.id));
                return (
                  <button
                    type="button"
                    title={label()}
                    aria-label={label()}
                    aria-pressed={active()}
                    class={`relative flex h-3.5 w-3.5 items-center justify-center rounded-full transition-transform ${
                      active() ? 'scale-110 ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-topbar)]' : 'opacity-75 hover:scale-105 hover:opacity-100'
                    }`}
                    style={{ background: item.swatchBg, 'box-shadow': 'inset 0 0 0 1px rgba(128,128,128,0.35)' }}
                    onClick={() => setTheme(item.id)}
                  >
                    <span class="h-1.5 w-1.5 rounded-full" style={{ background: item.swatchAccent }} />
                  </button>
                );
              }}</For>
            </div>

            <Show when={isDemoMode()}>
              <span class="rounded-full border border-[var(--warn-border)] bg-[var(--warn-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--warn-text)]">
                {t('app.demoBadge')}
              </span>
            </Show>

            <Show when={instances().length > 0}>
              <span class="rounded-full border border-[var(--ok-border)] bg-[var(--ok-soft)] px-2 py-0.5 font-mono text-[10px] tabular-nums text-[var(--ok-text)]">
                {t('app.instancesCount', { count: instances().length })}
              </span>
            </Show>

            <span
              title={t('app.description')}
              class="chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px]"
            >
              <ShieldIcon class="h-3 w-3 text-[var(--accent)]" />
              <span>{t('app.ticketBadge')}</span>
            </span>
          </div>
        </header>

        <HandoffBanner
          handoffs={handoffs()}
          now={now()}
          error={handoffError()}
          busy={handoffBusy()}
          onOpen={handoff => openStage(handoff.instanceId)}
          onResolve={resolveHandoff}
        />

        <div class="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 min-[880px]:grid-cols-[minmax(288px,348px)_minmax(0,1fr)] min-[880px]:overflow-hidden xl:grid-cols-[376px_minmax(0,1fr)]">
          <div class="flex min-h-0 flex-col gap-3">
            <PersonaList />
            <FlightTimeline />
          </div>
          <LiveStage />
        </div>
      </main>
    </div>
  );
}
