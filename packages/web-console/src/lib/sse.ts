import { createWsTicket, sseUrl } from './api';
import type { Endpoint } from '../stores/endpoints';

export interface SseFilter { externalTaskId?: string; externalNodeId?: string }

/**
 * One-use ticket means EventSource's built-in reconnect cannot reuse the URL.
 * Reopen with a fresh ticket and bounded exponential backoff.
 */
export function subscribeEvents(
  endpoint: Endpoint,
  filter: SseFilter,
  onEvent: (event: Record<string, unknown>) => void,
  onStatus?: (status: 'connecting' | 'open' | 'retrying' | 'closed') => void
): () => void {
  let stopped = false;
  let source: EventSource | undefined;
  let timer: number | undefined;
  let attempt = 0;
  const schedule = () => {
    if (stopped) return;
    onStatus?.('retrying');
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
    timer = window.setTimeout(() => { void connect(); }, delay);
  };
  const connect = async () => {
    if (stopped) return;
    onStatus?.('connecting');
    try {
      const ticket = await createWsTicket(endpoint);
      if (stopped) return;
      const next = new EventSource(sseUrl(endpoint, ticket, filter), { withCredentials: false });
      source = next;
      next.onopen = () => { attempt = 0; onStatus?.('open'); };
      next.onerror = () => { next.close(); if (source === next) source = undefined; schedule(); };
      for (const type of ['message', 'ready', 'state', 'flight', 'tabs_updated']) {
        next.addEventListener(type, event => {
          try { onEvent(JSON.parse((event as MessageEvent).data) as Record<string, unknown>); }
          catch { /* ignore malformed event */ }
        });
      }
    } catch {
      schedule();
    }
  };
  void connect();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    source?.close();
    source = undefined;
    onStatus?.('closed');
  };
}
