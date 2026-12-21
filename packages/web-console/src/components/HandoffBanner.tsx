import { For, Show } from 'solid-js';
import { t } from '../i18n';
import type { Handoff } from '../services';

interface HandoffBannerProps {
  handoffs: Handoff[];
  now: number;
  error?: string;
  busy?: string;
  onOpen: (handoff: Handoff) => void;
  onResolve: (handoff: Handoff, decision: 'resume' | 'abort') => void;
}

function remaining(expiresAt: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export default function HandoffBanner(props: HandoffBannerProps) {
  const pending = () => props.handoffs.filter(handoff => handoff.status === 'pending');
  return (
    <Show when={pending().length > 0}>
      <div
        role="status"
        aria-live="polite"
        class="shrink-0 border-b border-[var(--warn-border)] bg-[var(--warn-soft)] px-4 py-2 text-[var(--warn-text)]"
      >
        <For each={pending()}>{(handoff) => (
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-0.5 text-[11px]">
            <span class="inline-flex items-center gap-1.5 font-semibold uppercase tracking-wide">
              <span class="h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />
              {t('handoff.bannerTitle')}
            </span>
            <span class="min-w-0 flex-1 truncate">
              {handoff.reason}
              <span class="ml-2 font-mono text-[10px] opacity-70">{handoff.instanceId}</span>
            </span>
            <span class="font-mono tabular-nums">{t('handoff.remaining', { time: remaining(handoff.expiresAt, props.now) })}</span>
            <button
              type="button"
              class="btn-secondary px-2 py-0.5 text-[11px]"
              onClick={() => props.onOpen(handoff)}
            >
              {t('handoff.open')}
            </button>
            <button
              type="button"
              disabled={props.busy === handoff.handoffId}
              class="btn-primary px-2 py-0.5 text-[11px] disabled:opacity-50"
              onClick={() => props.onResolve(handoff, 'resume')}
            >
              {t('handoff.resume')}
            </button>
            <button
              type="button"
              disabled={props.busy === handoff.handoffId}
              class="btn-secondary px-2 py-0.5 text-[11px] disabled:opacity-50"
              onClick={() => props.onResolve(handoff, 'abort')}
            >
              {t('handoff.abort')}
            </button>
          </div>
        )}</For>
        <Show when={props.error}>
          <p class="mt-1 font-mono text-[10.5px] text-[var(--danger-text)]">{props.error}</p>
        </Show>
      </div>
    </Show>
  );
}
