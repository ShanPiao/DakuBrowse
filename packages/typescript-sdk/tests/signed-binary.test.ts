import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryIntegrityError, SignedBinaryManager } from '../src/signed-binary.js';

test('signed local release verifies signature and digest before activation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-binary-test-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const source = join(directory, 'source');
  const root = join(directory, 'installed');
  await mkdir(source);
  const bytes = Buffer.from('fake executable for integrity test');
  const fileName = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  await writeFile(join(source, fileName), bytes);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, version: 'test-1', platform: process.platform,
    arch: process.arch, fileName, sha256: createHash('sha256').update(bytes).digest('hex') }));
  const manifestPath = join(directory, 'manifest.json');
  const signaturePath = join(directory, 'manifest.sig');
  await writeFile(manifestPath, manifest);
  await writeFile(signaturePath, sign(null, manifest, privateKey).toString('base64'));
  try {
    const manager = new SignedBinaryManager(root, publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const installed = await manager.installLocal(source, manifestPath, signaturePath);
    assert.deepEqual(await readFile(installed), bytes);
    assert.equal(await manager.activate('test-1'), installed);
    assert.equal(await manager.active(), installed);
    await writeFile(join(source, fileName), 'tampered');
    await assert.rejects(manager.installLocal(source, manifestPath, signaturePath), BinaryIntegrityError);
    await writeFile(join(root, 'test-1', 'manifest.json'), '{}');
    await assert.rejects(manager.active(), BinaryIntegrityError);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
