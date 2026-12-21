import type { Endpoint } from '../stores/endpoints';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function urlFor(endpoint: Endpoint, path: string): URL {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  return new URL(path, base + '/');
}

export async function apiFetch<T>(endpoint: Endpoint, path: string, init: RequestInit = {}): Promise<T> {
  if (!endpoint.token) throw new ApiError(401, 'Bearer token is required (kept in memory only)');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${endpoint.token}`);
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(urlFor(endpoint, path), { ...init, headers });
  const text = await response.text();
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    let code: string | undefined;
    let retryAfterSeconds: number | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string; retryAfterSeconds?: number };
      code = parsed.error;
      message = parsed.message ?? parsed.error ?? message;
      if (typeof parsed.retryAfterSeconds === 'number') retryAfterSeconds = parsed.retryAfterSeconds;
    } catch { /* plain text */ }
    if (retryAfterSeconds === undefined) {
      const retryHeader = response.headers.get('Retry-After');
      if (retryHeader && /^\d+$/.test(retryHeader)) retryAfterSeconds = Number(retryHeader);
    }
    throw new ApiError(response.status, message, code, retryAfterSeconds);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface NodeMetrics {
  cpuLoad1m: number;
  memAvailableMb: number;
  memTotalMb: number;
  activeInstances: number;
  maxInstances: number;
  idleTtlMs: number;
}

export function fetchNodeMetrics(endpoint: Endpoint): Promise<NodeMetrics> {
  return apiFetch<NodeMetrics>(endpoint, '/v1/node/metrics');
}

export async function createWsTicket(endpoint: Endpoint): Promise<string> {
  const result = await apiFetch<{ ticket: string }>(endpoint, '/v1/ws-ticket', { method: 'POST' });
  return result.ticket;
}

export function wsUrl(endpoint: Endpoint, path: string, ticket: string): string {
  const url = urlFor(endpoint, path);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket);
  return url.toString();
}

export function sseUrl(endpoint: Endpoint, ticket: string, filter: { externalTaskId?: string; externalNodeId?: string }): string {
  const url = urlFor(endpoint, '/v1/events');
  url.searchParams.set('ticket', ticket);
  if (filter.externalTaskId) url.searchParams.set('externalTaskId', filter.externalTaskId);
  if (filter.externalNodeId) url.searchParams.set('externalNodeId', filter.externalNodeId);
  return url.toString();
}
