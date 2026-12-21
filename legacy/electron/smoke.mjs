import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { generateKeyPairSync, sign } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const electron = require('electron');
const signed = process.argv.includes('--signed');
const wsl = process.argv.includes('--wsl') && !signed;
// The temporary Windows bundle policy is intentionally incompatible with the
// Linux manager's key and root. Check each in its own Electron process.
if (signed && process.argv.includes('--wsl')) {
  console.log('Testing WSL2 and Windows signed bundles in separate processes');
  const result = spawnSync(process.execPath, [process.argv[1], '--wsl'], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'WSL2 Electron smoke failed');
}
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-smoke-report-'));
const profile = join(directory, 'profile');
await mkdir(profile);
const componentsDirectory = join(directory, 'components');
await mkdir(componentsDirectory);
await writeFile(join(componentsDirectory, 'smoke-component.json'), JSON.stringify({
  id: 'smoke-component',
  title: 'Smoke component',
  description: 'Local process-backed component used by the desktop smoke test.',
  kind: 'process',
  command: process.execPath,
  args: ['-e', "require('http').createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<title>Component smoke</title><h1>Component</h1>')}).listen(process.env.PORT,'127.0.0.1')"],
  url: 'http://127.0.0.1:{port}/',
  width: 360,
  startupTimeoutMs: 15000
}, null, 2));
const visible = process.argv.includes('--visible');
const screenshot = visible ? join(process.cwd(), 'artifacts', 'electron-ui-smoke.png') : undefined;
if (screenshot) await mkdir(join(process.cwd(), 'artifacts'), { recursive: true });

async function prepareSignedBrowser() {
  const { createBundleManifest, SignedBundleManager, standardVersion } = await import('../../packages/typescript-sdk/dist/index.js');
  const executable = require('playwright').chromium.executablePath();
  const source = dirname(executable);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const keyFile = join(directory, 'development.pub');
  const manifestFile = join(directory, 'manifest.json');
  const signatureFile = join(directory, 'manifest.sig');
  const catalog = new SignedBundleManager(join(directory, 'bundles'), { publicKeyPem, purpose: 'development' });
  const version = 'external-' + standardVersion;
  const manifest = await createBundleManifest(source, {
    executable: basename(executable), version, provenance: { source: 'external', purpose: 'development' }
  });
  const metadata = Buffer.from(JSON.stringify(manifest));
  await writeFile(keyFile, publicKeyPem);
  await writeFile(manifestFile, metadata);
  await writeFile(signatureFile, sign(null, metadata, privateKey).toString('base64'));
  const installed = await catalog.installLocal(source, manifestFile, signatureFile);
  assert.equal(await catalog.active(), null);
  assert.notEqual(installed.executablePath, executable);
  console.log(`Development signature checked for ${manifest.files.length} files, ${manifest.files.reduce((sum, file) => sum + file.bytes, 0)} bytes`);
  return {
    MYBROWSER_BUNDLE_ROOT: catalog.root, MYBROWSER_BUNDLE_KEY: keyFile, MYBROWSER_BUNDLE_PURPOSE: 'development',
    MYBROWSER_SMOKE_SIGNED_VERSION: version, MYBROWSER_SMOKE_SIGNED_PATH: installed.executablePath,
    MYBROWSER_SMOKE_UPSTREAM_VERSION: standardVersion
  };
}

async function runPhase(name, extra = {}) {
  const report = join(directory, `${name}.txt`);
  const env = { ...process.env, MYBROWSER_SMOKE: '1', MYBROWSER_SMOKE_REPORT: report,
    MYBROWSER_SMOKE_USER_DATA: profile, MYBROWSER_MANAGER_DIR: join(directory, 'manager'), ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  if (!wsl) delete env.MYBROWSER_WSL_MANAGER_DIR;
  else if (!env.MYBROWSER_WSL_MANAGER_DIR) {
    env.MYBROWSER_WSL_MANAGER_DIR = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'MyBrowser', 'wsl');
  }
  const child = spawn(electron, ['.'], {
    cwd: process.cwd(),
    env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-1200); });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    for (let attempt = 0; attempt < (signed || wsl ? 600 : 200); attempt++) {
      try {
        const result = await readFile(report, 'utf8');
        if (!result.startsWith('PASS:')) throw new Error(result);
        console.log(result);
        return;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        if (child.exitCode !== null) throw new Error(`Electron exited with ${child.exitCode}: ${errors}`);
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    throw new Error(`Electron ${name} phase timed out without a result: ${errors}`);
  } finally {
    child.kill();
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
  }
}

