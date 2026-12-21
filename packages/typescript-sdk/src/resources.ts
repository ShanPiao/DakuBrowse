import { readFile } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';

export const DEFAULT_MEMORY_PER_INSTANCE_MB = 512;
export const DEFAULT_MEMORY_RESERVE_MB = 512;
export const DEFAULT_MAX_INSTANCES = 32;
export const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;

export interface HostMemory {
  availableMb: number;
  totalMb: number;
}

function mb(bytes: number): number {
  return Math.max(0, Math.round(bytes / 1024 / 1024));
}

/** Linux exposes MemAvailable, which is more truthful under page cache than os.freemem(). */
export async function hostMemory(): Promise<HostMemory> {
  if (process.platform === 'linux') {
    try {
      const text = await readFile('/proc/meminfo', 'utf8');
      const read = (name: string) => {
        const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB$`, 'm').exec(text);
        return match ? Number(match[1]) / 1024 : undefined;
      };
      const available = read('MemAvailable');
      const total = read('MemTotal');
      if (available !== undefined && total !== undefined) {
        return { availableMb: Math.round(available), totalMb: Math.round(total) };
      }
    } catch { /* fall through to os.* on non-procfs or restricted hosts */ }
  }
  return { availableMb: mb(freemem()), totalMb: mb(totalmem()) };
}

export function parseConfiguredMaxInstances(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_INSTANCES;
  if (!/^\d+$/.test(raw.trim())) throw new Error('MYBROWSER_MAX_INSTANCES must be an integer 1..32');
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > DEFAULT_MAX_INSTANCES) {
    throw new Error('MYBROWSER_MAX_INSTANCES must be an integer 1..32');
  }
  return value;
}

export function parseMemoryPerInstanceMb(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MEMORY_PER_INSTANCE_MB;
  if (!/^\d+$/.test(raw.trim())) throw new Error('MYBROWSER_MEM_PER_INSTANCE_MB must be an integer 64..16384');
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 64 || value > 16384) {
    throw new Error('MYBROWSER_MEM_PER_INSTANCE_MB must be an integer 64..16384');
  }
  return value;
}

export function parseMemoryReserveMb(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MEMORY_RESERVE_MB;
  if (!/^\d+$/.test(raw.trim())) throw new Error('MYBROWSER_MEM_RESERVE_MB must be a non-negative integer');
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value > 1024 * 1024) {
    throw new Error('MYBROWSER_MEM_RESERVE_MB is out of range');
  }
  return value;
}

/** Kept for callers that want a static startup estimate. */
export function parseMaxInstances(raw: string | undefined, availableMb: number): number {
  if (raw !== undefined && raw.trim() !== '') return parseConfiguredMaxInstances(raw);
  return Math.max(1, Math.min(DEFAULT_MAX_INSTANCES, Math.floor(availableMb / DEFAULT_MEMORY_PER_INSTANCE_MB)));
}

export function effectiveMaxInstances(configuredMax: number, availableMb: number,
                                      perInstanceMb = DEFAULT_MEMORY_PER_INSTANCE_MB,
                                      reserveMb = DEFAULT_MEMORY_RESERVE_MB): number {
  const memorySlots = Math.floor((availableMb - reserveMb) / perInstanceMb);
  return Math.max(1, Math.min(configuredMax, memorySlots));
}

// Backwards-compatible alias used by older tests and external callers.
export function parseMinFreeMemoryMb(raw: string | undefined): number {
  return parseMemoryReserveMb(raw);
}

export function parseIdleTtlMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_TTL_MS;
  if (!/^\d+$/.test(raw.trim())) throw new Error('MYBROWSER_IDLE_TTL_MS must be a non-negative integer');
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) throw new Error('MYBROWSER_IDLE_TTL_MS is too large');
  return value;
}

export interface CapacitySnapshot {
  activeInstances: number;
  maxInstances: number;
  memAvailableMb: number;
  memTotalMb: number;
  reserveMb: number;
  memoryPerInstanceMb: number;
}

export function capacityReason(snapshot: CapacitySnapshot): 'slots' | 'memory' | undefined {
  if (snapshot.activeInstances >= snapshot.maxInstances) return 'slots';
  if (snapshot.memAvailableMb < snapshot.reserveMb) return 'memory';
  return undefined;
}

type StreamKind = 'screencast' | 'cdp' | 'handoff' | 'other';
const emptyStreams = (): Record<StreamKind, number> => ({ screencast: 0, cdp: 0, handoff: 0, other: 0 });

/**
 * Per-instance idle accounting. Screencast and CDP clients are leases, not
 * activity samples: an attached viewer/Playwright connection keeps the
 * instance alive even when no JSON command has arrived for a long time.
 */
export class InstanceActivityTracker {
  private readonly lastActivity = new Map<string, number>();
  private readonly streamCounts = new Map<string, Record<StreamKind, number>>();

  constructor(private readonly ttlMs: number, private readonly now: () => number = () => Date.now()) {}

  ensure(id: string): void {
    if (!this.lastActivity.has(id)) this.lastActivity.set(id, this.now());
    if (!this.streamCounts.has(id)) this.streamCounts.set(id, emptyStreams());
  }

  touch(id: string): void {
    this.ensure(id);
    this.lastActivity.set(id, this.now());
  }

  beginStream(id: string, kind: StreamKind = 'other'): void {
    this.ensure(id);
    this.touch(id);
    const counts = this.streamCounts.get(id)!;
    counts[kind]++;
  }

  endStream(id: string, kind: StreamKind = 'other'): void {
    if (!this.lastActivity.has(id)) return;
    const counts = this.streamCounts.get(id)!;
    counts[kind] = Math.max(0, counts[kind] - 1);
    this.lastActivity.set(id, this.now());
  }

  streams(id: string): number {
    const counts = this.streamCounts.get(id);
    return counts ? counts.screencast + counts.cdp + counts.handoff + counts.other : 0;
  }

  screencasts(id: string): number { return this.streamCounts.get(id)?.screencast ?? 0; }
  cdpClients(id: string): number { return this.streamCounts.get(id)?.cdp ?? 0; }
  handoffs(id: string): number { return this.streamCounts.get(id)?.handoff ?? 0; }

  last(id: string): number | undefined {
    return this.lastActivity.get(id);
  }

  idleIds(): string[] {
    if (this.ttlMs <= 0) return [];
    const now = this.now();
    return [...this.lastActivity.entries()]
      .filter(([id, at]) => now - at >= this.ttlMs && this.streams(id) === 0)
      .map(([id]) => id);
  }

  forget(id: string): void {
    this.lastActivity.delete(id);
    this.streamCounts.delete(id);
  }
}
