import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { acquireManagerLock } from './manager-lock.js';
import { BinaryIntegrityError, requirePlainDirectory, requirePlainFile, sha256File, verifyEd25519 } from './signed-binary.js';

export interface BundleTrust {
  publicKeyPem: string;
  purpose: 'development' | 'release';
}

export interface BundleRelease {
  version: string;
  executable: string;
  provenance: { purpose: BundleTrust['purpose'] } & (
    | { source: 'external' }
    | { source: 'mybrowser'; upstreamRevision: string; patchVersion: string; buildRecord: string }
  );
}

interface BundleFile { path: string; sha256: string; bytes: number; executable: boolean }
export interface SignedBundleManifest extends BundleRelease {
  schemaVersion: 2;
  platform: string;
  arch: string;
  files: BundleFile[];
}

export interface VerifiedBundle {
  manifest: SignedBundleManifest;
  executablePath: string;
  integrity: 'verified';
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BinaryIntegrityError(message);
}

function checkVersion(version: unknown): asserts version is string {
  check(typeof version === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(version) && !version.endsWith('.'), 'Invalid version');
}

// Use one portable interpretation on Linux and Windows, including device names and ADS.
function checkPath(path: unknown): asserts path is string {
  check(typeof path === 'string' && path.length <= 1024 && path.split('/').every(part =>
    /^[A-Za-z0-9_@+(). -]{1,255}$/.test(part) && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part)), 'Unsafe bundle path');
}

function validate(manifest: SignedBundleManifest, purpose: BundleTrust['purpose']): void {
  check(manifest?.schemaVersion === 2 && manifest.platform === process.platform && manifest.arch === process.arch,
    'Bundle platform, architecture or schema mismatch');
  checkVersion(manifest.version);
  const p = manifest.provenance;
  check((purpose === 'development' || purpose === 'release') && p?.purpose === purpose, 'Signing purpose mismatch');
  check(p.source === 'external' || p.source === 'mybrowser', 'Invalid binary source');
  check(Array.isArray(manifest.files) && manifest.files.length > 0, 'Missing bundle files');
  const paths = new Set<string>();
  const folded = new Set<string>();
  for (const file of manifest.files) {
    checkPath(file?.path);
    check(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && typeof file.executable === 'boolean'
      && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256), 'Invalid file metadata');
    check(!folded.has(file.path.toLowerCase()), 'Duplicate filename');
    folded.add(file.path.toLowerCase());
    paths.add(file.path);
  }
  const binary = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  check(manifest.executable === binary && manifest.files.some(f => f.path === binary && f.executable && f.bytes > 0),
    'Missing executable');
  check(paths.has('icudtl.dat') && paths.has('resources.pak') && manifest.files.some(f => /^locales\/[^/]+\.pak$/.test(f.path))
    && (process.platform !== 'win32' || paths.has('chrome.dll')), 'Incomplete Chromium runtime');
  if (p.source === 'mybrowser') {
    checkPath(p.buildRecord);
    check(typeof p.patchVersion === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/.test(p.patchVersion) && !p.patchVersion.endsWith('.'),
      'Invalid version');
    check(typeof p.upstreamRevision === 'string' && /^[0-9a-f]{40}$/.test(p.upstreamRevision)
      && paths.has(p.buildRecord), 'Missing build evidence');
  }
}

async function readMetadata(path: string, limit: number): Promise<Buffer> {
  await requirePlainFile(path);
  check((await lstat(path)).size <= limit, 'Metadata too large');
  return readFile(path);
}

async function checkRecord(root: string, manifest: SignedBundleManifest): Promise<void> {
  const p = manifest.provenance;
  if (p.source !== 'mybrowser') return;
  const record = JSON.parse((await readMetadata(join(root, p.buildRecord), 1024 * 1024)).toString('utf8'));
  const binary = manifest.files.find(f => f.path === manifest.executable)!;
  check(record?.revision === p.upstreamRevision && record.patchVersion === p.patchVersion
    && typeof record.sha256 === 'string' && record.sha256.toLowerCase() === binary.sha256, 'Build record mismatch');
}

