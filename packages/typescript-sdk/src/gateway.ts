import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { openTunnel, type SshTunnel } from './ssh-tunnel.js';

export interface GatewayOptions {
  port?: number;
  host?: string;
  distPath?: string;
  knownHostsPath?: string;
  /** Per-session secret required for Tauri-origin requests. */
  secret?: string;
}

export interface GatewayTunnelInfo {
  id: string;
  host: string;
  port: number;
  username: string;
  remotePort: number;
  localPort: number;
  localUrl: string;
  hostHash?: string;
  status: 'open' | 'closed';
}

export interface GatewayHandle {
  readonly port: number;
  readonly url: string;
  readonly tunnels: () => GatewayTunnelInfo[];
  close(): Promise<void>;
}

interface ActiveTunnel {
  id: string;
  host: string;
  port: number;
  username: string;
  remotePort: number;
  tunnel: SshTunnel;
}

const loopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/;
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8'
};

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  response.end(body);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 16 * 1024) throw new Error('Request body is too large');
    chunks.push(bytes);
  }
  if (!chunks.length) return {};
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON body must be an object');
  return value as Record<string, unknown>;
}

function secretMatches(provided: string | string[] | undefined, expected: string | undefined): boolean {
  if (!expected || typeof provided !== 'string') return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function info(active: ActiveTunnel): GatewayTunnelInfo {
  return {
    id: active.id, host: active.host, port: active.port, username: active.username,
    remotePort: active.remotePort, localPort: active.tunnel.localPort,
    localUrl: `http://127.0.0.1:${active.tunnel.localPort}`,
    ...(active.tunnel.hostHash ? { hostHash: active.tunnel.hostHash } : {}),
    status: active.tunnel.status
  };
}

async function listen(server: Server, host: string, port: number): Promise<number> {
  return await new Promise<number>((resolveListen, rejectListen) => {
    const onError = (error: NodeJS.ErrnoException) => rejectListen(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') rejectListen(new Error('Gateway did not bind a TCP port'));
      else resolveListen(address.port);
    });
  });
}

/**
 * Local same-origin gateway: serves web-console/dist and owns the SSH tunnels
 * that turn remote loopback Managers into local loopback endpoints.
 */
