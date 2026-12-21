import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, RequestOptions } from 'node:http';

export interface DockerClientOptions {
  socketPath?: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class DockerError extends Error {
  readonly name = 'DockerError';

  constructor(
    readonly statusCode: number,
    readonly method: string,
    readonly path: string,
    message: string,
    readonly body?: string
  ) {
    super(message);
  }
}

export interface DockerResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface DockerPty {
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): Promise<void>;
  onData(listener: (chunk: Buffer) => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

function parseDockerHost(value: string | undefined): Pick<DockerClientOptions, 'socketPath' | 'host' | 'port'> {
  if (!value) return {};
  if (value.startsWith('unix://')) return { socketPath: value.slice('unix://'.length) };
  if (value.startsWith('npipe://')) {
    const path = value.slice('npipe://'.length).replace(/\//g, '\\');
    return { socketPath: path };
  }
  if (value.startsWith('tcp://') || value.startsWith('http://')) {
    const url = new URL(value.replace(/^tcp:\/\//, 'http://'));
    return { host: url.hostname, port: Number(url.port || 2375) };
  }
  throw new Error('Unsupported DOCKER_HOST: ' + value);
}

function errorMessage(body: Buffer): string {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch { /* Docker may return plain text. */ }
  return body.toString('utf8').slice(0, 1000) || 'Docker request failed';
}

/** Lightweight Docker Engine REST client: no SDK dependency, Unix socket or named pipe by default. */
export class DockerClient {
  readonly socketPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;

  constructor(options: DockerClientOptions = {}) {
    const fromEnvironment = parseDockerHost(process.env.DOCKER_HOST);
    this.socketPath = options.socketPath ?? fromEnvironment.socketPath ??
      (options.host ? undefined : process.platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock');
    this.host = options.host ?? (options.socketPath ? undefined : fromEnvironment.host);
    this.port = options.port ?? (options.socketPath ? undefined : fromEnvironment.port);
    if (!this.socketPath && !this.host) throw new Error('Docker endpoint is required');
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.maxResponseBytes = options.maxResponseBytes ?? 16 * 1024 * 1024;
  }

  async requestBuffer(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<DockerResponse> {
    if (!path.startsWith('/')) throw new Error('Docker path must start with /');
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const options: RequestOptions = {
      method, path, headers, signal: AbortSignal.timeout(timeoutMs)
    };
    if (this.socketPath) options.socketPath = this.socketPath;
    else { options.host = this.host; options.port = this.port; }
    return await new Promise<DockerResponse>((resolve, reject) => {
      const request = httpRequest(options, response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > this.maxResponseBytes) {
            request.destroy(new Error('Docker response exceeds the configured limit'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve({
          statusCode: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks)
        }));
        response.on('error', error => reject(new DockerError(0, method, path, error.message)));
      });
      request.on('error', error => reject(new DockerError(0, method, path, error.message)));
      request.end(payload);
    });
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const response = await this.requestBuffer(method, path, body, timeoutMs);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new DockerError(response.statusCode, method, path, errorMessage(response.body), response.body.toString('utf8'));
    }
    if (response.body.length === 0) return undefined as T;
    try { return JSON.parse(response.body.toString('utf8')) as T; }
    catch { throw new DockerError(response.statusCode, method, path, 'Docker returned invalid JSON', response.body.toString('utf8')); }
  }

  get<T = unknown>(path: string): Promise<T> { return this.request<T>('GET', path); }
  post<T = unknown>(path: string, body?: unknown): Promise<T> { return this.request<T>('POST', path, body); }
  put<T = unknown>(path: string, body?: unknown): Promise<T> { return this.request<T>('PUT', path, body); }
  delete<T = unknown>(path: string): Promise<T> { return this.request<T>('DELETE', path); }

  version(): Promise<Record<string, unknown>> { return this.get('/version'); }
  info(): Promise<Record<string, unknown>> { return this.get('/info'); }

  async listContainers(filters?: Record<string, string[]>): Promise<DockerContainerSummary[]> {
    const query = filters ? '?all=1&filters=' + encodeURIComponent(JSON.stringify(filters)) : '?all=1';
    return this.get<DockerContainerSummary[]>('/containers/json' + query);
  }

  createContainer(name: string, config: unknown): Promise<{ Id: string; Warnings?: string[] }> {
    return this.post('/containers/create?name=' + encodeURIComponent(name), config);
  }

  startContainer(id: string): Promise<void> { return this.post<void>('/containers/' + encodeURIComponent(id) + '/start'); }
  stopContainer(id: string, timeoutSeconds = 10): Promise<void> {
    return this.post<void>('/containers/' + encodeURIComponent(id) + '/stop?t=' + timeoutSeconds);
  }
  removeContainer(id: string, force = false): Promise<void> {
    return this.delete<void>('/containers/' + encodeURIComponent(id) + (force ? '?force=1' : ''));
  }
  inspectContainer(id: string): Promise<DockerContainerInspect> {
    return this.get('/containers/' + encodeURIComponent(id) + '/json');
  }
  containerStats(id: string): Promise<DockerContainerStats> {
    return this.get('/containers/' + encodeURIComponent(id) + '/stats?stream=false');
  }

  async listNetworks(): Promise<DockerNetwork[]> { return this.get<DockerNetwork[]>('/networks'); }
  createNetwork(config: unknown): Promise<{ Id: string; Warning?: string }> {
    return this.post('/networks/create', config);
  }

  async startPty(containerId: string, command: string[] = ['sh']): Promise<DockerPty> {
    const created = await this.post<{ Id: string }>('/containers/' + encodeURIComponent(containerId) + '/exec', {
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Cmd: command
    });
    return await new Promise<DockerPty>((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ Detach: false, Tty: true }));
      const options: RequestOptions = {
        method: 'POST', path: '/exec/' + encodeURIComponent(created.Id) + '/start',
        headers: {
          'Content-Type': 'application/json', 'Content-Length': String(payload.length),
          Connection: 'Upgrade', Upgrade: 'tcp'
        }
      };
      if (this.socketPath) options.socketPath = this.socketPath;
      else { options.host = this.host; options.port = this.port; }
      const request = httpRequest(options);
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      request.on('error', fail);
      request.on('response', response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => fail(new DockerError(response.statusCode ?? 0, 'POST',
          '/exec/' + created.Id + '/start', errorMessage(Buffer.concat(chunks)))));
      });
      request.on('upgrade', (response, socket, head) => {
        if (settled) { socket.destroy(); return; }
        settled = true;
        let closed = false;
        let pendingHead = head?.length ? Buffer.from(head) : Buffer.alloc(0);
        const dataListeners: Array<(chunk: Buffer) => void> = [];
        const closeListeners: Array<() => void> = [];
        const cleanup = () => {
          if (closed) return;
          closed = true;
          for (const listener of closeListeners) listener();
        };
        socket.on('data', chunk => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          for (const listener of dataListeners) listener(bytes);
        });
        socket.on('close', cleanup);
        socket.on('error', cleanup);
        resolve({
          write: data => { if (!closed) socket.write(data); },
          resize: async (cols, rows) => {
            if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 1000 || rows < 1 || rows > 1000) {
              throw new Error('Invalid PTY size');
            }
            await this.post('/exec/' + encodeURIComponent(created.Id) + '/resize?w=' + cols + '&h=' + rows);
          },
          onData: listener => {
            dataListeners.push(listener);
            if (pendingHead.length) { listener(pendingHead); pendingHead = Buffer.alloc(0); }
          },
          onClose: listener => { closeListeners.push(listener); if (closed) listener(); },
          close: async () => { try { socket.end(); } catch { /* already closed */ } cleanup(); }
        });
      });
      request.end(payload);
    });
  }

  async exec(containerId: string, command: string[], timeoutMs = 30000): Promise<{ exitCode: number; output: string }> {
    const created = await this.post<{ Id: string }>('/containers/' + encodeURIComponent(containerId) + '/exec', {
      AttachStdout: true, AttachStderr: true, Tty: true, Cmd: command
    });
    const started = await this.requestBuffer('POST', '/exec/' + encodeURIComponent(created.Id) + '/start',
      { Detach: false, Tty: true }, timeoutMs);
    if (started.statusCode < 200 || started.statusCode >= 300) {
      throw new DockerError(started.statusCode, 'POST', '/exec/' + created.Id + '/start', errorMessage(started.body));
    }
    const inspected = await this.get<{ ExitCode: number | null }>('/exec/' + encodeURIComponent(created.Id) + '/json');
    return { exitCode: inspected.ExitCode ?? -1, output: started.body.toString('utf8') };
  }
}

export interface DockerContainerSummary {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
}

export interface DockerNetwork {
  Name: string;
  Id?: string;
  Labels?: Record<string, string>;
  IPAM?: { Config?: Array<{ Subnet?: string; Gateway?: string }> };
}

export interface DockerContainerInspect {
  Id: string;
  Name?: string;
  Config?: { Labels?: Record<string, string>; Hostname?: string };
  State?: { Status?: string; Running?: boolean; Pid?: number };
  HostConfig?: { NanoCpus?: number; Memory?: number; MemorySwap?: number; PidsLimit?: number | null };
  GraphDriver?: { Name?: string; Data?: Record<string, string> };
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
}

export interface DockerContainerStats {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: { usage?: number; limit?: number };
  pids_stats?: { current?: number };
}
