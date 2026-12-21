import { lstat, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  BrowserConfig, BrowserActInput, BrowserEnvironmentConfig, BrowserEnvironmentReport, BrowserInfo, ProfileInfo,
  StealthConfigInput, StealthReport, ChallengeInfo, ChallengeResult, DistilledState, DistillOptions,
  PersonaPublic, PersonaCreateInput, PersonaValidationResult, PersonaAuditReport,
  PageReadOptions, PageReadResult, PageExtractTableOptions, PageExtractTableResult, PageCaptureOptions, PageCaptureResult,
  PersonaCheckpointInfo
} from './index.js';
import type { BundleRelease } from './signed-bundle.js';
import type { Handoff, HandoffRequest } from './service/handoff.js';
import type { ReplayRequest, ReplayResult, SkillSpec } from './skill-replay.js';
import type { ContainerInfo, ContainerSnapshotInfo, ContainerSpec } from './containers.js';
import { bundlePolicy } from './bundle-policy.js';

export interface ServiceAddress { port: number; token: string; pid: number; bundlePolicy?: string; }
export const serviceDirectory = process.env.MYBROWSER_MANAGER_DIR ?? join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'MyBrowser');
export const serviceFile = join(serviceDirectory, 'manager.json');

export async function readAddress(directory = serviceDirectory): Promise<ServiceAddress> {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe manager directory');
  const file = join(directory, 'manager.json');
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 ||
      (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
    throw new Error('Unsafe manager connection file');
  }
  const address = JSON.parse(await readFile(file, 'utf8')) as ServiceAddress;
  if (!address || !Number.isInteger(address.port) || address.port < 1 || address.port > 65535 ||
      !Number.isSafeInteger(address.pid) || address.pid <= 0 || typeof address.token !== 'string' || !/^[a-f0-9]{64}$/.test(address.token)) {
    throw new Error('Invalid manager connection file');
  }
  return address;
}

export async function serviceRequest<T = unknown>(path: string, method = 'GET', value?: unknown, directory = serviceDirectory): Promise<T> {
  let address: ServiceAddress;
  try { address = await readAddress(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('Browser manager is not running. Start it with mybrowser-ts serve.');
  }
  if (!path.startsWith('/v1/')) throw new Error('Invalid service path');
  const expected = await bundlePolicy();
  // Legacy managers ignore custom HTTP headers. Reject a missing policy before sending any launch request.
  if (expected && address.bundlePolicy !== expected.digest) throw new Error('Manager bundle policy mismatch');
  // A user-configured global fetch dispatcher or proxy must never see a manager token.
  const timeout = path.endsWith('/challenge/solve') ? 610000
    : method === 'POST' || path === '/v1/bundles' || path === '/v1/binary' ? 135000
    // AX extraction and two PNG renders on the WSL worker can exceed a metadata GET.
    : path.endsWith('/observe') || path.includes('/page/') ? 90000
    : method === 'DELETE' ? 30000 : 5000;
  return new Promise<T>((resolve, reject) => {
    const failed = () => reject(new Error('Browser manager connection failed'));
    const req = request({
      hostname: '127.0.0.1', port: address.port, path, method, agent: false, signal: AbortSignal.timeout(timeout),
      headers: { Authorization: `Bearer ${address.token}`, 'Content-Type': 'application/json',
        ...(expected ? { 'X-MyBrowser-Bundle-Policy': expected.digest } : {}) },
    }, response => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('error', failed);
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 4 * 1024 * 1024) { response.destroy(); failed(); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const code = response.statusCode ?? 0;
          if (code < 200 || code >= 300) reject(new Error(result.error ?? `HTTP ${code}`));
          else resolve(result as T);
        } catch { failed(); }
      });
    });
    req.on('error', failed);
    req.end(value === undefined ? undefined : JSON.stringify(value));
  });
}

