export interface ResourceQuota {
  cpus?: number;
  memoryMb?: number;
  pidsLimit?: number;
  diskMb?: number;
}

export interface DockerHostQuota {
  NanoCpus?: number;
  Memory?: number;
  MemorySwap?: number;
  PidsLimit?: number;
}

export interface DiskQuotaPlan {
  mode: 'advisory' | 'storage-opt';
  diskMb: number;
  storageOpt?: { size: string };
  reason: string;
}

export const DEFAULT_PIDS_LIMIT = 512;

function positiveNumber(value: unknown, name: string, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} must be a positive finite number no greater than ${maximum}`);
  }
  return value;
}

function positiveInteger(value: unknown, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value as number;
}

export function normalizeQuota(input: unknown): ResourceQuota {
  if (input === undefined) return { pidsLimit: DEFAULT_PIDS_LIMIT };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Quota must be an object');
  const value = input as Record<string, unknown>;
  const allowed = new Set(['cpus', 'memoryMb', 'pidsLimit', 'diskMb']);
  const unknown = Object.keys(value).filter(key => !allowed.has(key));
  if (unknown.length) throw new Error('Unknown quota fields: ' + unknown.join(', '));
  return {
    ...(value.cpus !== undefined ? { cpus: positiveNumber(value.cpus, 'cpus', 64) } : {}),
    ...(value.memoryMb !== undefined ? { memoryMb: positiveInteger(value.memoryMb, 'memoryMb', 1024 * 1024) } : {}),
    pidsLimit: value.pidsLimit === undefined ? DEFAULT_PIDS_LIMIT : positiveInteger(value.pidsLimit, 'pidsLimit', 1_000_000),
    ...(value.diskMb !== undefined ? { diskMb: positiveInteger(value.diskMb, 'diskMb', 1024 * 1024) } : {})
  };
}

export function hostConfigForQuota(quota: ResourceQuota): DockerHostQuota {
  const memory = quota.memoryMb === undefined ? undefined : quota.memoryMb * 1024 * 1024;
  return {
    ...(quota.cpus !== undefined ? { NanoCpus: Math.round(quota.cpus * 1_000_000_000) } : {}),
    ...(memory !== undefined ? { Memory: memory, MemorySwap: memory } : {}),
    ...(quota.pidsLimit !== undefined ? { PidsLimit: quota.pidsLimit } : {})
  };
}

/**
 * Docker's overlay2 size option only works on an XFS backing filesystem with
 * project quotas. The WSL ext4 lab disk therefore uses advisory accounting
 * until a dedicated XFS pquota volume is mounted.
 */
export function planDiskQuota(quota: ResourceQuota, driverStatus?: Array<[string, string]>, driver?: string): DiskQuotaPlan | undefined {
  if (quota.diskMb === undefined) return undefined;
  const status = new Map((driverStatus ?? []).map(([key, value]) => [key.toLowerCase(), value.toLowerCase()]));
  const backing = status.get('backing filesystem') ?? '';
  const supports = driver === 'overlay2' && backing === 'xfs';
  return supports
    ? { mode: 'storage-opt', diskMb: quota.diskMb, storageOpt: { size: `${quota.diskMb}m` }, reason: 'overlay2 on XFS with project quota' }
    : { mode: 'advisory', diskMb: quota.diskMb, reason: `overlay2 size option unsupported (driver=${driver ?? 'unknown'}, backing=${backing || 'unknown'})` };
}
