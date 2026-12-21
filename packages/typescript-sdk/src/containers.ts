import { join } from 'node:path';

export interface ContainerSpec {
  kind: 'linux' | 'android';
  image: string;
  command?: string[];
  env?: Record<string, string>;
  resources?: { cpus?: number; memoryMb?: number; pidsLimit?: number; diskMb?: number };
  ip?: string;
  ports?: Array<{ containerPort: number; hostPort?: number; protocol?: 'tcp' | 'udp'; hostIp?: string }>;
  sharedApps?: Array<{ id: string; version: string; containerPath?: string }>;
  deviceProfile?: unknown;
  privileged?: boolean;
  capAdd?: string[];
}

export interface ContainerInfo {
  id: string;
  instanceId: string;
  name: string;
  image: string;
  kind: 'linux' | 'android';
  state: string;
  status: string;
  ip?: string;
  labels: Record<string, string>;
}

export interface ContainerSnapshotInfo {
  id: string;
  instanceId: string;
  createdAt: string;
  files: number;
  bytes: number;
  path: string;
}

export interface ContainerRegistryOptions {
  dataRoot?: string;
  sharedAppsRoot?: string;
  snapshotRoot?: string;
}

interface OrchestratorLike {
  initialize(): Promise<void>;
  launch(spec: unknown): Promise<ContainerInfo>;
  list(): Promise<ContainerInfo[]>;
  delete(id: string): Promise<void>;
  stats(id: string): Promise<unknown>;
  exec(id: string, command: string[]): Promise<unknown>;
  snapshot(id: string): Promise<ContainerSnapshotInfo>;
  snapshotOverlay(id: string): Promise<ContainerSnapshotInfo>;
  restore(id: string, snapshotId: string): Promise<void>;
  shapeNetwork(id: string, options: unknown): Promise<void>;
  androidPreflight(): Promise<{ supported: boolean; reason?: string; kernel?: string; signal?: string }>;
  driver: { inspect(id: string): Promise<{ Config?: { Labels?: Record<string, string> } }> };
  snapshots: { list(instanceId: string): Promise<ContainerSnapshotInfo[]>; delete(instanceId: string, snapshotId: string): Promise<void> };
}

/** Lazily loads the optional orchestrator so Chromium-only services still start without Docker. */
export class ContainerRegistry {
  private readonly owned = new Set<string>();
  private clientPromise?: Promise<OrchestratorLike>;

  constructor(private readonly options: ContainerRegistryOptions = {}) {}

  private async client(): Promise<OrchestratorLike> {
    if (!this.clientPromise) {
      // Keep this dynamic and indirect: the WSL/module-only Chromium service can start
      // without the optional container package, while Windows/Docker managers can load it.
      const packageName = '@mybrowser/orchestrator';
      this.clientPromise = import(packageName).then(async (module: { Orchestrator?: unknown }) => {
        if (typeof module.Orchestrator !== 'function') throw new Error('Orchestrator package is unavailable');
        const Orchestrator = module.Orchestrator as new (options: Record<string, unknown>) => OrchestratorLike;
        const instance = new Orchestrator({ ...this.options, ownerPid: process.pid });
        await instance.initialize();
        return instance;
      }).catch(error => {
        this.clientPromise = undefined;
        throw error;
      });
    }
    return await this.clientPromise;
  }

  async initialize(): Promise<void> { await this.client(); }

  async launch(spec: ContainerSpec): Promise<ContainerInfo> {
    const client = await this.client();
    if (spec.kind === 'android') {
      const preflight = await client.androidPreflight();
      if (!preflight.supported) {
        const error = new Error(preflight.reason ?? 'Android binder support is unavailable');
        error.name = 'AndroidBinderError';
        throw error;
      }
    }
    const result = await client.launch(spec);
    this.owned.add(result.id);
    return result;
  }

  async list(): Promise<ContainerInfo[]> { return await (await this.client()).list(); }
  async stats(id: string): Promise<unknown> { return await (await this.client()).stats(id); }
  async exec(id: string, command: string[]): Promise<unknown> { return await (await this.client()).exec(id, command); }

  async delete(id: string): Promise<void> {
    await (await this.client()).delete(id);
    this.owned.delete(id);
  }

  async snapshot(id: string): Promise<ContainerSnapshotInfo> { return await (await this.client()).snapshot(id); }
  async snapshotOverlay(id: string): Promise<ContainerSnapshotInfo> { return await (await this.client()).snapshotOverlay(id); }

  async listSnapshots(id: string): Promise<ContainerSnapshotInfo[]> {
    const instance = await this.client();
    const inspected = await instance.driver.inspect(id);
    const instanceId = inspected.Config?.Labels?.['mybrowser.instance_id'];
    if (!instanceId) throw new Error('Container is missing its mybrowser.instance_id label');
    return await instance.snapshots.list(instanceId);
  }

  async restore(id: string, snapshotId: string): Promise<void> {
    await (await this.client()).restore(id, snapshotId);
  }

  async shapeNetwork(id: string, options: unknown): Promise<void> {
    await (await this.client()).shapeNetwork(id, options);
  }

  get idle(): boolean { return this.owned.size === 0; }
  get available(): boolean { return Boolean(this.clientPromise); }

  async close(): Promise<void> {
    if (!this.clientPromise) return;
    const ids = [...this.owned];
    this.owned.clear();
    if (!ids.length) return;
    try {
      const client = await this.clientPromise;
      await Promise.allSettled(ids.map(id => client.delete(id)));
    } catch { /* service shutdown must not fail because Docker is unavailable */ }
  }
}

export function containerRoot(serviceDirectory: string): string {
  return process.env.MYBROWSER_ORCHESTRATOR_ROOT ?? join(serviceDirectory, 'containers');
}
