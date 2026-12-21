#!/usr/bin/env node
// Run the built TypeScript SDK against one exact Chromium executable.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kernel = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pin = JSON.parse(await readFile(join(kernel, 'manifests/chromium.json'), 'utf8'));
const patch = JSON.parse(await readFile(join(kernel, 'manifests/patches.json'), 'utf8')).patches.find(item => item.id === 'MB-0001');
const identity = `MyBrowser ${patch.projectVersion} (${patch.channel}, ${patch.id}) upstream ${pin.revision}`;

class CheckFailed extends Error {}
function check(condition, reason) {
  if (!condition) throw new CheckFailed(reason);
}

function argumentsOf(argv) {
  const values = {};
  for (let index = 2; index < argv.length; index += 2) {
    const key = argv[index];
    if (!key?.startsWith('--') || argv[index + 1] === undefined) throw new CheckFailed('Invalid runtime arguments');
    values[key.slice(2)] = argv[index + 1];
  }
  check(values.binary && isAbsolute(values.binary), 'An absolute executable path is required');
  check(['standard', 'baseline', 'patched'].includes(values.expect), 'Unknown runtime expectation');
  return values;
}

class Fixture {
  handle(_request, response) {
    const body = Buffer.from('<!doctype html><title>MyBrowser TS fixture</title><h1>Local sample</h1>');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
    response.end(body);
  }
}

async function probe(input) {
  check(process.platform === 'linux' || input.expect === 'standard', 'MB-0001 runtime checks require Linux');
  const sdkInput = resolve(input.sdk ?? process.env.MYBROWSER_TYPESCRIPT_SDK ?? join(kernel, '../packages/typescript-sdk/dist/index.js'));
  const sdkEntry = sdkInput.endsWith('.js') ? sdkInput : join(sdkInput, 'index.js');
  const { BrowserManager, sha256File } = await import(pathToFileURL(sdkEntry).href);
  const binary = resolve(input.binary);
  check(existsSync(binary), 'Browser executable does not exist');
  const binarySha256 = await sha256File(binary);
  const manager = new BrowserManager(1);
  let instance;
  let profilePath;
  let server;
  try {
    const started = performance.now();
    instance = await manager.launch({ executablePath: binary, headless: true });
    const launchMs = Math.round(performance.now() - started);
    profilePath = instance.info().profilePath;
    const info = instance.info();
    check(info.connected && info.version === pin.tag, 'Wrong Chromium version or disconnected browser');
    check((info.source === 'playwright-standard') === (input.expect === 'standard'), 'Wrong binary source');

    const versionPage = await instance.newPage();
    await versionPage.goto('chrome://version/');
    await versionPage.waitForFunction("() => document.querySelector('#executable_path')?.innerText.trim()");
    const executable = (await versionPage.locator('#executable_path').innerText()).trim();
    check(await manager.get(instance.id), 'Browser instance disappeared during acceptance');
    check(await realpath(executable) === await realpath(binary), 'Executable path mismatch');
    const revision = (await versionPage.locator('#inner tr:nth-child(2) td.version').innerText()).trim();
    const observedRevision = revision.match(/^[0-9a-f]{40}/)?.[0];
    check(observedRevision === pin.revision, 'Unexpected revision; check hooks and use_dummy_lastchange=false');
    const marker = versionPage.locator('#mybrowser-build');
    if (input.expect === 'patched') {
      check(await marker.count() === 1 && await marker.isVisible() && (await marker.innerText()).trim() === identity,
        'Missing or incorrect compiled build identity');
    } else {
      check(await marker.count() === 0, 'Unexpected identity on control binary');
    }
    const flags = (await versionPage.locator('#command_line').innerText()).split(/\s+/);
    check(flags.includes('--site-per-process'), 'Missing site isolation switch');
    const unsafe = new Set(['no-sandbox', 'disable-web-security', 'disable-site-isolation-trials',
      'single-process', 'disable-seccomp-filter-sandbox', 'disable-namespace-sandbox']);
    check(!flags.some(flag => unsafe.has(flag.split('=')[0].replace(/^--/, ''))), 'A browser isolation switch was disabled');
    if (process.platform === 'linux') {
      await versionPage.goto('chrome://sandbox/');
      await versionPage.waitForFunction("() => document.querySelector('#evaluation')?.innerText.trim()");
      check((await versionPage.locator('#evaluation').innerText()).trim() === 'You are adequately sandboxed.',
        'Chromium reported an inadequate Linux sandbox');
    }

    server = createServer((request, response) => new Fixture().handle(request, response));
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    check(address && typeof address !== 'string', 'Could not bind local fixture');
    const local = await instance.newPage();
    const response = await local.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: 'domcontentloaded' });
    check(response?.status() === 200 && await local.title() === 'MyBrowser TS fixture', 'Local test page failed');
    const pageState = await local.evaluate(() => ({
      heading: document.querySelector('h1')?.textContent,
      buildData: 'mybrowser_build' in window,
      marker: !!document.querySelector('#mybrowser-build'),
      preload: typeof window.chrome?.send !== 'undefined',
      brandedUserAgent: navigator.userAgent.includes('MyBrowser')
    }));
    check(pageState.heading === 'Local sample' && !pageState.buildData && !pageState.marker
      && !pageState.preload && !pageState.brandedUserAgent, 'Unexpected build data exposure or failed JavaScript');
    const userAgent = await local.evaluate(() => navigator.userAgent);
    const image = await local.screenshot();
    check(image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'Invalid screenshot');

    await instance.close();
    check(!existsSync(profilePath), 'Temporary profile remains after shutdown');
    check(manager.idle, 'Browser manager still owns an instance');
    return {
      state: 'runtime-passed', expect: input.expect, platform: process.platform,
      source: info.source, executablePath: binary, binarySha256, version: info.version,
      observedRevision, buildIdentity: input.expect === 'patched' ? identity : null,
      userAgent, linuxSandbox: process.platform === 'linux' ? 'adequate' : null,
      localHttpStatus: 200, javascriptExecuted: true, screenshotBytes: image.length,
      temporaryProfileRemoved: true, launchMs, nodeVersion: process.version,
      sdkEntry, profilePath
    };
  } finally {
    await manager.close();
    if (server) await new Promise(resolveClose => server.close(resolveClose));
  }
}

try {
  const result = await probe(argumentsOf(process.argv));
  console.log(JSON.stringify(result));
} catch (error) {
  // Playwright errors can include profile paths and the full browser command.
  const reason = error instanceof CheckFailed ? error.message : error?.name ?? 'Error';
  console.error(JSON.stringify({ state: 'runtime-failed', error: reason }));
  process.exitCode = 1;
}
