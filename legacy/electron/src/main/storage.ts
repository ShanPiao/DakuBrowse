import { readFile, rename, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Bookmark, PageRecord } from '../shared/types';

export interface StoredData { bookmarks: Bookmark[]; history: PageRecord[]; lastUrls: string[]; }
const EMPTY: StoredData = { bookmarks: [], history: [], lastUrls: [] };

export function sanitizeStoredData(value: unknown): StoredData {
  if (!value || typeof value !== 'object') return structuredClone(EMPTY);
  const object = value as Record<string, unknown>;
  const bookmarks = Array.isArray(object.bookmarks) ? object.bookmarks.filter(isRecord).slice(0, 1000) : [];
  const history = Array.isArray(object.history) ? object.history.filter(isRecord).slice(0, 5000) : [];
  const lastUrls = Array.isArray(object.lastUrls) ? object.lastUrls.filter((url): url is string => typeof url === 'string' && /^https?:\/\//.test(url)).slice(0, 20) : [];
  return { bookmarks, history, lastUrls };
}

function isRecord(value: unknown): value is Bookmark & PageRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.url === 'string' && /^https?:\/\//.test(record.url) && typeof record.title === 'string' && record.title.length <= 1000 && (typeof record.visitedAt === 'number' || typeof record.createdAt === 'number');
}

export class BrowserStore {
  private pending: Promise<void> = Promise.resolve();
  recoveredFrom?: string;
  constructor(private readonly path: string) {}

  async read(): Promise<StoredData> {
    let raw: string;
    try { raw = await readFile(this.path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY); throw error; }
    try { return sanitizeStoredData(JSON.parse(raw)); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.recoveredFrom = `${this.path}.corrupt-${Date.now()}-${randomUUID()}`;
      await rename(this.path, this.recoveredFrom);
      return structuredClone(EMPTY);
    }
  }

  write(data: StoredData): Promise<void> {
    const snapshot = JSON.stringify(data, null, 2);
    this.pending = this.pending.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.tmp`;
      await writeFile(temp, snapshot, 'utf8');
      await rename(temp, this.path);
    });
    return this.pending;
  }
}
