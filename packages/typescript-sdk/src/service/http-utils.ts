import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FlightEvent } from '../flight-recorder.js';
import type { WsTicketStore } from '../ws-ticket.js';

export const streamPathPattern = /^\/v1\/(?:events|instances\/[^/]+\/(?:screencast|cdp)|containers\/[^/]+\/pty)$/;
// An SSH local forward keeps the original HTTP Host (the local forwarded port).
// Accept loopback hosts only; never an external hostname, even with a valid token.
export const loopbackHostPattern = /^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/;

export function isStreamPath(path: string): boolean {
  return streamPathPattern.test(path);
}

export function optionalExternalId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(trimmed) ? trimmed : undefined;
}

export function applyExternalInput(event: FlightEvent | undefined, input: Record<string, unknown>): void {
  if (!event) return;
  const task = optionalExternalId(input.externalTaskId);
  const node = optionalExternalId(input.externalNodeId);
  if (task) event.externalTaskId = task;
  if (node) event.externalNodeId = node;
}

/** Shared Origin + one-time ticket gate for SSE and WebSocket upgrades. */
export function consumeStreamAuth(
  request: IncomingMessage, port: number, allowedOrigins: Set<string>, tickets: WsTicketStore
): number | null {
  void port;
  if (!loopbackHostPattern.test(String(request.headers.host ?? ''))) return 403;
  const origin = request.headers.origin;
  if (origin !== undefined && !allowedOrigins.has(origin)) return 403;
  const ticket = new URL(request.url ?? '/', 'http://localhost').searchParams.get('ticket');
  return ticket && tickets.consume(ticket) ? null : 401;
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(value));
}

export function sendPng(response: ServerResponse, status: number, value: Buffer): void {
  response.writeHead(status, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(value);
}

/**
 * Control-plane JSON bodies default to 64 KiB. A route that accepts larger
 * structured input passes an explicit limit instead of globally raising it.
 */
export async function readJsonBody(request: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Error('JSON required');
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) { request.resume(); throw new Error('Request too large'); }
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected object');
  return input as Record<string, unknown>;
}