export async function startGateway(options: GatewayOptions = {}): Promise<GatewayHandle> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') throw new Error('Gateway must listen on loopback');
  const distPath = resolve(options.distPath ?? join(process.cwd(), 'packages', 'web-console', 'dist'));
  await stat(join(distPath, 'index.html')).catch(() => { throw new Error(`web-console build not found at ${distPath}`); });
  const tunnels = new Map<string, ActiveTunnel>();
  let actualPort = 0;
  let closing = false;
  const gatewaySecret = options.secret ?? process.env.MYBROWSER_GATEWAY_SECRET;
  const tauriOrigins = new Set(['http://tauri.localhost', 'tauri://localhost']);
  const server = createServer(async (request, response) => {
    if (closing) { sendJson(response, 503, { error: 'Gateway unavailable' }); return; }
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    const hostHeader = String(request.headers.host ?? '');
    const exactHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
    if (!loopbackHost.test(hostHeader) || !exactHosts.has(hostHeader)) {
      sendJson(response, 403, { error: 'Gateway requires a loopback Host' }); return;
    }
    const origin = request.headers.origin;
    const loopbackOrigin = origin !== undefined && exactHosts.has(origin.replace(/^http:\/\//, ''));
    const tauriOrigin = origin !== undefined && tauriOrigins.has(origin);
    if (origin !== undefined && !loopbackOrigin && !tauriOrigin) {
      sendJson(response, 403, { error: 'Gateway requires a same-origin loopback request' }); return;
    }
    if (tauriOrigin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-MyBrowser-Gateway-Secret');
    }
    if (request.method === 'OPTIONS') {
      if (!loopbackOrigin && !tauriOrigin) { sendJson(response, 403, { error: 'Forbidden' }); return; }
      response.writeHead(204); response.end(); return;
    }
    if (tauriOrigin && !secretMatches(request.headers['x-mybrowser-gateway-secret'], gatewaySecret)) {
      sendJson(response, 403, { error: 'Gateway secret is required for the Tauri origin' }); return;
    }
    try {
      const path = requestUrl.pathname;
      if (path === '/gateway/tunnels' && request.method === 'GET') {
        sendJson(response, 200, { tunnels: [...tunnels.values()].map(info) }); return;
      }
      if (path === '/gateway/tunnels' && request.method === 'POST') {
        const body = await readJson(request);
        const hostValue = typeof body.host === 'string' ? body.host.trim() : '';
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const privateKeyPath = typeof body.privateKeyPath === 'string' ? body.privateKeyPath.trim() : '';
        const sshPort = body.port === undefined ? 22 : Number(body.port);
        const remotePort = Number(body.remotePort);
        if (!hostValue || !username || !privateKeyPath) throw new Error('host, username and privateKeyPath are required');
        if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535 || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
          throw new Error('SSH and remote ports must be integers in 1..65535');
        }
        const hostHash = typeof body.hostHash === 'string' && body.hostHash.trim() ? body.hostHash.trim() : undefined;
        const tunnel = await openTunnel({
          host: hostValue, port: sshPort, username, privateKeyPath, remotePort,
          ...(hostHash ? { hostHash } : {}), ...(options.knownHostsPath ? { knownHostsPath: options.knownHostsPath } : {})
        });
        const id = randomUUID();
        const active: ActiveTunnel = { id, host: hostValue, port: sshPort, username, remotePort, tunnel };
        tunnels.set(id, active);
        sendJson(response, 201, { id, localUrl: `http://127.0.0.1:${tunnel.localPort}`, ...(tunnel.hostHash ? { hostHash: tunnel.hostHash } : {}) });
        return;
      }
      const tunnelPath = /^\/gateway\/tunnels\/([A-Za-z0-9-]+)$/.exec(path);
      if (tunnelPath && request.method === 'DELETE') {
        const active = tunnels.get(tunnelPath[1]);
        if (!active) { sendJson(response, 404, { error: 'Tunnel not found' }); return; }
        tunnels.delete(tunnelPath[1]);
        await active.tunnel.close();
        sendJson(response, 200, { closed: true }); return;
      }
      if (path.startsWith('/gateway/')) { sendJson(response, 404, { error: 'Not found' }); return; }
      if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { error: 'Method not allowed' }); return; }
      const decoded = decodeURIComponent(path);
      let relative = decoded.replace(/^\/+/, '');
      if (!relative || relative.endsWith('/')) relative += 'index.html';
      const candidate = resolve(distPath, relative);
      if (candidate !== distPath && !candidate.startsWith(distPath + sep)) { sendJson(response, 403, { error: 'Forbidden' }); return; }
      let target = candidate;
      try {
        const item = await stat(target);
        if (item.isDirectory()) target = join(target, 'index.html');
      } catch { /* let readFile produce 404 */ }
      const body = await readFile(target).catch(() => null);
      if (!body) { sendJson(response, 404, { error: 'Not found' }); return; }
      response.writeHead(200, {
        'Content-Type': mimeTypes[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': body.length, 'Cache-Control': target.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      });
      if (request.method !== 'HEAD') response.end(body); else response.end();
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  try {
    try { actualPort = await listen(server, host, options.port ?? 4173); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || options.port === 0) throw error;
      actualPort = await listen(server, host, 0);
    }
  } catch (error) { server.close(); throw error; }
  const close = async () => {
    if (closing) return;
    closing = true;
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    for (const active of tunnels.values()) await active.tunnel.close().catch(() => undefined);
    tunnels.clear();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  };
  const onSignal = () => { void close(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  return {
    port: actualPort, url: `http://127.0.0.1:${actualPort}`,
    tunnels: () => [...tunnels.values()].map(info),
    close
  };
}
