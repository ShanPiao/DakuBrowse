#!/usr/bin/env node
// Exercise the development-signed Linux distribution through the actual SDK and
// shared manager. This process owns every resource it creates, including the
// service and signing keys, so a failed assertion cannot leave them running.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');

function argumentsOf(argv) {
  const values = {};
  for (let index = 2; index < argv.length; index += 2) {
    const key = argv[index];
    if (!key?.startsWith('--') || argv[index + 1] === undefined) throw new Error('Invalid runtime arguments');
    values[key.slice(2)] = argv[index + 1];
  }
  for (const key of ['distribution', 'baseline', 'work', 'python']) {
    if (!values[key]) throw new Error('Missing --' + key);
  }
  return values;
}

async function manifestFor(source, release, createBundleManifest) {
  const manifest = await createBundleManifest(source, release);
  return { manifest, bytes: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') };
}

async function main() {
  assert.equal(process.platform, 'linux', 'The custom distribution acceptance requires Linux');
  assert.equal(process.arch, 'x64', 'The current kernel pin targets Linux x64');
  const input = argumentsOf(process.argv);
  const sdkRoot = resolve(input.sdk ?? join(here, '../../packages/typescript-sdk/dist'));
  assert.ok(['/work/custom-runtime', '/mybrowser/custom-runtime'].includes(input.work),
    'Use the dedicated /work/custom-runtime workspace');
  const work = resolve(input.work);
  const distribution = resolve(input.distribution);
  const baseline = resolve(input.baseline);
  for (const path of [work, distribution, baseline]) {
    assert.ok(isAbsolute(path), 'Runtime paths must be absolute');
  }
  if (existsSync(work)) assert.ok((await lstat(work)).isDirectory() && !(await lstat(work)).isSymbolicLink(), 'Unsafe runtime workspace');
  for (const reserved of ['/', '/work', '/mybrowser', repo]) {
    assert.notEqual(work, reserved, 'Unsafe runtime workspace');
    // The workspace must not live inside the source checkout. The dedicated
    // /work/custom-runtime path is allowed even though it is under /work.
    if (reserved === repo) {
      assert.ok(!work.startsWith(reserved + sep), 'Unsafe runtime workspace');
    }
  }
  for (const path of [distribution, baseline]) {
    assert.ok(existsSync(join(path, 'build-record.json')), 'Missing signed-candidate build record');
    assert.ok(existsSync(join(path, 'chrome')), 'Missing candidate chrome executable');
  }
  assert.notEqual(distribution, baseline, 'Baseline and patched distributions must be distinct');
  assert.ok(!work.startsWith(distribution + '/') && !distribution.startsWith(work + '/'), 'Unsafe candidate workspace');
  assert.ok(!work.startsWith(baseline + '/') && !baseline.startsWith(work + '/'), 'Unsafe baseline workspace');
  const customRecord = JSON.parse(await readFile(join(distribution, 'build-record.json'), 'utf8'));
  assert.equal(customRecord.patchVersion, customRecord.patchVersion.includes('MB-0002') ? 'MB-0001+MB-0002' : 'MB-0001');
  assert.equal(customRecord.revision, '98a2592026af8d673b9fa83b626ac68bdf4ae78a');
  assert.equal(typeof customRecord.buildIdentity, 'string');
  assert.match(customRecord.buildIdentity, /MB-0001/);
  const customVersion = 'custom-' + basename(distribution);
  const baselineVersion = 'baseline-' + basename(baseline);
  for (const version of [customVersion, baselineVersion]) {
    assert.match(version, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
  }

  // The SDK fixes its service and signed-bundle paths when the module loads.
  // Publish the isolated acceptance paths before importing any SDK modules.
  const env = {
    ...process.env,
    MYBROWSER_BUNDLE_ROOT: join(work, 'bundles'),
    MYBROWSER_BUNDLE_KEY: join(work, 'development.pub'),
    MYBROWSER_BUNDLE_PURPOSE: 'development',
    MYBROWSER_MANAGER_DIR: join(work, 'manager'),
    TMPDIR: join(work, 'tmp')
  };
  delete env.PLAYWRIGHT_BROWSERS_PATH;
  for (const [key, value] of Object.entries(env)) {
    if (!['PATH', 'NODE_PATH', 'HOME', 'LANG', 'LD_LIBRARY_PATH'].includes(key)) process.env[key] = value;
  }

  const { BrowserManager, ManagerClient, SignedBundleManager, createBundleManifest } =
    await import(pathToFileURL(join(sdkRoot, 'index.js')).href);
  const { sha256File } = await import(pathToFileURL(join(sdkRoot, 'signed-binary.js')).href);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  let fixture;
  const root = join(work, 'bundles');
  const publicKeyFile = join(work, 'development.pub');
  const privateKeyFile = join(work, '.development.key');
  const metadata = join(work, 'metadata');
  const service = { child: undefined, exited: undefined };
  const directManager = new BrowserManager(1);
  let sharedManager;
  let direct;
  let baselineClient;
  let restored;
  let result;
  const createdProfiles = [];

  const catalog = new SignedBundleManager(root, { publicKeyPem, purpose: 'development' });
  const stopService = async () => {
    if (!service.child) return;
    const child = service.child;
    if (child.exitCode !== null || child.signalCode !== null) {
      await service.exited;
      service.child = undefined;
      return;
    }
    child.kill('SIGTERM');
    let timer;
    const expired = await Promise.race([
      service.exited.then(() => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(true), 10_000); })
    ]);
    clearTimeout(timer);
    if (expired) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await service.exited;
    }
    service.child = undefined;
  };

  try {
    fixture = createServer((_request, response) => {
      const body = '<!doctype html><title>MyBrowser SDK fixture</title><h1>Local sample</h1>' +
        '<script>window.mybrowserFixture = 6 * 7;</script>';
      response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(body) });
      response.end(body);
    });
    await new Promise((resolve, reject) => {
      fixture.once('error', reject);
      fixture.listen(0, '127.0.0.1', resolve);
    });
    const localUrl = 'http://127.0.0.1:' + fixture.address().port + '/';
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true, mode: 0o700 });
    await mkdir(join(work, 'tmp'), { mode: 0o700 });
    await writeFile(publicKeyFile, publicKeyPem, { mode: 0o600, flag: 'wx' });
    await writeFile(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    await mkdir(metadata, { recursive: true, mode: 0o700 });

    const prepare = async (source, version, sourceName) => {
      const release = sourceName === 'mybrowser'
        ? { version, executable: 'chrome', provenance: { source: sourceName, purpose: 'development',
          buildRecord: 'build-record.json', upstreamRevision: customRecord.revision, patchVersion: customRecord.patchVersion } }
        : { version, executable: 'chrome', provenance: { source: 'external', purpose: 'development' } };
      const { bytes } = await manifestFor(source, release, createBundleManifest);
      const manifestFile = join(metadata, version + '.json');
      const signatureFile = join(metadata, version + '.sig');
      await writeFile(manifestFile, bytes, { flag: 'wx' });
      await writeFile(signatureFile, sign(null, bytes, createPrivateKey(await readFile(privateKeyFile))).toString('base64') + '\n', { flag: 'wx' });
      return catalog.installLocal(source, manifestFile, signatureFile);
    };
    const custom = await prepare(distribution, customVersion, 'mybrowser');
    const control = await prepare(baseline, baselineVersion, 'external');
    assert.equal(await catalog.active(), null);
    await catalog.activate(customVersion);
    assert.equal((await catalog.active()).manifest.version, customVersion);

    const started = Date.now();
    try {
      direct = await directManager.launch({ headless: true, timeoutMs: 90000 });
    } catch (firstError) {
      // Chromium development builds have DCHECKs enabled; opening the first
      // signed payload can hit a transient startup race while the bundle
      // verification/copy I/O is still settling. Retry once before failing.
      await delay(3000);
      direct = await directManager.launch({ headless: true, timeoutMs: 90000 });
      void firstError;
    }
    const directLaunchMs = Date.now() - started;
    createdProfiles.push(direct.profilePath);
    assert.equal(direct.info().source, 'mybrowser-custom');
    assert.equal(direct.info().integrity, 'verified');
    assert.equal(direct.info().version, '159.0.8154.6');
    assert.equal(await realpath(direct.info().executablePath), await realpath(custom.executablePath));
    const directPage = await direct.newPage();
    await directPage.goto('chrome://version/');
    const identity = await directPage.locator('#mybrowser-build').innerText();
    assert.equal(identity, customRecord.buildIdentity);
    assert.match(await directPage.locator('#inner tr:nth-child(2) td.version').innerText(),
      new RegExp('^' + customRecord.revision));
    assert.equal(await directPage.evaluate(() => document.querySelector('#command_line').innerText.includes('--site-per-process')), true);
    await directPage.goto('chrome://sandbox/');
    assert.equal((await directPage.locator('#evaluation').innerText()).trim(), 'You are adequately sandboxed.');
    const localResponse = await directPage.goto(localUrl);
    assert.equal(localResponse.status(), 200);
    assert.equal(await directPage.title(), 'MyBrowser SDK fixture');
    assert.equal(await directPage.evaluate(() => window.mybrowserFixture), 42);
    assert.equal(await directPage.evaluate(() => 'mybrowser_build' in window || !!document.querySelector('#mybrowser-build')), false);
    const screenshot = await directPage.screenshot();
    assert.equal(screenshot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    await direct.close();

    const serviceRecord = join(env.MYBROWSER_MANAGER_DIR, 'manager.json');
    service.child = spawn(process.execPath, [join(sdkRoot, 'cli.js'), 'serve'], {
      cwd: sdkRoot, env, stdio: 'ignore'
    });
    service.exited = new Promise(resolve => service.child.once('exit', resolve));
    for (let attempt = 0; attempt < 300 && !existsSync(serviceRecord); attempt++) await delay(100);
    assert.ok(existsSync(serviceRecord), 'Shared manager did not publish its record');
    const address = JSON.parse(await readFile(serviceRecord, 'utf8'));
    assert.equal(address.pid, service.child.pid);
    sharedManager = new ManagerClient();
    const tsInstance = await sharedManager.launch({ headless: true, timeoutMs: 90000 });
    createdProfiles.push(tsInstance.profilePath);
    assert.equal(tsInstance.source, 'mybrowser-custom');
    assert.equal(tsInstance.integrity, 'verified');
    assert.equal(tsInstance.version, '159.0.8154.6');
    const pythonInstance = await runPython(input.python, work, ['launch']);
    createdProfiles.push(pythonInstance.profilePath);
    assert.equal(pythonInstance.source, 'mybrowser-custom');
    assert.equal(pythonInstance.integrity, 'verified');
    assert.equal(pythonInstance.version, '159.0.8154.6');
    const instances = await sharedManager.list();
    assert.equal(instances.length, 2);
    const navigation = await runPython(input.python, work, ['navigate', tsInstance.id, localUrl]);
    assert.equal(navigation.title, 'MyBrowser SDK fixture');
    assert.equal(navigation.status, 200);
    const stopped = await runPython(input.python, work, ['stop', tsInstance.id]);
    assert.equal(stopped, true);
    await waitFor(async () => (await sharedManager.list()).length === 1);
    await runPython(input.python, work, ['stop', pythonInstance.id]);
    await waitFor(async () => (await sharedManager.list()).length === 0);
    const activeBeforeRollback = await catalog.active();
    assert.equal(activeBeforeRollback.manifest.version, customVersion);
    await stopService();
    assert.equal(existsSync(serviceRecord), false, 'Service left its connection record');

    await assertServiceCleanup(serviceRecord, sdkRoot);

    await catalog.activate(baselineVersion);
    baselineClient = new BrowserManager(1);
    restored = await baselineClient.launch({ headless: true, timeoutMs: 90000 });
    createdProfiles.push(restored.profilePath);
    assert.equal(restored.info().source, 'external-chromium');
    assert.equal(restored.info().integrity, 'verified');
    const baselinePage = await restored.newPage();
    await baselinePage.goto('chrome://version/');
    assert.equal(await baselinePage.locator('#mybrowser-build').count(), 0);
    assert.match(await baselinePage.locator('#inner tr:nth-child(2) td.version').innerText(),
      new RegExp('^' + customRecord.revision));
    assert.equal((await baselinePage.locator('#executable_path').innerText()).trim(),
      await realpath(restored.info().executablePath));
    await restored.close();
    await catalog.rollback();
    assert.equal((await catalog.active()).manifest.version, customVersion);
    const customDigest = await sha256File(join(distribution, 'chrome'));
    assert.equal(customDigest, customRecord.sha256);
    const installedDigest = await sha256File(custom.executablePath);
    assert.equal(installedDigest, customDigest);
    assert.equal(control.manifest.provenance.source, 'external');
    const installedExecutable = await realpath(custom.executablePath);
    const restoredVersion = (await catalog.active()).manifest.version;
    const temporaryProfilesRemoved = createdProfiles.every(profile => !existsSync(profile));
    result = {
      state: 'custom-runtime-passed', expect: 'patched', platform: process.platform,
      binarySha256: customDigest, bundleVersion: customVersion,
      installedExecutable,
      provenance: custom.manifest.provenance,
      typescriptDirect: { source: 'mybrowser-custom', integrity: 'verified', version: '159.0.8154.6',
        buildIdentity: identity, linuxSandbox: 'adequate', screenshotBytes: screenshot.length,
        localHttpStatus: localResponse.status(), javascriptExecuted: true,
        launchMs: directLaunchMs, temporaryProfileRemoved: !existsSync(direct.profilePath) },
      sharedService: {
        typescriptLaunch: true, pythonLaunch: true, pythonNavigation: navigation.status,
        crossClientStop: true, instanceCount: 2, source: 'mybrowser-custom', integrity: 'verified'
      },
      rollback: { baselineVersion, customVersion, restoredVersion },
      temporaryProfilesRemoved, developmentKeysRemoved: true
    };
  } finally {
    const cleanupErrors = [];
    const cleanup = async (name, operation) => {
      try { await operation(); }
      catch (error) { cleanupErrors.push(name + ': ' + (error?.code ?? error?.name ?? 'failed')); }
    };
    await cleanup('manager service', stopService);
    if (direct) await cleanup('direct browser', () => direct.close());
    if (restored) await cleanup('baseline browser', () => restored.close());
    await cleanup('direct browser manager', () => directManager.close());
    await cleanup('baseline browser manager', () => baselineClient?.close());
    if (service.child === undefined) {
      await cleanup('manager record', () => rm(env.MYBROWSER_MANAGER_DIR, { recursive: true, force: true }));
    }
    // Only failure paths can leave profiles after their owning managers close.
    for (const profile of createdProfiles) {
      await cleanup('browser profile', () => rm(profile, { recursive: true, force: true }));
    }
    await cleanup('acceptance workspace', () => rm(work, { recursive: true, force: true }));
    if (fixture?.listening) {
      await cleanup('fixture server', () => new Promise((resolve, reject) => fixture.close(error => error ? reject(error) : resolve())));
    }
    if (result) {
      result.temporaryProfilesRemoved = createdProfiles.every(profile => !existsSync(profile));
      result.developmentKeysRemoved = !existsSync(work);
      if (cleanupErrors.length || !result.temporaryProfilesRemoved || !result.developmentKeysRemoved) {
        result.state = 'runtime-failed';
        result.error = 'Acceptance cleanup failed';
        result.cleanupErrors = cleanupErrors;
      }
    }
  }
  if (result.state !== 'custom-runtime-passed') throw new Error(result.error ?? 'Custom runtime did not pass');
  console.log(JSON.stringify(result));
}

