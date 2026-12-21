import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { PersonaManager, PersonaRecord } from './persona-manager.js';
import type { PersonaCreateInput } from './persona.js';

const runFile = promisify(execFile);
const ckptPattern = /^ckpt_[0-9a-f]{16}$/;
const archiveName = 'profile.tar.gz';
const manifestName = 'manifest.json';

export interface PersonaCheckpointManifest {
  schema: 1;
  ckptId: string;
  personaId: string;
  label?: string;
  createdAt: string;
  format: 'tar.gz';
  archive: string;
  sha256: string;
  sizeBytes: number;
  excluded: string[];
}

export interface PersonaCheckpointInfo {
  ckptId: string;
  personaId: string;
  label?: string;
  createdAt: string;
  sha256: string;
  sizeBytes: number;
}

export class PersonaCheckpointError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'PersonaCheckpointError';
    this.statusCode = statusCode;
  }
}

const EXCLUDED = [
  'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort', 'LOCK',
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad',
  'Service Worker/CacheStorage', 'Service Worker/ScriptCache'
];
const EXCLUDE_PATTERNS = [
  ...EXCLUDED,
  ...EXCLUDED.flatMap(value => value.includes('/') ? [`*/${value}`, `*/${value}/*`] : [`*/${value}`, `*/${value}/*`])
];

async function tar(args: string[]): Promise<string> {
  try {
    const result = await runFile('tar', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PersonaCheckpointError(`checkpoint archive operation failed: ${message}`, 500);
  }
}

function validateEntry(entry: string): void {
  const normalized = entry.replace(/\\/g, '/');
  if (!normalized || normalized === '.' || normalized === './') return;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) ||
      normalized.split('/').some(part => part === '..')) {
    throw new PersonaCheckpointError(`unsafe checkpoint entry: ${entry}`);
  }
  const basename = normalized.split('/').filter(Boolean).at(-1) ?? '';
  if (EXCLUDED.some(value => value === basename || normalized === value ||
      (value.includes('/') && normalized.endsWith('/' + value)))) {
    throw new PersonaCheckpointError(`checkpoint contains excluded runtime path: ${entry}`);
  }
}

async function listEntries(archive: string): Promise<string[]> {
  const names = (await tar(['-tzf', archive])).split(/\r?\n/).filter(Boolean);
  for (const entry of names) validateEntry(entry);
  const verbose = await tar(['-tvzf', archive]);
  for (const line of verbose.split(/\r?\n/)) {
    if (!line) continue;
    const first = line[0];
    if (first === 'l' || first === 'h' || line.includes(' -> ')) {
      throw new PersonaCheckpointError('checkpoint archive contains a symbolic link');
    }
  }
  return names;
}

async function sha256(path: string): Promise<string> {
  const digest = createHash('sha256');
  digest.update(await readFile(path));
  return digest.digest('hex');
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await delay(40 * (attempt + 1));
    }
  }
  throw lastError;
}

export class PersonaCheckpointManager {
  constructor(private readonly personas: PersonaManager, private readonly root: string) {}

  private checkpointDirectory(personaId: string, ckptId: string): string {
    if (!ckptPattern.test(ckptId)) throw new PersonaCheckpointError('Invalid checkpoint id');
    return join(this.root, personaId, ckptId);
  }

  private async lease<T>(personaId: string, action: () => Promise<T>): Promise<T> {
    await this.personas.acquireLease(personaId, { exclusive: true });
    try { return await action(); }
    finally { await this.personas.releaseLease(personaId).catch(() => undefined); }
  }