async function restoreWithCli(url) {
  const env = { ...process.env, MYBROWSER_MANAGER_DIR: join(directory, 'cli-manager') };
  const entry = join(process.cwd(), 'dist', 'manager.cjs');
  const manager = spawn(process.execPath, [entry, 'serve', '--auto'], { env, stdio: 'ignore', windowsHide: true });
  const exited = new Promise(resolve => manager.once('exit', resolve));
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [entry, ...args], {
    env, windowsHide: true, timeout: 45000
  })).stdout);
  const file = join(env.MYBROWSER_MANAGER_DIR, 'manager.json');
  try {
    for (let attempt = 0; attempt < 150 && !existsSync(file); attempt++) await delay(100);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).pid, manager.pid);
    const { instance } = await cli('launch');
    await runPhase('restore', { MYBROWSER_SMOKE_EXPECT_RESTORE: url, MYBROWSER_SMOKE_CLI_ID: instance.id,
      MYBROWSER_MANAGER_DIR: env.MYBROWSER_MANAGER_DIR });
    const { instances } = await cli('list');
    assert.deepEqual(instances.map(item => item.id), [instance.id]);
    assert.equal(instances[0].connected, true);
    console.log('PASS: Electron used the CLI registry and released its own instance only');
  } finally {
    if (existsSync(file) && JSON.parse(await readFile(file, 'utf8')).pid === manager.pid) {
      for (const item of (await cli('list').catch(() => ({ instances: [] }))).instances) await cli('stop', item.id).catch(() => {});
    }
    manager.kill();
    await Promise.race([exited, delay(2000, undefined, { ref: false })]);
  }
}

try {
  const idle = process.argv.includes('--idle');
  const containers = process.argv.includes('--containers');
  const bundle = signed ? await prepareSignedBrowser() : {};
  await runPhase('initial', { MYBROWSER_SMOKE_IDLE: idle ? '1' : '0',
    MYBROWSER_SMOKE_WSL: wsl ? '1' : '0',
    MYBROWSER_SMOKE_CONTAINERS: containers ? '1' : '0',
    MYBROWSER_SMOKE_DEBUG: containers ? '1' : '0',
    MYBROWSER_SMOKE_COMPONENTS: '1', MYBROWSER_COMPONENTS_DIR: componentsDirectory,
    ...bundle,
    ...(visible ? { MYBROWSER_SMOKE_VISIBLE: '1', MYBROWSER_SMOKE_SCREENSHOT: screenshot } : {}) });
  if (wsl) console.log('PASS: Electron launched and stopped verified WSL2 Chromium');
  const record = join(directory, 'manager', 'manager.json');
  for (let attempt = 0; attempt < 50 && existsSync(record); attempt++) await delay(100);
  assert(!existsSync(record), 'Desktop helper did not release its record on window shutdown');
  if (signed) {
    const selection = JSON.parse(await readFile(join(bundle.MYBROWSER_BUNDLE_ROOT, 'selection.json'), 'utf8'));
    assert.equal(selection.active, bundle.MYBROWSER_SMOKE_SIGNED_VERSION);
    assert(!(await readdir(bundle.MYBROWSER_BUNDLE_ROOT)).some(name => name.startsWith('.lease-')));
    console.log('PASS: Electron activated the development-signed external Chromium, loaded the test site and released the bundle');
  }
  console.log(idle ? 'PASS: idle service exited, reconnected, then closed' : 'PASS: desktop service cleanup');
  const data = JSON.parse(await readFile(join(profile, 'browser-data.json'), 'utf8'));
  const url = data.lastUrls[0];
  if (!url) throw new Error('First launch did not persist an open tab URL');
  await restoreWithCli(url);
  if (screenshot) console.log(`Screenshot: ${screenshot}`);
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  assert(!existsSync(directory));
  if (signed) console.log('PASS: removed temporary browser installation, key material and test profiles');
}
