/** Opt-in: temporarily copies the installed standard Chromium distribution. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { BrowserManager, createBundleManifest, SignedBundleManager } from '../src/index.js';

const staging = await mkdtemp(join(tmpdir(), 'mybrowser-standard-bundle-'));
try {
  const executable = chromium.executablePath();
  const source = dirname(executable);
  const manifest = await createBundleManifest(source, { version: 'standard-smoke', executable: basename(executable),
    provenance: { source: 'external', purpose: 'development' } });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const manager = new SignedBundleManager(join(staging, 'store'), { purpose: 'development', publicKeyPem });
  process.env.MYBROWSER_BUNDLE_ROOT = manager.root;
  process.env.MYBROWSER_BUNDLE_KEY = join(staging, 'trusted-public.pem');
  process.env.MYBROWSER_BUNDLE_PURPOSE = 'development';
  await writeFile(process.env.MYBROWSER_BUNDLE_KEY, publicKeyPem);
  const bytes = Buffer.from(JSON.stringify(manifest));
  const json = join(staging, 'manifest.json');
  const signature = join(staging, 'manifest.sig');
  await writeFile(json, bytes);
  await writeFile(signature, sign(null, bytes, privateKey).toString('base64'));
  await manager.installLocal(source, json, signature);
  const installed = await manager.activate(manifest.version);
  assert.notEqual(installed.executablePath, executable);
  const browsers = new BrowserManager();
  const leases = async () => (await readdir(manager.root)).filter(name => name.startsWith('.lease-'));
  let version: string;
  try {
    await assert.rejects(browsers.launch({ executablePath: executable }), /cannot override/);
    const browser = await browsers.launch({ headless: true });
    try {
      version = browser.info().version;
      assert.equal(browser.info().source, 'external-chromium');
      assert.equal(browser.info().integrity, 'verified');
      assert.equal(browser.info().bundleVersion, manifest.version);
      assert.equal((await leases()).length, 1);
      const page = await browser.newPage();
      await page.goto('chrome://version');
      const command = await page.locator('#command_line').innerText();
      assert.match(command, /--site-per-process\b/);
      assert.doesNotMatch(command, /--no-sandbox\b|--disable-site-isolation-trials\b|--disable-features=\S*(?:IsolateOrigins|site-per-process)/i);
      assert.equal(await page.locator('#executable_path').innerText(), installed.executablePath);
      await page.goto('about:blank');
      await page.setContent('<title>Bundle smoke</title><p>Hello</p>');
      assert.equal(await page.evaluate(() => document.title), 'Bundle smoke');
      assert.equal((await page.screenshot()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    } finally { await browser.close(); }
    assert.deepEqual(await leases(), []);
    assert.deepEqual((await manager.active())?.manifest, manifest);

    // Simulate a developer signing incorrect provenance for the isolated copy.
    // Even a valid signature and matching digest must not turn stock Chromium into MyBrowser.
    const payload = dirname(installed.executablePath);
    const revision = 'a'.repeat(40);
    const buildRecord = 'test-build.json';
    const patchVersion = 'smoke';
    await writeFile(join(payload, buildRecord), JSON.stringify({ revision, patchVersion,
      sha256: manifest.files.find(f => f.path === manifest.executable)!.sha256 }));
    const mislabeled = await createBundleManifest(payload, {
      version: manifest.version, executable: manifest.executable,
      provenance: { source: 'mybrowser', upstreamRevision: revision, patchVersion, buildRecord, purpose: 'development' }
    });
    const evidence = Buffer.from(JSON.stringify(mislabeled));
    await writeFile(join(dirname(payload), 'manifest.json'), evidence);
    await writeFile(join(dirname(payload), 'manifest.sig'), sign(null, evidence, privateKey).toString('base64'));
    assert.equal((await manager.active())?.manifest.provenance.source, 'mybrowser');
    await assert.rejects(browsers.launch(), /mybrowser-build|build identity/i);
    assert.deepEqual(await leases(), []);
    assert.equal(browsers.list().length, 0);
  } finally { await browsers.close(); }
  console.log('BUNDLE_SMOKE_PASS', JSON.stringify({ version, files: manifest.files.length,
    bytes: manifest.files.reduce((sum, item) => sum + item.bytes, 0), source: manifest.provenance.source }));
} finally {
  await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
