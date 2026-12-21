import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BinaryIntegrityError, sha256File } from '../src/signed-binary.js';
import { SignedBundleManager, createBundleManifest, type BundleRelease } from '../src/signed-bundle.js';

const executable = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
const release: BundleRelease = { version: 'v1', executable, provenance: { purpose: 'development', source: 'external' } };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'mybrowser-bundles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  const root = join(dir, 'installed');
  await mkdir(join(source, 'locales'), { recursive: true });
  for (const path of [executable, 'chrome.dll', 'resources.pak', 'icudtl.dat', 'locales/en-US.pak']) {
    await writeFile(join(source, path), path, { mode: path === executable ? 0o700 : 0o600 });
  }
  const manifestPath = join(dir, 'manifest.json');
  const signaturePath = join(dir, 'manifest.sig');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const trust = { publicKeyPem, purpose: 'development' } as const;
  const manager = new SignedBundleManager(root, trust);
  async function signed(value: unknown) {
    const bytes = Buffer.from(JSON.stringify(value));
    await writeFile(manifestPath, bytes);
    await writeFile(signaturePath, sign(null, bytes, privateKey).toString('base64'));
    return [source, manifestPath, signaturePath] as const;
  }
  async function install(version: string) {
    return manager.installLocal(...await signed(await createBundleManifest(source, { ...release, version })));
  }
  return { manager, install, source, root, signed, trust, dir };
}

test('switch and rollback reverify every file, cleanup protects active, fallback and leases', async t => {
  const { manager, install, root, trust } = await fixture(t);
  assert.equal(await manager.active(), null);
  const v1 = await install('v1');
  await manager.activate('v1');
  const lease = await manager.acquire();
  try {
    await install('v2');
    await manager.activate('v2');
    const v3 = await install('v3');
    assert.deepEqual((await manager.list()).map(b => b.manifest.version), ['v1', 'v2', 'v3']);
    const resources = join(dirname(v3.executablePath), 'resources.pak');
    await writeFile(resources, 'replacedFile!');
    await assert.rejects(manager.activate('v3'), BinaryIntegrityError);
    const damaged = await manager.listDetailed();
    assert.equal(damaged.length, 3);
    assert.equal(damaged[2].bundle, undefined);
    assert.match(damaged[2].error ?? '', /SHA-256|modified/);
    assert.equal((await manager.active())?.manifest.version, 'v2');
    await writeFile(resources, 'resources.pak');
    await manager.activate('v3');
    const other = new SignedBundleManager(root, trust);
    await assert.rejects(other.remove('v1'), /in use/);
    await assert.rejects(other.remove('V2'), /Protected/);
    await assert.rejects(other.remove('v3'), /Protected/);
    await writeFile(join(dirname(v3.executablePath), 'extra.dll'), 'extra');
    await assert.rejects(other.active(), BinaryIntegrityError);
    assert.equal((await other.rollback()).manifest.version, 'v2');
    await assert.rejects(other.rollback(), BinaryIntegrityError);
    assert.equal((await manager.active())?.manifest.version, 'v2');
    assert.equal(lease.executablePath, v1.executablePath);
  } finally { await lease.release(); }
  await manager.remove('v1');
  await assert.rejects(readFile(v1.executablePath), { code: 'ENOENT' });
});

test('rejects traversal, aliases, shadow files, wrong trust and modified signed metadata', async t => {
  const { manager, source, signed, trust, root } = await fixture(t);
  const manifest = await createBundleManifest(source, release);
  const args = await signed(manifest);
  const production = new SignedBundleManager(root, { ...trust, purpose: 'release' });
  await assert.rejects(production.installLocal(...args), /purpose/);
  await writeFile(args[1], JSON.stringify({ ...manifest, version: 'other' }));
  await assert.rejects(manager.installLocal(...args), /signature/);
  for (const path of ['../outside', 'd:/escape', 'a\\x.dll', 'COM1.txt', 'bad. ', 'a:x', 'CHROME.DLL']) {
    const files = [...manifest.files, { ...manifest.files[0], path }];
    await assert.rejects(manager.installLocal(...await signed({ ...manifest, files })), BinaryIntegrityError);
  }
  await writeFile(join(source, 'extra.dll'), 'unexpected');
  await assert.rejects(manager.installLocal(...await signed(manifest)), BinaryIntegrityError);
  await unlink(join(source, 'extra.dll'));
  const v1 = await manager.installLocal(...args);
  await manager.activate('v1');
  await writeFile(join(dirname(v1.executablePath), 'locales', 'en-US.pak'), 'locales/en-XX.pak');
  await assert.rejects(manager.acquire(), /SHA-256/);
  await writeFile(join(dirname(dirname(v1.executablePath)), 'manifest.json'), '{}');
  await assert.rejects(manager.active(), /signature/);
});

test('concurrent clients hold independent leases and cannot race cleanup', async t => {
  const { manager, source, root, trust, install } = await fixture(t);
  await install('v1');
  const other = new SignedBundleManager(root, trust);
  const [first, second] = await Promise.all([manager.acquire('v1'), other.acquire('v1')]);
  await first.release();
  await assert.rejects(manager.remove('v1'), /in use/);
  await second.release();
  await manager.remove('v1');
  assert.deepEqual(await other.list(), []);
  assert.equal((await createBundleManifest(source, release)).provenance.source, 'external');
});

test('rejects links, including a junction above a missing installation root, and missing runtime assets', async t => {
  const { manager, source, signed, trust, root, dir } = await fixture(t);
  const args = await signed(await createBundleManifest(source, release));
  const target = join(dir, 'elsewhere');
  await mkdir(target);
  const junction = join(source, 'other');
  await symlink(target, junction, 'junction');
  await assert.rejects(manager.installLocal(...args), BinaryIntegrityError);
  await unlink(junction);
  await link(join(source, 'resources.pak'), join(target, 'alias'));
  await assert.rejects(createBundleManifest(source, release), BinaryIntegrityError);
  await unlink(join(target, 'alias'));
  await symlink(target, root, 'junction');
  const redirected = new SignedBundleManager(join(root, 'nested'), trust);
  await assert.rejects(redirected.installLocal(...args), BinaryIntegrityError);
  assert.deepEqual(await readdir(target), []);
  await unlink(join(source, 'icudtl.dat'));
  await assert.rejects(createBundleManifest(source, release), /Incomplete/);
});

test('custom provenance must match the revision, patch and executable in the signed build record', async t => {
  const { manager, source, signed } = await fixture(t);
  const revision = 'a'.repeat(40);
  const provenance = { source: 'mybrowser', purpose: 'development', upstreamRevision: revision,
    patchVersion: 'MB-0001+MB-0002', buildRecord: 'build-record.json' } as const;
  const record = { revision, patchVersion: 'MB-0001+MB-0002', sha256: await sha256File(join(source, executable)) };
  const recordPath = join(source, provenance.buildRecord);
  await writeFile(recordPath, JSON.stringify({ ...record, revision: 'b'.repeat(40) }));
  await assert.rejects(createBundleManifest(source, { ...release, provenance }), /record mismatch/);
  const invalid = await createBundleManifest(source, release);
  await assert.rejects(manager.installLocal(...await signed({ ...invalid, provenance })), /record mismatch/);
  assert.deepEqual(await readdir(manager.root), []);
  await writeFile(recordPath, JSON.stringify(record));
  await manager.installLocal(...await signed(await createBundleManifest(source, { ...release, provenance })));
  assert.deepEqual((await manager.verify('v1')).manifest.provenance, provenance);
});
