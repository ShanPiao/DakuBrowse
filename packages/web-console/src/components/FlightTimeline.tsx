import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import { t } from '../i18n';
import { adapterReady, getControlPlane, type FlightEvent } from '../services';
import { activeEndpoint } from '../stores/endpoints';
import { ActivityIcon, SearchIcon } from './Icons';

function compactTime(iso?: string): string {
  if (!iso) return '';
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return match ? match[1] : iso;
}

function statusAccent(status?: number): { dot: string; badge: string } {
  if (!status) return { dot: 'bg-[var(--accent)]', badge: 'text-[var(--text-faint)]' };
  if (status >= 500) return { dot: 'bg-[var(--danger)]', badge: 'text-[var(--danger-text)]' };
  if (status >= 400) return { dot: 'bg-[var(--warn)]', badge: 'text-[var(--warn-text)]' };
  return { dot: 'bg-[var(--ok)]', badge: 'text-[var(--ok-text)]' };
}

export default function FlightTimeline() {
  const [events, setEvents] = createSignal<FlightEvent[]>([]);
  const [filter, setFilter] = createSignal('');
  const [status, setStatus] = createSignal('closed');
  let stop: (() => void) | undefined;
  let timer: number | undefined;

  createEffect(() => {
    if (!adapterReady()) return;
    const endpoint = activeEndpoint();
    const task = filter().trim();
    window.clearTimeout(timer);
    stop?.();
    setEvents([]);
    if (!endpoint?.token) { setStatus('closed'); return; }
    timer = window.setTimeout(() => {
      if (!endpoint.token) return;
      stop = getControlPlane().subscribeEvents(endpoint, { externalTaskId: task || undefined }, event => {
        if (event.type === 'ready' || event.type === 'tabs_updated') return;
        setEvents(list => [event, ...list].slice(0, 160));
      }, value => setStatus(value));
    }, 350);
  });
  onCleanup(() => { window.clearTimeout(timer); stop?.(); });

  const sseDot = () => {
    if (status() === 'open') return 'bg-[var(--ok)]';
    if (status() === 'connecting' || status() === 'retrying') return 'bg-[var(--warn)]';
    return 'bg-[var(--text-ghost)]';
  };

  return (
    <section class="panel flex min-h-[180px] flex-1 flex-col gap-2 p-3">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <ActivityIcon class="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <h2 class="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">{t('flight.title')}</h2>
        </div>
        <div class="flex items-center gap-1.5">
          <Show when={events().length > 0}>
            <button
              type="button"
              class="text-[10.5px] text-[var(--text-faint)] transition hover:text-[var(--text-primary)]"
              onClick={() => setEvents([])}
            >
              {t('flight.clear')}
            </button>
          </Show>
          <span class="chip inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10px]">
            <span class={`h-1.5 w-1.5 rounded-full ${sseDot()}`} />
            {status()}
          </span>
        </div>
      </div>

      <div class="relative">
        <SearchIcon class="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2 text-[var(--text-faint)]" />
        <input
          class="field w-full py-1 pr-2.5 pl-7 font-mono text-[11.5px]"
          placeholder={t('flight.filterPlaceholder')}
          value={filter()}
          onInput={e => setFilter(e.currentTarget.value)}
        />
      </div>

      <div class="scroll-pane min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
        <For each={events()}>{(event) => {
          const accent = statusAccent(event.status);
          return (
            <div class="rounded-lg border border-[var(--border-faint)] bg-[var(--bg-subtle)] px-2.5 py-1.5 transition hover:border-[var(--border-strong)]">
              <div class="flex items-center justify-between gap-2">
                <div class="flex min-w-0 items-center gap-1.5">
                  <span class={`h-1.5 w-1.5 shrink-0 rounded-full ${accent.dot}`} />
                  <span class="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                    {event.action ?? event.type ?? t('flight.event')}
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums">
                  <Show when={event.status}>
                    <span class={accent.badge}>{event.status}</span>
                  </Show>
                  <span class="text-[var(--text-ghost)]">{compactTime(event.at)}</span>
                </div>
              </div>
              <Show when={event.instanceId || event.personaId || event.route}>
                <p class="mt-0.5 truncate pl-3 font-mono text-[10px] text-[var(--text-faint)]">
                  {event.instanceId ?? event.personaId ?? event.route}
                </p>
              </Show>
              <Show when={event.externalTaskId || event.externalNodeId}>
                <div class="mt-1 flex flex-wrap gap-1 pl-3">
                  <Show when={event.externalTaskId}>
                    <span class="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--accent-text)]">
                      {event.externalTaskId}
                    </span>
                  </Show>
                  <Show when={event.externalNodeId}>
                    <span class="chip rounded px-1.5 py-0.5 font-mono text-[9.5px]">
                      {event.externalNodeId}
                    </span>
                  </Show>
                </div>
              </Show>
            </div>
          );
        }}</For>
        <Show when={!events().length}>
          <p class="px-1 py-2 text-[11px] leading-relaxed text-[var(--text-faint)]">
            {activeEndpoint()?.token ? t('flight.waiting') : t('flight.offline')}
          </p>
        </Show>
      </div>
    </section>
  );
}
