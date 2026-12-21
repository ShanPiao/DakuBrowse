#!/usr/bin/env node
import { createPrivateKey, sign } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { BinaryIntegrityError, requirePlainDirectory, requirePlainFile, verifyEd25519 } from './signed-binary.js';
import { createBundleManifest, type BundleRelease, type SignedBundleManifest, type VerifiedBundle } from './signed-bundle.js';

const usage = `mybrowser-bundle
  manifest <source> <manifest.json> <version> <development|release> external
  manifest <source> <manifest.json> <version> <development|release> mybrowser <record-path> <revision> <patch-version>
  sign <source> <manifest.json> <manifest.sig> <absolute-private-key.pem>
  install <source> <manifest.json> <manifest.sig>
  list | active | rollback
  verify <version> | activate <version> | remove <version>
Set MYBROWSER_BUNDLE_KEY and MYBROWSER_BUNDLE_PURPOSE for signing.
Also set MYBROWSER_BUNDLE_ROOT for installation and management.`;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BinaryIntegrityError(message);
}

function release(version: string, purpose: string, source: string, extra: string[]): BundleRelease {
  check(purpose === 'development' || purpose === 'release', 'Invalid signing purpose');
  const executable = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  if (source === 'external' && !extra.length) return { version, executable, provenance: { source, purpose } };
  check(source === 'mybrowser' && extra.length === 3, usage);
  const [buildRecord, upstreamRevision, patchVersion] = extra;
  return { version, executable, provenance: { source, purpose, buildRecord, upstreamRevision, patchVersion } };
}

function summary({ manifest, executablePath, integrity }: VerifiedBundle) {
  const { version, platform, arch, provenance, files } = manifest;
  return { version, platform, arch, executablePath, integrity, provenance,
    files: files.length, bytes: files.reduce((n, file) => n + file.bytes, 0) };
}

async function manifestBytes(root: string, metadata: BundleRelease) {
  const value = await createBundleManifest(root, metadata);
  return Buffer.from(JSON.stringify(value, null, 2) + '\n');
}

async function outsidePayload(root: string, path: string) {
  await requirePlainDirectory(root);
  await requirePlainDirectory(dirname(path));
  const rel = relative(await realpath(root), await realpath(dirname(path)));
  check(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel), 'Keep keys and metadata outside the payload');
}

async function signOffline(root: string, json: string, signature: string, keyFile: string) {
  const { MYBROWSER_BUNDLE_KEY: publicKey, MYBROWSER_BUNDLE_PURPOSE: purpose } = process.env;
  check(publicKey && isAbsolute(publicKey) && isAbsolute(keyFile) && purpose, usage);
  await outsidePayload(root, signature);
  try {
    for (const path of [publicKey, keyFile, json]) {
      await outsidePayload(root, path);
      await requirePlainFile(path);
    }
  } catch { throw new BinaryIntegrityError('Check the key and manifest files. Keep them outside the payload.'); }
  for (let dir = dirname(keyFile); dirname(dir) !== dir; dir = dirname(dir)) {
    try { await lstat(join(dir, '.git')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    throw new BinaryIntegrityError('Use a private key outside Git');
  }
  check((await lstat(json)).size <= 16 * 1024 * 1024, 'Manifest too large');
  const bytes = await readFile(json);
  const manifest: SignedBundleManifest = JSON.parse(bytes.toString('utf8'));
  const p = manifest.provenance;
  check(p.purpose === purpose, 'Wrong signing purpose');
  const expected = release(manifest.version, purpose, p.source,
    p.source === 'mybrowser' ? [p.buildRecord, p.upstreamRevision, p.patchVersion] : []);
  check(bytes.equals(await manifestBytes(root, expected)), 'Manifest differs from payload or has been edited');

  const trusted = await readFile(publicKey, 'utf8');
  check(trusted.trimStart().startsWith('-----BEGIN PUBLIC KEY-----'), 'Expected an Ed25519 public key');
  const key = createPrivateKey(await readFile(keyFile));
  check(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 private key');
  const detached = sign(null, bytes, key).toString('base64');
  verifyEd25519(bytes, detached, trusted);
  await writeFile(signature, detached + '\n', { flag: 'wx' });
  return { signed: manifest.version, purpose };
}

async function main(command: string, args: string[]) {
  const [first, second, third, fourth, source, ...extra] = args;
  if (command === 'manifest') {
    check(args.length >= 5, usage);
    const metadata = release(third, fourth, source, extra);
    await outsidePayload(first, second);
    await writeFile(second, await manifestBytes(first, metadata), { flag: 'wx' });
    return { generated: metadata.version, purpose: metadata.provenance.purpose };
  }
  if (command === 'sign') {
    check(args.length === 4, usage);
    return signOffline(first, second, third, fourth);
  }
  const counts = new Map([['install', 3], ['list', 0], ['active', 0], ['rollback', 0],
    ['verify', 1], ['activate', 1], ['remove', 1]]);
  check(counts.get(command) === args.length, usage);
  const { configuredBundles } = await import('./runtime.js');
  const store = await configuredBundles();
  check(store, 'Bundle store is not configured. See mybrowser-bundle --help');
  switch (command) {
    case 'install': return summary(await store.installLocal(first, second, third));
    case 'list': return (await store.list()).map(summary);
    case 'active': {
      const active = await store.active();
      return active && summary(active);
    }
    case 'verify': return summary(await store.verify(first));
    case 'activate': return summary(await store.activate(first));
    case 'rollback': return summary(await store.rollback());
    case 'remove': await store.remove(first); return { removed: first };
  }
}

const [command, ...args] = process.argv.slice(2);
if (!command || command === '--help') console.log(usage);
else main(command, args).then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
  // Never print key paths, command arguments, parser excerpts or OpenSSL diagnostics.
  const message = error instanceof BinaryIntegrityError ? error.message : (error as NodeJS.ErrnoException).code;
  console.error(message || 'Bundle command failed. Check the inputs and trust configuration.');
  process.exitCode = 1;
});
