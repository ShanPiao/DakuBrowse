import { createServer as createNetServer, type Socket } from 'node:net';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import ssh2 from 'ssh2';
const { Client } = ssh2;

export interface SshTunnelOptions {
  host: string;
  port?: number;
  username: string;
  privateKeyPath?: string;
  privateKey?: string;
  passphrase?: string;
  /** Optional password auth; intended for local test servers. */
  password?: string;
  remotePort: number;
  remoteHost?: string;
  /** Explicit expected SHA-256 host-key fingerprint. */
  hostHash?: string;
  /** JSON host-fingerprint pin store. Defaults to ~/.mybrowser/ssh-known-hosts.json. */
  knownHostsPath?: string;
  keepaliveInterval?: number;
  readyTimeout?: number;
}

export interface SshTunnel {
  readonly localPort: number;
  readonly status: 'open' | 'closed';
  readonly hostHash?: string;
  close(): Promise<void>;
}

interface KnownHosts { [endpoint: string]: string }

function endpointKey(host: string, port: number): string {
  return `${host}:${port}`;
}

function normalizeHostHash(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

async function loadKnownHosts(path: string): Promise<KnownHosts> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid SSH known-hosts file');
    const result: KnownHosts = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(normalizeHostHash(value))) {
        throw new Error('Invalid SSH known-host fingerprint');
      }
      result[key] = normalizeHostHash(value);
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

async function persistKnownHost(path: string, endpoint: string, hash: string): Promise<void> {
  const known = await loadKnownHosts(path);
  if (known[endpoint] && known[endpoint] !== hash) throw new Error('SSH host key changed');
  if (known[endpoint] === hash) return;
  known[endpoint] = hash;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(known, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

/**
 * Open a local 127.0.0.1 listener that forwards to the remote manager's
 * loopback port through an SSH direct-tcpip channel. Host keys are pinned by
 * SHA-256 on first use and verified on every reconnect.
 */
export async function openTunnel(options: SshTunnelOptions): Promise<SshTunnel> {
  if (!options.host || !options.username || !options.remotePort) throw new Error('SSH tunnel requires host, username and remotePort');
  const sshPort = options.port ?? 22;
  const remoteHost = options.remoteHost ?? '127.0.0.1';
  const knownHostsPath = options.knownHostsPath ?? join(homedir(), '.mybrowser', 'ssh-known-hosts.json');
  const endpoint = endpointKey(options.host, sshPort);
  const expected = options.hostHash
    ? normalizeHostHash(options.hostHash)
    : normalizeHostHash((await loadKnownHosts(knownHostsPath))[endpoint] ?? '');
  if (expected && !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Expected SSH host fingerprint must be SHA-256');
  const privateKey = options.privateKey ?? (options.privateKeyPath ? await readFile(options.privateKeyPath, 'utf8') : undefined);
  if (!privateKey && !options.password) throw new Error('SSH tunnel requires a private key or password');

  const client = new Client();
  let observedHash = '';
  let status: 'open' | 'closed' = 'open';
  const sockets = new Set<Socket>();
  let closed = false;
  let localServer: ReturnType<typeof createNetServer> | undefined;

  const closeSockets = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    status = 'closed';
    process.removeListener('exit', onExit);
    closeSockets();
    try { client.end(); } catch { /* already closed */ }
    if (localServer) await new Promise<void>(resolveClose => localServer!.close(() => resolveClose()));
  };
  const onExit = () => { closeSockets(); try { client.end(); } catch { /* exit cleanup */ } if (localServer) localServer.close(); };
  process.once('exit', onExit);

  try {
    localServer = createNetServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      client.forwardOut('127.0.0.1', 0, remoteHost, options.remotePort, (error, stream) => {
        if (error) { socket.destroy(); return; }
        stream.on('error', () => socket.destroy());
        socket.on('close', () => { if (!stream.destroyed) stream.close(); });
        stream.on('close', () => socket.destroy());
        socket.pipe(stream).pipe(socket);
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      localServer!.once('error', rejectListen);
      localServer!.listen(0, '127.0.0.1', () => { localServer!.off('error', rejectListen); resolveListen(); });
    });
    const localAddress = localServer.address();
    if (!localAddress || typeof localAddress === 'string') throw new Error('SSH tunnel did not bind a local port');

    await new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        rejectReady(error instanceof Error ? error : new Error(String(error)));
      };
      client.once('ready', () => { settled = true; resolveReady(); });
      client.once('error', error => {
        if (!settled) fail(error);
        else { status = 'closed'; closeSockets(); localServer?.close(); }
      });
      client.on('close', () => {
        if (!closed) { status = 'closed'; closeSockets(); localServer?.close(); }
      });
      client.connect({
        host: options.host, port: sshPort, username: options.username,
        ...(privateKey ? { privateKey } : {}), ...(options.passphrase ? { passphrase: options.passphrase } : {}),
        ...(options.password ? { password: options.password } : {}),
        keepaliveInterval: options.keepaliveInterval ?? 15_000,
        readyTimeout: options.readyTimeout ?? 15_000,
        hostHash: 'sha256',
        hostVerifier: (fingerprint: string) => {
          const normalized = normalizeHostHash(fingerprint);
          observedHash = normalized;
          if (expected) return normalized === expected;
          return /^[0-9a-f]{64}$/.test(normalized);
        }
      });
    });
    if (!expected && observedHash) await persistKnownHost(knownHostsPath, endpoint, observedHash);
    return {
      localPort: localAddress.port,
      get status() { return status; },
      hostHash: expected || observedHash || undefined,
      close
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/** Convenience helper used by smoke/tests: probe the forwarded Manager health endpoint. */
export async function probeTunnel(tunnel: SshTunnel, token?: string): Promise<Response> {
  return await fetch(`http://127.0.0.1:${tunnel.localPort}/v1/health`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(5000)
  });
}
