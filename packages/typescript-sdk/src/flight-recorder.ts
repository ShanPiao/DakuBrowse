import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface FlightEvent {
  action: string;
  route?: string;
  instanceId?: string;
  personaId?: string;
  target?: string;
  status?: number;
  input?: unknown;
  result?: unknown;
  screenshot?: string;
  externalTaskId?: string;
  externalNodeId?: string;
}

const secretKey = /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|token|secret|api[-_]?key)$/i;

export function redactFlightValue(value: unknown, key?: string): unknown {
  if (key && secretKey.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => redactFlightValue(item));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) result[name] = redactFlightValue(item, name);
    return result;
  }
  if (typeof value === 'string' && key === 'text' && /password|passwd/i.test(String(value))) return '[REDACTED]';
  return value;
}

/** Append-only, redacted JSONL audit trail with optional keyframe screenshots. */
export class FlightRecorder {
  private queue: Promise<void> = Promise.resolve();
  private ready?: Promise<void>;

  constructor(private readonly root?: string) {}

  async readEvents(limit = 200): Promise<Record<string, unknown>[]> {
    if (!this.root) return [];
    await this.queue;
    try {
      const lines = (await readFile(join(this.root, 'events.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean);
      return lines.slice(-Math.max(1, Math.min(limit, 1000))).map(line => {
        try { return JSON.parse(line) as Record<string, unknown>; }
        catch { return { corrupt: true, line }; }
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async readScreenshot(name: string): Promise<Buffer | null> {
    if (!this.root || !/^[A-Za-z0-9_.-]+\.png$/.test(name)) return null;
    try { return await readFile(join(this.root, 'screenshots', name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private async prepare(): Promise<void> {
    if (!this.root) return;
    this.ready ??= mkdir(join(this.root, 'screenshots'), { recursive: true, mode: 0o700 }).then(() => undefined);
    await this.ready;
  }

  record(event: FlightEvent): Promise<void> {
    if (!this.root) return Promise.resolve();
    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    this.queue = this.queue.then(async () => {
      await this.prepare();
      let screenshotPath: string | undefined;
      if (event.screenshot) {
        screenshotPath = join('screenshots', id + '.png');
        try {
          await writeFile(join(this.root!, screenshotPath), Buffer.from(event.screenshot, 'base64'), { mode: 0o600 });
        } catch { screenshotPath = undefined; }
      }
      const { screenshot: _screenshot, ...withoutScreenshot } = event;
      const entry = {
        at: new Date().toISOString(),
        id,
        ...(redactFlightValue(withoutScreenshot) as Record<string, unknown>),
        ...(screenshotPath ? { screenshotPath } : {})
      };
      await appendFile(join(this.root!, 'events.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
    }).catch(() => undefined);
    return this.queue;
  }
}
