import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

export interface SignedBinaryManifest {
  schemaVersion: 1;
  version: string;
  platform: string;
  arch: string;
  fileName: string;
  sha256: string;
}

export class BinaryIntegrityError extends Error { readonly name = 'BinaryIntegrityError'; }

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function validateManifest(value: unknown): SignedBinaryManifest {
  if (!value || typeof value !== 'object') throw new BinaryIntegrityError('Invalid manifest');
  const m = value as Record<string, unknown>;
  if (m.schemaVersion !== 1 || typeof m.version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(m.version)
      || m.platform !== process.platform || m.arch !== process.arch
      || typeof m.fileName !== 'string' || basename(m.fileName) !== m.fileName || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(m.fileName)
      || typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256)) {
    throw new BinaryIntegrityError('Manifest has invalid version, platform, path, or digest');
  }
  return m as unknown as SignedBinaryManifest;
}

// Check ancestors before creating a child so a junction cannot redirect mkdir.
export async function requirePlainDirectory(path: string, create = false): Promise<void> {
  const current = resolve(path);
  const parent = dirname(current);
  if (parent !== current) await requirePlainDirectory(parent, create);
  let info;
  try { info = await lstat(current); }
  catch (error) {
    if (!create || parent === current || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try { await mkdir(current, { mode: 0o700 }); }
    catch (createError) { if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError; }
    info = await lstat(current);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new BinaryIntegrityError(`Not a plain directory: ${current}`);
}

export async function requirePlainFile(path: string): Promise<void> {
  await requirePlainDirectory(dirname(resolve(path)));
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1) throw new BinaryIntegrityError(`Not a plain file: ${path}`);
}

export function verifyEd25519(bytes: Buffer, signature: string, publicKeyPem: string): void {
  const key = createPublicKey(publicKeyPem);
  const decoded = Buffer.from(signature, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || decoded.length !== 64 || decoded.toString('base64') !== signature
      || !verify(null, bytes, key, decoded)) {
    throw new BinaryIntegrityError('Manifest signature verification failed');
  }
}

/** Installs one signed local release; the public key must come from a separately trusted channel. */
export class SignedBinaryManager {
  constructor(readonly root: string, readonly trustedPublicKeyPem: string) {}

  async installLocal(sourceDirectory: string, manifestPath: string, signaturePath: string): Promise<string> {
    const root = resolve(this.root);
    const source = resolve(sourceDirectory);
    await requirePlainDirectory(root, true);
    await requirePlainDirectory(source);
    await requirePlainFile(manifestPath);
    await requirePlainFile(signaturePath);
    const manifestBytes = await readFile(manifestPath);
    const signature = (await readFile(signaturePath, 'utf8')).trim();
    verifyEd25519(manifestBytes, signature, this.trustedPublicKeyPem);
    const manifest = validateManifest(JSON.parse(manifestBytes.toString('utf8')));
    const sourceFile = join(source, manifest.fileName);
    await requirePlainFile(sourceFile);
    if (await sha256File(sourceFile) !== manifest.sha256) throw new BinaryIntegrityError('Binary SHA-256 mismatch');
    const destination = join(root, manifest.version);
    if (await lstat(destination).then(() => true, () => false)) throw new BinaryIntegrityError('Version is already installed');
    const staging = join(root, `.install-${randomUUID()}`);
    try {
      await mkdir(staging);
      await copyFile(sourceFile, join(staging, manifest.fileName));
      if (await sha256File(join(staging, manifest.fileName)) !== manifest.sha256) throw new BinaryIntegrityError('Copied binary SHA-256 mismatch');
      await writeFile(join(staging, 'manifest.json'), manifestBytes);
      await writeFile(join(staging, 'manifest.sig'), signature);
      await rename(staging, destination);
      return join(destination, manifest.fileName);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async activate(version: string): Promise<string> {
    const executable = await this.resolveVersion(version);
    const temp = join(resolve(this.root), `.active-${randomUUID()}.json`);
    await writeFile(temp, JSON.stringify({ version }), 'utf8');
    await rename(temp, join(resolve(this.root), 'active.json'));
    return executable;
  }

  private async resolveVersion(version: string): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(version)) throw new BinaryIntegrityError('Invalid version');
    const directory = join(resolve(this.root), version);
    await requirePlainDirectory(directory);
    const manifestPath = join(directory, 'manifest.json');
    const signaturePath = join(directory, 'manifest.sig');
    await requirePlainFile(manifestPath);
    await requirePlainFile(signaturePath);
    const bytes = await readFile(manifestPath);
    const signature = (await readFile(signaturePath, 'utf8')).trim();
    verifyEd25519(bytes, signature, this.trustedPublicKeyPem);
    const manifest = validateManifest(JSON.parse(bytes.toString('utf8')));
    if (manifest.version !== version) throw new BinaryIntegrityError('Installed version mismatch');
    const executable = join(directory, manifest.fileName);
    await requirePlainFile(executable);
    if (await sha256File(executable) !== manifest.sha256) throw new BinaryIntegrityError('Installed binary SHA-256 mismatch');
    return executable;
  }

  async active(): Promise<string | null> {
    let text: string;
    try {
      const pointer = join(resolve(this.root), 'active.json');
      await requirePlainFile(pointer);
      text = await readFile(pointer, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const value = JSON.parse(text) as { version: string };
    return this.resolveVersion(value.version);
  }
}