export async function serviceRequestBytes(path: string, directory = serviceDirectory): Promise<Buffer> {
  const address = await readAddress(directory);
  if (!path.startsWith('/v1/')) throw new Error('Invalid service path');
  const expected = await bundlePolicy();
  if (expected && address.bundlePolicy !== expected.digest) throw new Error('Manager bundle policy mismatch');
  return await new Promise<Buffer>((resolve, reject) => {
    const failed = () => reject(new Error('Browser manager connection failed'));
    const req = request({
      hostname: '127.0.0.1', port: address.port, path, method: 'GET', agent: false, signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${address.token}`,
        ...(expected ? { 'X-MyBrowser-Bundle-Policy': expected.digest } : {}) }
    }, response => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('error', failed);
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 16 * 1024 * 1024) { response.destroy(); failed(); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const code = response.statusCode ?? 0;
        if (code < 200 || code >= 300) { failed(); return; }
        resolve(Buffer.concat(chunks));
      });
    });
    req.on('error', failed);
    req.end();
  });
}

export interface BinaryInfo {
  bundleVersion?: string;
  defaultExecutablePath: string;
  source: BrowserInfo['source'];
  integrity: BrowserInfo['integrity'];
  expectedVersion?: string;
  upstreamRevision?: string;
  patchVersion?: string;
  buildRecord?: string;
}

export interface BundleInfo {
  version: string;
  executablePath?: string;
  integrity?: 'verified';
  provenance?: BundleRelease['provenance'];
  error?: string;
}

/** Every call reads the current manager record, so token rotation works across restarts. */
export class ManagerClient {
  constructor(private readonly directory = serviceDirectory) {}

  private request<T>(path: string, method = 'GET', value?: unknown): Promise<T> {
    return serviceRequest<T>(path, method, value, this.directory);
  }

  health() { return this.request<{ status: 'ok'; pid: number; automatic: boolean }>('/v1/health'); }
  async flightEvents() { return (await this.request<{ events: Record<string, unknown>[] }>('/v1/flight/events')).events; }
  async flightKeyframe(name: string) {
    if (!/^[A-Za-z0-9_.-]+\.png$/.test(name)) throw new Error('Invalid screenshot name');
    return `data:image/png;base64,${(await serviceRequestBytes(`/v1/flight/screenshots/${encodeURIComponent(name)}`, this.directory)).toString('base64')}`;
  }
  binary() { return this.request<BinaryInfo>('/v1/binary'); }
  async bundles() { return (await this.request<{ bundles: BundleInfo[] }>('/v1/bundles')).bundles; }
  async activate(version: string) { return (await this.request<{ active: string }>('/v1/bundles/activate', 'POST', { version })).active; }
  async profiles() { return (await this.request<{ profiles: ProfileInfo[] }>('/v1/profiles')).profiles; }
  async createProfile(name: string, environment: BrowserEnvironmentConfig = {}, stealth?: StealthConfigInput) {
    return (await this.request<{ profile: ProfileInfo }>('/v1/profiles', 'POST', {
      name, environment, ...(stealth !== undefined ? { stealth } : {})
    })).profile;
  }
  async launchProfile(id: string, headless = true) {
    return (await this.request<{ instance: BrowserInfo }>(
      `/v1/profiles/${encodeURIComponent(id)}/launch`, 'POST', { headless }
    )).instance;
  }
  async list() { return (await this.request<{ instances: BrowserInfo[] }>('/v1/instances')).instances; }
  async launch(config: BrowserConfig = {}) {
    return (await this.request<{ instance: BrowserInfo }>('/v1/instances', 'POST', { config })).instance;
  }
  async stop(id: string) {
    return (await this.request<{ stopped: boolean }>(`/v1/instances/${encodeURIComponent(id)}`, 'DELETE')).stopped;
  }
  navigate(id: string, url: string) {
    return this.request<{ title: string; status: number | null; url: string }>(`/v1/instances/${encodeURIComponent(id)}/navigate`, 'POST', { url });
  }
  environment(id: string) {
    return this.request<BrowserEnvironmentReport>(`/v1/instances/${encodeURIComponent(id)}/environment`);
  }
  stealth(id: string) {
    return this.request<StealthReport>(`/v1/instances/${encodeURIComponent(id)}/stealth`);
  }
  async challenge(id: string) {
    return (await this.request<{ challenge: ChallengeInfo | null }>(`/v1/instances/${encodeURIComponent(id)}/challenge`)).challenge;
  }
  solveChallenge(id: string) {
    return this.request<ChallengeResult>(`/v1/instances/${encodeURIComponent(id)}/challenge/solve`, 'POST', {});
  }
  observe(id: string, _options: DistillOptions = {}) {
    return this.request<DistilledState>(`/v1/instances/${encodeURIComponent(id)}/observe`);
  }
  pageRead(id: string, options: PageReadOptions = {}) {
    return this.request<PageReadResult>(`/v1/instances/${encodeURIComponent(id)}/page/read`, 'POST', options);
  }
  pageExtractTable(id: string, options: PageExtractTableOptions = {}) {
    return this.request<PageExtractTableResult>(`/v1/instances/${encodeURIComponent(id)}/page/extract-table`, 'POST', options);
  }
  pageCapture(id: string, options: PageCaptureOptions = {}) {
    return this.request<PageCaptureResult>(`/v1/instances/${encodeURIComponent(id)}/page/capture`, 'POST', options);
  }
  cdpEndpoint(id: string) {
    return this.request<{ wsEndpoint: string; expiresInMs: number }>(`/v1/instances/${encodeURIComponent(id)}/cdp-endpoint`, 'POST', {});
  }
  act(id: string, input: BrowserActInput) {
    return this.request<{ ok: true; action: string }>(`/v1/instances/${encodeURIComponent(id)}/act`, 'POST', input);
  }

  exportSkill(externalTaskId: string, name?: string): Promise<SkillSpec> {
    return this.request<SkillSpec>('/v1/flight/export-skill', 'POST', {
      externalTaskId, ...(name !== undefined ? { name } : {})
    });
  }
  replaySkill(id: string, request: ReplayRequest): Promise<ReplayResult> {
    return this.request<ReplayResult>(`/v1/instances/${encodeURIComponent(id)}/replay`, 'POST', request);
  }

  requestHandoff(id: string, input: HandoffRequest): Promise<Handoff> {
    return this.request<Handoff>(`/v1/instances/${encodeURIComponent(id)}/handoff`, 'POST', input);
  }
  async getHandoff(id: string): Promise<Handoff | null> {
    return (await this.request<{ handoff: Handoff | null }>(`/v1/instances/${encodeURIComponent(id)}/handoff`)).handoff;
  }
  resolveHandoff(id: string, handoffId: string, decision: 'resume' | 'abort', note?: string): Promise<Handoff> {
    return this.request<Handoff>(
      `/v1/instances/${encodeURIComponent(id)}/handoff/${encodeURIComponent(handoffId)}/resolve`, 'POST',
      { decision, ...(note !== undefined ? { note } : {}) }
    );
  }
  async listHandoffs(): Promise<Handoff[]> {
    return (await this.request<{ handoffs: Handoff[] }>('/v1/handoffs')).handoffs;
  }
  async awaitHuman(id: string, options: HandoffRequest & { timeoutMs?: number }): Promise<{ handoff: Handoff; page?: { url: string; title: string } }> {
    const requested = await this.requestHandoff(id, options);
    const handoff = await this.waitForHandoff(id, requested.handoffId, (options.timeoutMs ?? 300_000) + 2_000);
    if (handoff.status === 'resumed') {
      try {
        const state = await this.observe(id);
        return { handoff, page: { url: state.url, title: state.title } };
      } catch { /* page observation is best-effort */ }
    }
    return { handoff };
  }
  private async waitForHandoff(id: string, handoffId: string, timeoutMs: number): Promise<Handoff> {
    return await new Promise<Handoff>((resolve, reject) => {
      let settled = false;
      let req: ReturnType<typeof request> | undefined;
      const finish = (handoff: Handoff) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        req?.destroy();
        resolve(handoff);
      };
      const check = async () => {
        try {
          const current = await this.getHandoff(id);
          if (current && current.handoffId === handoffId && current.status !== 'pending') finish(current);
        } catch { /* polling is the fallback path */ }
      };
      const timer = setTimeout(() => {
        if (!settled) { settled = true; clearInterval(poller); req?.destroy(); reject(new Error('Timed out waiting for human handoff')); }
      }, timeoutMs);
      const poller = setInterval(() => void check(), 500);
      void this.request<{ ticket: string }>('/v1/ws-ticket', 'POST', {}).then(async ticket => {
        if (settled) return;
        const address = await readAddress(this.directory);
        req = request({
          hostname: '127.0.0.1', port: address.port,
          path: `/v1/events?ticket=${encodeURIComponent(ticket.ticket)}`, method: 'GET', agent: false
        }, response => {
          let buffer = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            buffer += chunk;
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop() ?? '';
            for (const block of blocks) {
              const line = block.split(/\r?\n/).find(value => value.startsWith('data: '));
              if (!line) continue;
              try {
                const payload = JSON.parse(line.slice(6)) as { action?: string; result?: { handoffId?: string } };
                if (payload.action === 'human_handoff_resolved' && payload.result?.handoffId === handoffId) void check();
              } catch { /* ignore heartbeats and non-JSON events */ }
            }
          });
        });
        req.on('error', () => undefined);
        req.end();
      }).catch(() => undefined);
      void check();
    });
  }

  async personas(): Promise<PersonaPublic[]> {
    return (await this.request<{ personas: PersonaPublic[] }>('/v1/personas')).personas;
  }
  async createPersona(input: PersonaCreateInput): Promise<PersonaPublic> {
    return (await this.request<{ persona: PersonaPublic }>('/v1/personas', 'POST', input)).persona;
  }
  async validatePersona(id: string): Promise<PersonaValidationResult> {
    return (await this.request<{ report: PersonaValidationResult }>(
      `/v1/personas/${encodeURIComponent(id)}/validate`, 'POST', {}
    )).report;
  }
  async launchPersona(id: string, headless = true, geoip = false): Promise<{ instance: BrowserInfo; persona: PersonaPublic; report: PersonaValidationResult }> {
    return await this.request<{ instance: BrowserInfo; persona: PersonaPublic; report: PersonaValidationResult }>(
      `/v1/personas/${encodeURIComponent(id)}/launch`, 'POST', { headless, ...(geoip ? { geoip: true } : {}) }
    );
  }
  async auditPersona(id: string): Promise<PersonaAuditReport> {
    return (await this.request<{ report: PersonaAuditReport }>(
      `/v1/personas/${encodeURIComponent(id)}/audit`, 'POST', {}
    )).report;
  }
  async deletePersona(id: string): Promise<void> {
    await this.request(`/v1/personas/${encodeURIComponent(id)}`, 'DELETE');
  }
  async createCheckpoint(id: string, label?: string): Promise<PersonaCheckpointInfo> {
    return (await this.request<{ checkpoint: PersonaCheckpointInfo }>(
      `/v1/personas/${encodeURIComponent(id)}/checkpoints`, 'POST', label === undefined ? {} : { label }
    )).checkpoint;
  }
  async listCheckpoints(id: string): Promise<PersonaCheckpointInfo[]> {
    return (await this.request<{ checkpoints: PersonaCheckpointInfo[] }>(
      `/v1/personas/${encodeURIComponent(id)}/checkpoints`
    )).checkpoints;
  }
  async restoreCheckpoint(id: string, ckptId: string): Promise<PersonaCheckpointInfo> {
    return (await this.request<{ checkpoint: PersonaCheckpointInfo }>(
      `/v1/personas/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(ckptId)}/restore`, 'POST', {}
    )).checkpoint;
  }
  async cloneCheckpoint(id: string, ckptId: string, options: { label?: string; preserveFingerprint?: boolean } = {}): Promise<PersonaPublic> {
    return (await this.request<{ persona: PersonaPublic }>(
      `/v1/personas/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(ckptId)}/clone`, 'POST', options
    )).persona;
  }
  async deleteCheckpoint(id: string, ckptId: string): Promise<void> {
    await this.request(`/v1/personas/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(ckptId)}`, 'DELETE');
  }

  async containers(): Promise<ContainerInfo[]> {
    return (await this.request<{ containers: ContainerInfo[] }>('/v1/containers')).containers;
  }
  async launchContainer(spec: ContainerSpec): Promise<ContainerInfo> {
    return (await this.request<{ container: ContainerInfo }>('/v1/containers', 'POST', spec)).container;
  }
  async launchNode(spec: ContainerSpec): Promise<ContainerInfo> {
    return (await this.request<{ instance: ContainerInfo }>('/v1/instances', 'POST', spec)).instance;
  }
  async stopContainer(id: string): Promise<boolean> {
    return (await this.request<{ stopped: boolean }>(`/v1/containers/${encodeURIComponent(id)}`, 'DELETE')).stopped;
  }
  containerStats(id: string) {
    return this.request<Record<string, unknown>>(`/v1/containers/${encodeURIComponent(id)}/stats`);
  }
  containerSnapshots(id: string): Promise<ContainerSnapshotInfo[]> {
    return this.request<{ snapshots: ContainerSnapshotInfo[] }>(`/v1/containers/${encodeURIComponent(id)}/snapshots`)
      .then(result => result.snapshots);
  }
  async createContainerSnapshot(id: string, backend?: 'data-directory' | 'overlay2'): Promise<ContainerSnapshotInfo> {
    const body = backend ? { backend } : {};
    return (await this.request<{ snapshot: ContainerSnapshotInfo }>(`/v1/containers/${encodeURIComponent(id)}/snapshots`, 'POST', body)).snapshot;
  }
  async restoreContainerSnapshot(id: string, snapshotId: string): Promise<void> {
    await this.request(`/v1/containers/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}/restore`, 'POST', {});
  }
  async shapeContainerNetwork(id: string, options: { delayMs?: number; jitterMs?: number; lossPct?: number; interfaceName?: string }): Promise<void> {
    await this.request(`/v1/containers/${encodeURIComponent(id)}/network/shaping`, 'PUT', options);
  }
  containerExec(id: string, command: string[]) {
    return this.request<{ exitCode: number; output: string }>(`/v1/containers/${encodeURIComponent(id)}/exec`, 'POST', { command });
  }
  stopAutomaticIfIdle() { return this.request<{ stopped: boolean }>('/v1/idle-exit', 'POST', {}); }
}
