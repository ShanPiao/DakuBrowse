#!/usr/bin/env node
// Install a staged Linux Chromium distribution as a development-signed bundle
// for the WSL2 manager bridge. Run with the WSL project Node runtime.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function option(argv, name, fallback) {
  const index = argv.indexOf('--' + name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error('Missing value for --' + name);
  return value;
}

const distributionInput = option(process.argv, 'distribution');
if (!distributionInput) {
  console.error('Usage: wsl-install-bundle.mjs --distribution <staged-bundle> [--root /work/mybrowser-runtime] [--version 0.1.0-mb0001] [--sdk /work/sdk-runtime/typescript-sdk]');
  process.exit(2);
}
const distribution = await realpath(resolve(distributionInput));
const rootInput = resolve(option(process.argv, 'root', '/mybrowser/mybrowser-runtime'));
const version = option(process.argv, 'version', '0.1.0-mb0001');
const sdkRoot = await realpath(resolve(option(process.argv, 'sdk', '/mybrowser/sdk-runtime/typescript-sdk')));
const sdk = await import(pathToFileURL(join(sdkRoot, 'index.js')).href);
const { SignedBundleManager, createBundleManifest } = sdk;

const root = await realpath(rootInput).catch(async () => {
  await mkdir(rootInput, { recursive: true, mode: 0o700 });
  return realpath(rootInput);
});
const bundleRoot = join(root, 'bundles');
const metadata = join(root, 'metadata');
const keyFile = join(root, 'development.key');
const publicKeyFile = join(root, 'development.pub');
await mkdir(bundleRoot, { recursive: true, mode: 0o700 });
await mkdir(metadata, { recursive: true, mode: 0o700 });

let privateKey;
let publicKeyPem;
if (existsSync(keyFile)) {
  privateKey = createPrivateKey(await readFile(keyFile));
  publicKeyPem = await readFile(publicKeyFile, 'utf8');
} else {
  const pair = generateKeyPairSync('ed25519');
  privateKey = pair.privateKey;
  publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(publicKeyFile, publicKeyPem, { mode: 0o600 });
}
await chmod(keyFile, 0o600);
await chmod(publicKeyFile, 0o600);

const buildRecord = JSON.parse(await readFile(join(distribution, 'build-record.json'), 'utf8'));
for (const key of ['revision', 'patchVersion', 'sha256', 'runtimeSha256']) {
  if (typeof buildRecord[key] !== 'string' || !buildRecord[key]) throw new Error('Incomplete build record: ' + key);
}
const release = {
  version,
  executable: 'chrome',
  provenance: {
    source: 'mybrowser', purpose: 'development', buildRecord: 'build-record.json',
    upstreamRevision: buildRecord.revision, patchVersion: buildRecord.patchVersion
  }
};
const manifest = await createBundleManifest(distribution, release);
const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
const manifestFile = join(metadata, version + '.json');
const signatureFile = join(metadata, version + '.sig');
await writeFile(manifestFile, bytes, { mode: 0o600 });
await writeFile(signatureFile, sign(null, bytes, privateKey).toString('base64') + '\n', { mode: 0o600 });

const catalog = new SignedBundleManager(bundleRoot, { publicKeyPem, purpose: 'development' });
const active = await catalog.active().catch(() => null);
if (active?.manifest.version !== version) {
  await catalog.installLocal(distribution, manifestFile, signatureFile);
  await catalog.activate(version);
}
console.log(JSON.stringify({
  state: 'installed', version, bundleRoot, publicKeyFile, purpose: 'development',
  distribution, manifestFile
}));