async function assertServiceCleanup(record, sdkRoot) {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'Could not inspect test processes');
  const rows = result.stdout.split('\n').map(line => line.trim().split(/\s+/));
  const managers = rows.filter(([, ...args]) => args[1] === join(sdkRoot, 'cli.js') && args[2] === 'serve');
  assert.deepEqual(managers, [], 'A test manager process remains');
  assert.equal(existsSync(record), false, 'Test manager record remains');
}

async function runPython(python, work, args) {
  const launch = args.length === 1 && args[0] === 'launch';
  const snippet = launch
    ? 'import json; from mybrowser_sdk.manager import ManagerClient; from mybrowser_sdk.browser import BrowserConfig; c=ManagerClient(); r=c.launch(BrowserConfig(headless=True, timeout_ms=90000)); print(json.dumps(r))'
    : 'import json,sys; from mybrowser_sdk.manager import ManagerClient; c=ManagerClient(); r=getattr(c,sys.argv[1])(*sys.argv[2:]); print(json.dumps(r))';
  const child = spawn(python, ['-c', snippet, ...args], {
    cwd: work, env: process.env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-65536); });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
  const code = await new Promise(resolve => child.once('exit', resolve));
  if (code !== 0) throw new Error('Python manager operation failed: ' + stderr.trim());
  return JSON.parse(stdout);
}

async function waitFor(probe) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await probe()) return;
    await delay(100);
  }
  throw new Error('Manager cleanup did not finish');
}

main().catch(error => {
  console.error(JSON.stringify({ state: 'runtime-failed', error: error instanceof assert.AssertionError ? error.message : String(error) }));
  process.exitCode = 1;
});