  async create(personaId: string, label?: string): Promise<PersonaCheckpointInfo> {
    if (label !== undefined && (typeof label !== 'string' || label.length > 200)) {
      throw new PersonaCheckpointError('label must be at most 200 characters');
    }
    const record = await this.personas.get(personaId);
    return await this.lease(personaId, async () => {
      const ckptId = 'ckpt_' + randomBytes(8).toString('hex');
      const directory = this.checkpointDirectory(personaId, ckptId);
      const archive = join(directory, archiveName);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await tar(['-czf', archive, '-C', record.profileDir,
          ...EXCLUDE_PATTERNS.map(pattern => `--exclude=${pattern}`), '.']);
        const entries = await listEntries(archive);
        void entries;
        const [digest, info] = await Promise.all([sha256(archive), stat(archive)]);
        const manifest: PersonaCheckpointManifest = {
          schema: 1, ckptId, personaId, ...(label?.trim() ? { label: label.trim() } : {}),
          createdAt: new Date().toISOString(), format: 'tar.gz', archive: archiveName,
          sha256: digest, sizeBytes: info.size, excluded: EXCLUDED
        };
        await writeFile(join(directory, manifestName), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
        return this.toInfo(manifest);
      } catch (error) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  async list(personaId: string): Promise<PersonaCheckpointInfo[]> {
    await this.personas.get(personaId);
    const personaDirectory = join(this.root, personaId);
    let names: string[];
    try { names = await readdir(personaDirectory); } catch { return []; }
    const result: PersonaCheckpointInfo[] = [];
    for (const name of names.filter(name => ckptPattern.test(name))) {
      try {
        const manifest = JSON.parse(await readFile(join(personaDirectory, name, manifestName), 'utf8')) as PersonaCheckpointManifest;
        if (manifest.personaId === personaId && manifest.ckptId === name) result.push(this.toInfo(manifest));
      } catch { /* ignore an incomplete checkpoint */ }
    }
    return result.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async restore(personaId: string, ckptId: string): Promise<PersonaCheckpointInfo> {
    const record = await this.personas.get(personaId);
    const manifest = await this.verify(personaId, ckptId);
    return await this.lease(personaId, async () => {
      await this.swapProfile(join(this.root, personaId, ckptId, archiveName), record.profileDir);
      return this.toInfo(manifest);
    });
  }

  async clone(personaId: string, ckptId: string, options: { label?: string; preserveFingerprint?: boolean } = {}): Promise<PersonaRecord> {
    if (options.label !== undefined && (typeof options.label !== 'string' || options.label.length > 200)) {
      throw new PersonaCheckpointError('label must be at most 200 characters');
    }
    const source = await this.personas.get(personaId);
    await this.verify(personaId, ckptId);
    return await this.lease(personaId, async () => {
      const input: PersonaCreateInput = {
        label: options.label?.trim() || `${source.label} clone`,
        engineMajor: source.engineMajor,
        locale: source.locale,
        acceptLanguage: source.acceptLanguage,
        timezone: source.timezone,
        egress: { ...source.egress },
        ...(source.userAgent ? { userAgent: source.userAgent } : {}),
        ...(source.uaCH ? { uaCH: { ...source.uaCH } } : {}),
        ...(source.policy ? { policy: { ...source.policy } } : {}),
        ...(options.preserveFingerprint ? { fingerprintSeed: source.fingerprintSeed ?? source.profileSecret } : {})
      };
      const created = await this.personas.create(input);
      try {
        await this.extractTo(join(this.root, personaId, ckptId, archiveName), created.profileDir);
        return created;
      } catch (error) {
        await this.personas.delete(created.id).catch(() => undefined);
        throw error;
      }
    });
  }

  async remove(personaId: string, ckptId: string): Promise<void> {
    await this.personas.get(personaId);
    const manifest = await this.verify(personaId, ckptId, false);
    void manifest;
    await rm(this.checkpointDirectory(personaId, ckptId), { recursive: true, force: true });
  }

  private toInfo(manifest: PersonaCheckpointManifest): PersonaCheckpointInfo {
    return {
      ckptId: manifest.ckptId, personaId: manifest.personaId, createdAt: manifest.createdAt,
      ...(manifest.label ? { label: manifest.label } : {}),
      sha256: manifest.sha256, sizeBytes: manifest.sizeBytes
    };
  }

  private async load(personaId: string, ckptId: string): Promise<PersonaCheckpointManifest> {
    const directory = this.checkpointDirectory(personaId, ckptId);
    const manifest = JSON.parse(await readFile(join(directory, manifestName), 'utf8')) as PersonaCheckpointManifest;
    if (manifest.schema !== 1 || manifest.personaId !== personaId || manifest.ckptId !== ckptId ||
        manifest.format !== 'tar.gz' || manifest.archive !== archiveName) {
      throw new PersonaCheckpointError('Invalid checkpoint manifest');
    }
    return manifest;
  }

  private async verify(personaId: string, ckptId: string, checkDigest = true): Promise<PersonaCheckpointManifest> {
    const manifest = await this.load(personaId, ckptId);
    const archive = join(this.checkpointDirectory(personaId, ckptId), archiveName);
    if (checkDigest) {
      const [digest, info] = await Promise.all([sha256(archive), stat(archive)]);
      if (digest !== manifest.sha256 || info.size !== manifest.sizeBytes) {
        throw new PersonaCheckpointError('Checkpoint archive digest or size mismatch', 409);
      }
      await listEntries(archive);
    }
    return manifest;
  }

  private async extractTo(archive: string, target: string): Promise<void> {
    await mkdir(target, { recursive: true, mode: 0o700 });
    await listEntries(archive);
    await tar(['-xzf', archive, '-C', target]);
  }

  private async swapProfile(archive: string, profileDir: string): Promise<void> {
    const temporary = profileDir + '.restore-tmp';
    const backup = profileDir + '.bak';
    if (!existsSync(profileDir) && existsSync(backup)) await renameWithRetry(backup, profileDir);
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    try {
      await this.extractTo(archive, temporary);
      let backedUp = false;
      if (existsSync(profileDir)) {
        await rm(backup, { recursive: true, force: true }).catch(() => undefined);
        await renameWithRetry(profileDir, backup);
        backedUp = true;
      }
      try {
        await renameWithRetry(temporary, profileDir);
      } catch (error) {
        if (backedUp && !existsSync(profileDir)) await renameWithRetry(backup, profileDir).catch(() => undefined);
        throw error;
      }
      if (backedUp) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}
