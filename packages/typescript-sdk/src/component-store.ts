import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { requirePlainDirectory, sha256File, verifyEd25519 } from './signed-binary.js';
import { guardedFetch } from './network-guard.js';

export type ComponentPackageState = 'not_installed' | 'downloading' | 'verifying' | 'installed' | 'running' | 'error';

export interface ComponentPackageInput {
  id: string;
  name: string;
  version: string;
  description?: string;
  kind: string;
  fileName: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  signature?: string;
}

export interface ComponentStoreEntry extends ComponentPackageInput {
  state: ComponentPackageState;
  installedAt?: string;
  artifactPath?: string;
  error?: string;
}

export interface ComponentStoreOptions {
  publicKeyPem?: string;
  allowUnsigned?: boolean;
  maxBytes?: number;
}

export class ComponentStoreError extends Error {
  readonly name = 'ComponentStoreError';
}

const idPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/;
const fileNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,199}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

function validatePackage(raw: unknown): ComponentPackageInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ComponentStoreError('Package metadata must be an object');
  const value = raw as Record<string, unknown>;
  const allowed = ['id', 'name', 'version', 'description', 'kind', 'fileName', 'url', 'sizeBytes', 'sha256', 'signature'];
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw new ComponentStoreError(`Unknown package fields: ${unknown.join(', ')}`);
  if (typeof value.id !== 'string' || !idPattern.test(value.id)) throw new ComponentStoreError('Invalid component id');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 80) throw new ComponentStoreError('Invalid component name');
  if (typeof value.version !== 'string' || !versionPattern.test(value.version)) throw new ComponentStoreError('Invalid component version');
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 400)) throw new ComponentStoreError('Invalid component description');
  if (typeof value.kind !== 'string' || !value.kind.trim() || value.kind.length > 60) throw new ComponentStoreError('Invalid component kind');
  if (typeof value.fileName !== 'string' || !fileNamePattern.test(value.fileName)) throw new ComponentStoreError('Invalid artifact fileName');
  if (typeof value.url !== 'string') throw new ComponentStoreError('Invalid artifact URL');
  let url: URL;
  try { url = new URL(value.url); } catch { throw new ComponentStoreError('Invalid artifact URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new ComponentStoreError('Artifact URL must be HTTP(S) without credentials');
  if (!Number.isSafeInteger(value.sizeBytes) || (value.sizeBytes as number) <= 0) throw new ComponentStoreError('sizeBytes must be a positive safe integer');
  if (typeof value.sha256 !== 'string' || !sha256Pattern.test(value.sha256)) throw new ComponentStoreError('sha256 must be 64 lowercase hex characters');
  if (value.signature !== undefined && (typeof value.signature !== 'string' || value.signature.length > 512)) throw new ComponentStoreError('Invalid signature');
  return {
    id: value.id,
    name: value.name.trim(),
    version: value.version,
    ...(value.description !== undefined ? { description: value.description } : {}),
    kind: value.kind,
    fileName: value.fileName,
    url: value.url,
    sizeBytes: value.sizeBytes as number,
    sha256: value.sha256,
    ...(value.signature !== undefined ? { signature: value.signature } : {})
  };
}

/** Canonical bytes covered by a component package signature. */
export function componentPackageSigningBytes(pkg: Pick<ComponentPackageInput, 'id' | 'name' | 'version' | 'kind' | 'fileName' | 'url' | 'sizeBytes' | 'sha256'>): Buffer {
  return Buffer.from(JSON.stringify({
    id: pkg.id, name: pkg.name, version: pkg.version, kind: pkg.kind,
    fileName: pkg.fileName, url: pkg.url, sizeBytes: pkg.sizeBytes, sha256: pkg.sha256
  }), 'utf8');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Download, verify and track component packages. Artifacts are kept as verified
 * files under `<root>/packages/<id>/<version>/`; extraction/runtime launch is
 * intentionally separate so the store can be reused by different component hosts.
 */
export class ComponentStore {
  private readonly root: string;
  private readonly publicKeyPem?: string;
  private readonly allowUnsigned: boolean;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, ComponentStoreEntry>();
  private loaded = false;

  constructor(root: string, options: ComponentStoreOptions = {}) {
    this.root = resolve(root);
    this.publicKeyPem = options.publicKeyPem;
    this.allowUnsigned = options.allowUnsigned ?? false;
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024 * 1024;
    if (this.publicKeyPem === undefined && !this.allowUnsigned) {
      throw new ComponentStoreError('ComponentStore requires publicKeyPem or allowUnsigned=true');
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await requirePlainDirectory(this.root, true);
    const storeFile = join(this.root, 'store.json');
    if (await pathExists(storeFile)) {
      const raw = JSON.parse(await readFile(storeFile, 'utf8')) as unknown;
      if (!Array.isArray(raw)) throw new ComponentStoreError('Invalid component store record');
      for (const item of raw) {
        const entry = item as Record<string, unknown>;
        const pkg = validatePackage(entry);
        const state = entry.state as ComponentPackageState | undefined;
        if (state !== 'installed' && state !== 'running' && state !== 'error') throw new ComponentStoreError('Invalid stored component state');
        this.entries.set(pkg.id, {
          ...pkg,
          state,
          ...(typeof entry.installedAt === 'string' ? { installedAt: entry.installedAt } : {}),
          ...(typeof entry.artifactPath === 'string' ? { artifactPath: entry.artifactPath } : {}),
          ...(typeof entry.error === 'string' ? { error: entry.error } : {})
        });
      }
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    const file = join(this.root, 'store.json');
    const temporary = join(this.root, `.store-${process.pid}-${Date.now()}.tmp`);
    await writeFile(temporary, JSON.stringify([...this.entries.values()], null, 2), { mode: 0o600 });
    await rename(temporary, file);
  }

  private verifyPackageSignature(pkg: ComponentPackageInput): void {
    if (this.publicKeyPem) {
      if (!pkg.signature) throw new ComponentStoreError('Signed component package requires signature');
      try { verifyEd25519(componentPackageSigningBytes(pkg), pkg.signature, this.publicKeyPem); }
      catch { throw new ComponentStoreError('Component package signature is invalid'); }
    }
  }

  async list(): Promise<ComponentStoreEntry[]> {
    await this.ensureLoaded();
    return [...this.entries.values()].map(entry => ({ ...entry }));
  }

  async stateOf(id: string): Promise<ComponentPackageState> {
    await this.ensureLoaded();
    return this.entries.get(id)?.state ?? 'not_installed';
  }

  async verify(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const entry = this.entries.get(id);
    if (!entry || !entry.artifactPath) return false;
    try {
      const info = await lstat(entry.artifactPath);
      await requirePlainDirectory(dirname(entry.artifactPath));
      return info.isFile() && !info.isSymbolicLink() && info.size === entry.sizeBytes && await sha256File(entry.artifactPath) === entry.sha256;
    } catch { return false; }
  }

  async install(packageInput: unknown): Promise<ComponentStoreEntry> {
    const pkg = validatePackage(packageInput);
    await this.ensureLoaded();
    if (pkg.sizeBytes > this.maxBytes) throw new ComponentStoreError('Component package exceeds size limit');
    this.verifyPackageSignature(pkg);
    const existing = this.entries.get(pkg.id);
    if (existing && existing.version === pkg.version && existing.state !== 'error' && await this.verify(pkg.id)) {
      return { ...existing };
    }
    const entry: ComponentStoreEntry = { ...pkg, state: 'downloading' };
    this.entries.set(pkg.id, entry);
    await this.save();
    const downloads = join(this.root, '.downloads');
    await requirePlainDirectory(downloads, true);
    const part = join(downloads, `${pkg.id}-${pkg.version}.part`);
    try {
      let existingBytes = 0;
      if (await pathExists(part)) {
        const info = await lstat(part);
        if (!info.isFile() || info.isSymbolicLink()) throw new ComponentStoreError('Unsafe partial download');
        existingBytes = info.size;
        if (existingBytes > pkg.sizeBytes) { await rm(part, { force: true }); existingBytes = 0; }
      }
      const headers: Record<string, string> = existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {};
      const response = await guardedFetch(pkg.url, { headers, signal: AbortSignal.timeout(3_600_000) });
      if (!response.ok || !response.body) throw new ComponentStoreError(`Component download failed: HTTP ${response.status}`);
      if (existingBytes > 0 && response.status !== 206) existingBytes = 0;
      const handle = await open(part, existingBytes > 0 ? 'a' : 'w', 0o600);
      let total = existingBytes;
      try {
        for await (const chunk of Readable.fromWeb(response.body as never)) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          total += bytes.length;
          if (total > pkg.sizeBytes) throw new ComponentStoreError('Component download exceeds declared size');
          await handle.write(bytes);
        }
      } finally { await handle.close(); }
      if (total !== pkg.sizeBytes) throw new ComponentStoreError('Component download size does not match manifest');
      entry.state = 'verifying';
      await this.save();
      if (await sha256File(part) !== pkg.sha256) throw new ComponentStoreError('Component artifact digest mismatch');
      const destination = join(this.root, 'packages', pkg.id, pkg.version);
      await requirePlainDirectory(destination, true);
      const artifactPath = join(destination, pkg.fileName);
      await rm(artifactPath, { force: true });
      await rename(part, artifactPath);
      await writeFile(join(destination, 'record.json'), JSON.stringify({ package: pkg, installedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
      entry.state = 'installed';
      entry.installedAt = new Date().toISOString();
      entry.artifactPath = artifactPath;
      delete entry.error;
      await this.save();
      return { ...entry };
    } catch (error) {
      entry.state = 'error';
      entry.error = errorMessage(error);
      await this.save();
      await rm(part, { force: true }).catch(() => undefined);
      throw error instanceof ComponentStoreError ? error : new ComponentStoreError(entry.error);
    }
  }

  async markRunning(id: string, running: boolean): Promise<ComponentStoreEntry> {
    await this.ensureLoaded();
    const entry = this.entries.get(id);
    if (!entry || entry.state === 'error' || entry.state === 'downloading' || entry.state === 'verifying') throw new ComponentStoreError('Component is not installed');
    if (!await this.verify(id)) throw new ComponentStoreError('Installed component artifact is missing or modified');
    entry.state = running ? 'running' : 'installed';
    await this.save();
    return { ...entry };
  }

  async uninstall(id: string): Promise<void> {
    await this.ensureLoaded();
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.state === 'running') throw new ComponentStoreError('Stop the component before uninstalling');
    const directory = join(this.root, 'packages', id);
    if (await pathExists(directory)) {
      await requirePlainDirectory(join(this.root, 'packages'));
      await rm(directory, { recursive: true, force: true });
    }
    this.entries.delete(id);
    await this.save();
  }
}
