import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  detectHostCapabilities,
  personaNetworkLabel,
  personaPublic,
  profileDirectoryOwner,
  validatePersona,
  PersonaValidationError,
  type HostCapabilities,
  type PersonaAuditReport,
  type PersonaCreateInput,
  type PersonaPublic,
  type PersonaSpec,
  type PersonaValidationResult
} from './persona.js';
import { normalizeBrowserPolicy } from './security/policy.js';

export interface PersonaRecord extends PersonaSpec {
  createdAt: string;
  updatedAt: string;
}

export class PersonaLeaseError extends Error {
  readonly statusCode = 409;
  constructor(message: string) { super(message); this.name = 'PersonaLeaseError'; }
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class PersonaManager {
  readonly hostCaps: HostCapabilities;
  private readonly personasDirectory: string;
  private readonly profilesDirectory: string;
  private readonly locksDirectory: string;
  private readonly activeLeases = new Map<string, string>();

  constructor(
    private readonly serviceDirectory: string,
    hostCaps: HostCapabilities = detectHostCapabilities()
  ) {
    this.hostCaps = hostCaps;
    this.personasDirectory = join(serviceDirectory, 'personas');
    this.profilesDirectory = join(serviceDirectory, 'profiles');
    this.locksDirectory = join(serviceDirectory, 'persona-locks');
  }

  private recordFile(id: string): string {
    return join(this.personasDirectory, id, 'persona.json');
  }

  private async ensureDirectory(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await stat(path);
    if (!info.isDirectory()) throw new Error('Unsafe Persona directory');
  }

  private async ensureRoots(): Promise<void> {
    await this.ensureDirectory(this.personasDirectory);
    await this.ensureDirectory(this.profilesDirectory);
    await this.ensureDirectory(this.locksDirectory);
  }

  private async readRecord(id: string): Promise<PersonaRecord> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(id)) throw new Error('Invalid Persona id');
    const file = this.recordFile(id);
    const info = await stat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) throw new Error('Unsafe Persona record');
    const record = JSON.parse(await readFile(file, 'utf8')) as PersonaRecord;
    if (!isRecord(record) || record.id !== id || typeof record.profileSecret !== 'string' ||
        typeof record.profileDir !== 'string' || typeof record.createdAt !== 'string') {
      throw new Error('Invalid Persona record');
    }
    return record;
  }

  private async writeRecord(record: PersonaRecord): Promise<void> {
    const directory = join(this.personasDirectory, record.id);
    await this.ensureDirectory(directory);
    const file = this.recordFile(record.id);
    const temporary = `${file}.tmp`;
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, file);
  }

  async list(): Promise<PersonaPublic[]> {
    await this.ensureRoots();
    const entries = await readdir(this.personasDirectory, { withFileTypes: true });
    const result: PersonaPublic[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const record = await this.readRecord(entry.name);
        result.push({ ...personaPublic(record), createdAt: record.createdAt, updatedAt: record.updatedAt });
      } catch { /* ignore an unreadable entry; it must not poison the catalog */ }
    }
    return result;
  }

  async get(id: string): Promise<PersonaRecord> {
    await this.ensureRoots();
    return await this.readRecord(id);
  }

  async getPublic(id: string): Promise<PersonaPublic> {
    const record = await this.get(id);
    return { ...personaPublic(record), createdAt: record.createdAt, updatedAt: record.updatedAt };
  }

  async create(input: PersonaCreateInput): Promise<PersonaRecord> {
    if (!isRecord(input) || typeof input !== 'object' || Array.isArray(input)) throw new Error('Persona body must be an object');
    const id = typeof input.id === 'string' && input.id.length ? input.id : `persona-${randomBytes(6).toString('hex')}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(id)) throw new Error('Invalid Persona id');
    await this.ensureRoots();
    let exists = true;
    try { await this.get(id); } catch (error) { exists = !(error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT'); }
    if (exists) throw new Error('Persona already exists');
    const profileDir = typeof input.profileDir === 'string' && input.profileDir.length
      ? input.profileDir
      : join(this.profilesDirectory, id);
    const spec: PersonaSpec = {
      id,
      label: input.label,
      engineMajor: input.engineMajor,
      locale: input.locale,
      acceptLanguage: input.acceptLanguage,
      timezone: input.timezone,
      egress: input.egress,
      profileDir,
      profileSecret: randomBytes(32).toString('hex'),
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      ...(input.uaCH ? { uaCH: input.uaCH } : {}),
      ...(input.policy ? { policy: normalizeBrowserPolicy(input.policy) } : {}),
      ...(input.fingerprintSeed ? { fingerprintSeed: input.fingerprintSeed } : {})
    };
    const others = await this.allSpecs();
    const validation = validatePersona(spec, this.hostCaps, others);
    const structural = validation.checks.filter(check =>
      !check.ok && ['id', 'label', 'profile-dir', 'profile-secret', 'profile-exclusive', 'secret-exclusive'].includes(check.name));
    if (structural.length) throw new PersonaValidationError(structural.map(check => check.detail ?? check.name).join('; '), validation);
    const now = new Date().toISOString();
    const record: PersonaRecord = { ...spec, createdAt: now, updatedAt: now };
    await this.writeRecord(record);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    return record;
  }

  private async allSpecs(): Promise<PersonaSpec[]> {
    const records = await this.listRecords();
    return records.map(record => record as PersonaSpec);
  }

  private async listRecords(): Promise<PersonaRecord[]> {
    await this.ensureRoots();
    const entries = await readdir(this.personasDirectory, { withFileTypes: true });
    const records: PersonaRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try { records.push(await this.readRecord(entry.name)); } catch { /* ignore */ }
    }
    return records;
  }

  async validate(id: string): Promise<PersonaValidationResult> {
    const record = await this.get(id);
    return validatePersona(record, this.hostCaps, await this.allSpecs());
  }

  /** Apply an exit-IP-derived locale/timezone/country before launch. */
  async updateGeo(id: string, geo: { timezone: string; locale: string; acceptLanguage: string; country: string }): Promise<PersonaRecord> {
    const record = await this.get(id);
    const next: PersonaRecord = {
      ...record,
      timezone: geo.timezone,
      locale: geo.locale,
      acceptLanguage: geo.acceptLanguage,
      egress: { ...record.egress, country: geo.country },
      updatedAt: new Date().toISOString()
    };
    const validation = validatePersona(next, this.hostCaps, await this.allSpecs());
    const failures = validation.checks.filter(check => !check.ok &&
      !['profile-dir', 'profile-secret', 'profile-exclusive', 'secret-exclusive'].includes(check.name));
    if (failures.length) throw new PersonaValidationError(failures.map(check => check.detail ?? check.name).join('; '), validation);
    await this.writeRecord(next);
    return next;
  }

  async audit(id: string): Promise<PersonaAuditReport> {
    const record = await this.get(id);
    const validation = await this.validate(id);
    return {
      ...validation,
      personaId: id,
      checkedAt: new Date().toISOString(),
      networkIsolation: personaNetworkLabel(record.egress.mode),
      host: this.hostCaps
    };
  }

  private async lockFileFor(profileDir: string): Promise<string> {
    return join(this.locksDirectory, `${profileDirectoryOwner(profileDir)}.lock`);
  }

  async acquireLease(id: string, options: { exclusive?: boolean } = {}): Promise<void> {
    const record = await this.get(id);
    await this.ensureRoots();
    if (this.activeLeases.has(id)) {
      if (options.exclusive) throw new PersonaLeaseError(`Persona ${id} is currently active`);
      return;
    }
    const lockFile = await this.lockFileFor(record.profileDir);
    let existing: { personaId?: string; pid?: number } | undefined;
    try { existing = JSON.parse(await readFile(lockFile, 'utf8')) as { personaId?: string; pid?: number }; }
    catch { /* no lock */ }
    if (existing && existing.personaId !== id) {
      if (existing.pid && processAlive(existing.pid)) throw new PersonaLeaseError(`profileDir is already leased by Persona ${existing.personaId}`);
      await rm(lockFile, { force: true });
    }
    try {
      await writeFile(lockFile, JSON.stringify({ personaId: id, pid: process.pid, profileDir: record.profileDir }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST')) throw error;
      if (options.exclusive) throw new PersonaLeaseError(`Persona ${id} is currently active`);
      const owner = JSON.parse(await readFile(lockFile, 'utf8')) as { personaId?: string };
      if (owner.personaId !== id) throw new PersonaLeaseError(`profileDir is already leased by Persona ${owner.personaId}`);
    }
    this.activeLeases.set(id, lockFile);
  }

  async releaseLease(id: string): Promise<void> {
    const lockFile = this.activeLeases.get(id);
    if (!lockFile) return;
    this.activeLeases.delete(id);
    await rm(lockFile, { force: true });
  }

  async delete(id: string): Promise<void> {
    if (this.activeLeases.has(id)) throw new PersonaLeaseError('Cannot delete a running Persona');
    const record = await this.get(id);
    const directory = join(this.personasDirectory, id);
    await rm(directory, { recursive: true, force: true });
    const lockFile = await this.lockFileFor(record.profileDir);
    await rm(lockFile, { force: true });
  }

  active(id: string): boolean { return this.activeLeases.has(id); }

  close(): void {
    for (const lockFile of this.activeLeases.values()) void rm(lockFile, { force: true });
    this.activeLeases.clear();
  }

  profileDirOwner(profileDir: string): string { return profileDirectoryOwner(resolve(profileDir)); }
}

export { PersonaValidationError };
