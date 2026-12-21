import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const runtimeStateFileName = 'runtime-state.json';

export interface RuntimeInstanceRecord {
  instanceId: string;
  browserPid?: number;
  personaId?: string;
  netnsName?: string;
  /** Used only by the startup orphan-process scan; never exposed by the API. */
  profilePath?: string;
  createdAt: string;
}

export interface RuntimeStateFile {
  schema: 1;
  managerPid: number;
  updatedAt: string;
  instances: RuntimeInstanceRecord[];
}

export function runtimeStatePath(serviceDirectory: string): string {
  return join(serviceDirectory, runtimeStateFileName);
}

export async function readRuntimeState(serviceDirectory: string): Promise<RuntimeStateFile | undefined> {
  try {
    const raw = await readFile(runtimeStatePath(serviceDirectory), 'utf8');
    const value = JSON.parse(raw) as Partial<RuntimeStateFile>;
    if (!value || value.schema !== 1 || !Number.isSafeInteger(value.managerPid) ||
        !Array.isArray(value.instances)) return undefined;
    return value as RuntimeStateFile;
  } catch {
    return undefined;
  }
}

/**
 * Atomic, best-effort runtime manifest. It is metadata for crash recovery, not
 * an authority for API authorization or leases.
 */
export class RuntimeStateStore {
  private readonly records = new Map<string, RuntimeInstanceRecord>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly serviceDirectory: string) {}

  async add(record: RuntimeInstanceRecord): Promise<void> {
    this.records.set(record.instanceId, record);
    await this.write();
  }

  async remove(instanceId: string): Promise<void> {
    if (!this.records.delete(instanceId)) return;
    await this.write();
  }

  async reset(): Promise<void> {
    this.records.clear();
    await this.write();
  }

  private async write(): Promise<void> {
    const snapshot: RuntimeStateFile = {
      schema: 1,
      managerPid: process.pid,
      updatedAt: new Date().toISOString(),
      instances: [...this.records.values()]
    };
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(this.serviceDirectory, { recursive: true, mode: 0o700 });
      const path = runtimeStatePath(this.serviceDirectory);
      const temporary = join(this.serviceDirectory, `.${runtimeStateFileName}-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    });
    await this.writeChain;
  }
}
