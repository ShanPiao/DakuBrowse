import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  normalizeEnvironment, normalizeStealthConfig, publicStealthInfo,
  type BrowserEnvironmentConfig, type ProfileInfo, type StealthConfigInput, type StealthInfo
} from '../index.js';
import { serviceDirectory } from '../manager-client.js';

export const profileIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface ProfileRecord {
  info: ProfileInfo;
  stealthInput?: StealthConfigInput;
}

export function configureProfileRoot(): string {
  const configured = process.env.MYBROWSER_PROFILES_DIR;
  if (configured === undefined) return join(serviceDirectory, 'profiles');
  if (!isAbsolute(configured)) throw new Error('MYBROWSER_PROFILES_DIR must be an absolute path');
  return resolve(configured);
}

export async function prepareProfileRoot(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe profile storage directory');
  return realpath(root);
}

function normalizeProfileName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Profile name must be a string');
  const name = value.trim();
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Profile name must be 1..80 printable characters');
  return name;
}

export function profileDirectory(root: string, id: string): string {
  if (!profileIdPattern.test(id)) throw new Error('Invalid profile ID');
  return join(root, id);
}

export async function readProfile(root: string, id: string): Promise<ProfileRecord> {
  const directory = profileDirectory(root, id);
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Unsafe profile directory');
  const file = join(directory, 'profile.json');
  const fileInfo = await lstat(file);
  if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > 8192) throw new Error('Unsafe profile record');
  const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  if (!record || record.schema !== 1 || record.id !== id || typeof record.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(record.createdAt))) throw new Error('Invalid profile record');
  const environment = normalizeEnvironment(record.environment as BrowserEnvironmentConfig);
  let stealthInput: StealthConfigInput | undefined;
  let stealth: StealthInfo | undefined;
  if (record.stealth !== undefined) {
    stealthInput = record.stealth as StealthConfigInput;
    const normalized = normalizeStealthConfig(stealthInput, environment);
    if (normalized) stealth = publicStealthInfo(normalized);
  }
  return {
    info: {
      id,
      name: normalizeProfileName(record.name),
      createdAt: record.createdAt,
      environment,
      ...(stealth ? { stealth } : {})
    },
    ...(stealthInput ? { stealthInput } : {})
  };
}

export async function createProfile(root: string, nameInput: unknown, environmentInput: unknown, stealthInput?: unknown): Promise<ProfileInfo> {
  const name = normalizeProfileName(nameInput);
  const environment = normalizeEnvironment((environmentInput ?? {}) as BrowserEnvironmentConfig);
  let storedStealth: Record<string, unknown> | undefined;
  let publicStealth: StealthInfo | undefined;
  if (stealthInput !== undefined) {
    if (typeof stealthInput !== 'object' || stealthInput === null || Array.isArray(stealthInput)) throw new Error('stealth must be an object');
    const normalized = normalizeStealthConfig(stealthInput, environment);
    if (normalized) {
      storedStealth = { ...(stealthInput as Record<string, unknown>), seed: normalized.seed };
      publicStealth = publicStealthInfo(normalized);
    }
  }
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const temporary = join(root, `.${id}.tmp`);
  const destination = join(root, id);
  await mkdir(temporary, { mode: 0o700 });
  try {
    await mkdir(join(temporary, 'state'), { mode: 0o700 });
    await writeFile(join(temporary, 'profile.json'), JSON.stringify({
      schema: 1, id, name, createdAt, environment, ...(storedStealth ? { stealth: storedStealth } : {})
    }, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  return { id, name, createdAt, environment, ...(publicStealth ? { stealth: publicStealth } : {}) };
}

export async function listProfiles(root: string): Promise<ProfileInfo[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const ids = entries.filter(entry => entry.isDirectory() && profileIdPattern.test(entry.name)).map(entry => entry.name);
  const profiles = await Promise.all(ids.map(async id => (await readProfile(root, id)).info));
  return profiles.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}