// Walk the actual tree even during verification. Extra DLLs can change what the loader runs.
async function inventory(root: string, expected?: BundleFile[]): Promise<BundleFile[]> {
  await requirePlainDirectory(root);
  const entries = new Map(expected?.map(file => [file.path, file]));
  const files: BundleFile[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    const names = (await readdir(directory)).sort();
    check(names.length, 'Empty bundle directory');
    const folded = new Set<string>();
    for (const name of names) {
      const path = prefix + name;
      checkPath(path);
      check(!folded.has(name.toLowerCase()), 'Conflicting filenames');
      folded.add(name.toLowerCase());
      const absolute = join(directory, name);
      const info = await lstat(absolute);
      check(!info.isSymbolicLink(), 'Link or junction in bundle');
      if (info.isDirectory()) {
        await walk(absolute, path + '/');
        continue;
      }
      check(info.isFile() && info.nlink === 1, 'Not a single regular file');
      const executable = process.platform === 'win32' ? /\.exe$/i.test(name) : !!(info.mode & 0o100);
      const entry = entries.get(path);
      if (expected) check(entry && entry.bytes === info.size && executable === entry.executable, 'Unexpected or modified file ' + path);
      const sha256 = await sha256File(absolute);
      if (entry) check(sha256 === entry.sha256, 'SHA-256 mismatch for ' + path);
      files.push({ path, bytes: info.size, executable, sha256 });
    }
  }
  await walk(root, '');
  if (expected) check(files.length === expected.length, 'Missing bundle files');
  return files;
}

/** Sign the exact serialized bytes separately. Keep both metadata files outside the source directory. */
export async function createBundleManifest(sourceDirectory: string, release: BundleRelease): Promise<SignedBundleManifest> {
  const root = resolve(sourceDirectory);
  const manifest: SignedBundleManifest = { ...release, schemaVersion: 2, platform: process.platform, arch: process.arch,
    files: await inventory(root) };
  validate(manifest, release.provenance.purpose);
  await checkRecord(root, manifest);
  return manifest;
}

interface Selection { active: string; previous: string | null }

const queues = new Map<string, Promise<void>>();

export class SignedBundleManager {
  readonly root: string;
  private readonly trust: BundleTrust;
  constructor(root: string, trust: BundleTrust) {
    this.root = resolve(root);
    this.trust = { ...trust };
  }

  private directory(version: string): string {
    checkVersion(version);
    return join(this.root, 'v-' + version.toLowerCase());
  }

