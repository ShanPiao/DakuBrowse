#!/usr/bin/env node
/**
 * Sign a Chromium archive returned by cloud-build-release.sh on a trusted host.
 *
 * The private key is read only by the local mybrowser-bundle process. This
 * script verifies the archive checksum (when supplied), extracts the payload
 * outside the payload tree, creates the manifest and produces the detached
 * Ed25519 signature.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    archive: { type: 'string' },
    payload: { type: 'string' },
    checksum: { type: 'string' },
    work: { type: 'string', default: './signed-bundle-work' },
    version: { type: 'string' },
    revision: { type: 'string' },
    key: { type: 'string' },
    'public-key': { type: 'string' },
    manifest: { type: 'string' },
    signature: { type: 'string' }
  }
});
const required = ['version', 'revision', 'key', 'public-key'];
for (const name of required) {
  if (!values[name]) throw new Error(`--${name} is required`);
}
if (!values.archive && !values.payload) throw new Error('--archive or --payload is required');

const work = resolve(values.work);
const payload = values.payload ? resolve(values.payload) : (values.archive ? work : join(work, 'payload'));
const metadata = resolve(join(payload, '..', 'bundle-meta'));
const manifest = resolve(values.manifest ?? join(metadata, 'manifest.json'));
const signature = resolve(values.signature ?? join(metadata, 'manifest.sig'));
const key = resolve(values.key);
const publicKey = resolve(values['public-key']);
const cli = resolve('packages/typescript-sdk/dist/bundle-cli.js');

function sha256(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolveHash(hash.digest('hex')));
  });
}

if (values.archive) {
  const archive = resolve(values.archive);
  if (values.checksum) {
    const expected = (await readFile(resolve(values.checksum), 'utf8')).trim().split(/\s+/)[0];
    const actual = await sha256(archive);
    if (!expected || expected.toLowerCase() !== actual) throw new Error('Archive SHA-256 does not match checksum file');
    console.log(`verified archive: ${actual}`);
  }
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  execFileSync('tar', ['-xf', archive, '-C', work], { stdio: 'inherit' });
  if (!values.payload) {
    // The cloud archive is rooted at the payload directory.
    const manifestPath = join(work, 'build-record.json');
    await readFile(manifestPath).catch(() => { throw new Error('Archive has no root build-record.json'); });
  }
}

const run = (args, env = {}) => execFileSync(process.execPath, [cli, ...args], {
  stdio: 'inherit',
  env: { ...process.env, ...env }
});
run(['manifest', payload, manifest, values.version, 'release', 'mybrowser',
  'build-record.json', values.revision, 'MB-0002']);
mkdir(dirname(signature), { recursive: true });
run(['sign', payload, manifest, signature, key], {
  MYBROWSER_BUNDLE_KEY: publicKey,
  MYBROWSER_BUNDLE_PURPOSE: 'release'
});
console.log(JSON.stringify({ manifest, signature, payload, archive: values.archive ? basename(values.archive) : null }, null, 2));