  // Queue concurrent launches in this process. The OS releases the cross-process lock on exit.
  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    await requirePlainDirectory(this.root, true);
    const root = await realpath(this.root);
    const key = 'bundle:' + (process.platform === 'win32' ? root.toLowerCase() : root);
    const previous = queues.get(key);
    let next!: () => void;
    const pending = new Promise<void>(resolve => { next = resolve; });
    queues.set(key, pending);
    await previous;
    try {
      const unlock = await acquireManagerLock(key, 'Bundle manager is busy');
      try { return await operation(); }
      finally { await unlock(); }
    } finally {
      if (queues.get(key) === pending) queues.delete(key);
      next();
    }
  }

  private async metadata(manifestPath: string, signaturePath: string) {
    const bytes = await readMetadata(manifestPath, 16 * 1024 * 1024);
    const signature = (await readMetadata(signaturePath, 256)).toString('utf8').trim();
    verifyEd25519(bytes, signature, this.trust.publicKeyPem);
    const manifest: SignedBundleManifest = JSON.parse(bytes.toString('utf8'));
    validate(manifest, this.trust.purpose);
    return { bytes, signature, manifest };
  }

  private async inspect(directory: string, version?: string): Promise<VerifiedBundle> {
    await requirePlainDirectory(directory);
    check((await readdir(directory)).sort().join('/') === 'manifest.json/manifest.sig/payload', 'Unexpected version directory contents');
    const { manifest } = await this.metadata(join(directory, 'manifest.json'), join(directory, 'manifest.sig'));
    check(version ? manifest.version === version : this.directory(manifest.version) === directory, 'Installed version mismatch');
    const root = join(directory, 'payload');
    await inventory(root, manifest.files);
    await checkRecord(root, manifest);
    return { manifest, executablePath: join(root, manifest.executable), integrity: 'verified' };
  }

  async installLocal(sourceDirectory: string, manifestPath: string, signaturePath: string): Promise<VerifiedBundle> {
    const source = resolve(sourceDirectory);
    check(!(this.root + sep).toLowerCase().startsWith((source + sep).toLowerCase()), 'Installation root inside source');
    const { bytes, signature, manifest } = await this.metadata(manifestPath, signaturePath);
    await inventory(source, manifest.files);
    const destination = this.directory(manifest.version);
    return this.locked(async () => {
      check(!(await readdir(this.root)).some(name => name.toLowerCase() === 'v-' + manifest.version.toLowerCase()),
        'Version is already installed');
      const stage = await mkdtemp(join(this.root, '.install-'));
      try {
        const payload = join(stage, 'payload');
        for (const file of manifest.files) {
          const from = join(source, file.path);
          const to = join(payload, file.path);
          await requirePlainFile(from);
          await requirePlainDirectory(dirname(to), true);
          await copyFile(from, to, constants.COPYFILE_EXCL);
          if (process.platform !== 'win32') await chmod(to, file.executable ? 0o700 : 0o600);
        }
        await writeFile(join(stage, 'manifest.json'), bytes, { flag: 'wx' });
        await writeFile(join(stage, 'manifest.sig'), signature, { flag: 'wx' });
        const verified = await this.inspect(stage, manifest.version);
        await rename(stage, destination);
        return { ...verified, executablePath: join(destination, 'payload', manifest.executable) };
      } catch (error) {
        await rm(stage, { recursive: true, force: true });
        throw error;
      }
    });
  }

  async verify(version: string): Promise<VerifiedBundle> {
    return this.inspect(this.directory(version), version);
  }

  async list(): Promise<VerifiedBundle[]> {
    const installed: VerifiedBundle[] = [];
    try { await requirePlainDirectory(this.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    for (const name of (await readdir(this.root)).sort()) {
      if (name.startsWith('v-')) installed.push(await this.inspect(join(this.root, name)));
    }
    return installed;
  }

  /** A damaged inactive version must not hide other installs or block fallback. */
  async listDetailed(): Promise<Array<{ version: string; bundle?: VerifiedBundle; error?: string }>> {
    const installed: Array<{ version: string; bundle?: VerifiedBundle; error?: string }> = [];
    try { await requirePlainDirectory(this.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    for (const name of (await readdir(this.root)).sort()) {
      if (!name.startsWith('v-')) continue;
      const version = name.slice(2);
      try { installed.push({ version, bundle: await this.inspect(join(this.root, name)) }); }
      catch (error) {
        installed.push({ version, error: error instanceof BinaryIntegrityError ? error.message : 'Bundle verification failed' });
      }
    }
    return installed;
  }

  private async selection(): Promise<Selection | null> {
    let data: Buffer;
    try { data = await readMetadata(join(this.root, 'selection.json'), 1024); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const value = JSON.parse(data.toString('utf8'));
    checkVersion(value?.active);
    if (value.previous !== null) checkVersion(value.previous);
    return value;
  }

  async active(): Promise<VerifiedBundle | null> {
    const state = await this.selection();
    return state && this.verify(state.active);
  }

  private async select(version: string, state: Selection | null): Promise<VerifiedBundle> {
    const verified = await this.verify(version);
    if (state?.active === version) return verified;
    const temp = join(this.root, '.selection-' + randomUUID());
    try {
      await writeFile(temp, JSON.stringify({ active: version, previous: state?.active ?? null }), { flag: 'wx', mode: 0o600 });
      await rename(temp, join(this.root, 'selection.json'));
    } finally { await rm(temp, { force: true }); }
    return verified;
  }

  async activate(version: string): Promise<VerifiedBundle> {
    return this.locked(async () => this.select(version, await this.selection()));
  }

  async rollback(): Promise<VerifiedBundle> {
    return this.locked(async () => {
      const state = await this.selection();
      check(state?.previous, 'No previous version');
      return this.select(state.previous, state);
    });
  }

  /** Keep this lease until the owned browser process has closed, including on launch failure. */
  async acquire(version?: string): Promise<VerifiedBundle & { release(): Promise<void> }> {
    return this.locked(async () => {
      const verified = version === undefined ? await this.active() : await this.verify(version);
      check(verified, 'No active bundle');
      const lease = join(this.root, '.lease-' + verified.manifest.version.toLowerCase() + '-' + randomUUID());
      await writeFile(lease, String(process.pid), { flag: 'wx', mode: 0o600 });
      return { ...verified, release: async () => { await requirePlainDirectory(this.root); await rm(lease, { force: true }); } };
    });
  }

  async remove(version: string): Promise<void> {
    const directory = this.directory(version);
    await this.locked(async () => {
      const state = await this.selection();
      check(![state?.active, state?.previous].some(v => v?.toLowerCase() === version.toLowerCase()), 'Protected version');
      const leasePrefix = '.lease-' + version.toLowerCase() + '-';
      check(!(await readdir(this.root)).some(name => name.startsWith(leasePrefix) && name.length === leasePrefix.length + 36), 'Version in use');
      await this.verify(version);
      const retired = join(this.root, '.retired-' + randomUUID());
      await rename(directory, retired);
      await rm(retired, { recursive: true });
    });
  }
}
