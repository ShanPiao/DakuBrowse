import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const root = resolve(import.meta.dirname, '..', '..');
const local = await mkdtemp(join(tmpdir(), 'mybrowser-manager-test-'));
process.env.MYBROWSER_MANAGER_DIR = join(local, 'MyBrowser');
for (const key of ['MYBROWSER_BUNDLE_ROOT', 'MYBROWSER_BUNDLE_KEY', 'MYBROWSER_BUNDLE_PURPOSE']) delete process.env[key];
const file = join(process.env.MYBROWSER_MANAGER_DIR, 'manager.json');
const cli = join(root, 'packages', 'typescript-sdk', 'dist', 'cli.js');
const python = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const { ManagerClient, BrowserManager, BrowserProfileInUseError, BrowserLimitError } = await import('../../packages/typescript-sdk/dist/index.js');
const run = promisify(execFile);
const options = { cwd: root, env: { ...process.env }, windowsHide: true, timeout: 45_000 };
const client = new ManagerClient();
const direct = new BrowserManager(1);
let child;

async function waitFor(check, message) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(message);
}

async function start(env = {}) {
  child = spawn(process.execPath, [cli, 'serve', '--auto'], { ...options, env: { ...options.env, ...env },
    timeout: 0, stdio: ['ignore', 'ignore', 'inherit'] });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error('Manager terminated during startup');
    try { return (await client.health()).pid === child.pid; }
    catch { return false; }
  }, 'Manager startup timed out');
  return JSON.parse(await readFile(file, 'utf8'));
}

async function terminate() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill('SIGKILL');
  await waitFor(() => child.exitCode !== null || child.signalCode, 'Test manager did not exit');
}

try {
  const address = await start({ MYBROWSER_ALLOWED_ORIGINS: 'https://allowed.example' });
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = () => { throw new Error('Manager requests must not use the global dispatcher'); };
    assert.equal((await client.health()).pid, address.pid);
  } finally { globalThis.fetch = previousFetch; }
  const url = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body, headers = {}) => fetch(url + path, {
    method, headers: { Authorization: `Bearer ${address.token}`, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000)
  });
  await assert.rejects(run(process.execPath, [cli, 'serve'], { ...options, timeout: 6000 }), /already running|live or inaccessible/);
  assert.equal((await fetch(url + '/v1/instances')).status, 403);
  assert.equal((await request('/v1/instances', 'GET', undefined, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request('/v1/health', 'GET', undefined, { Origin: 'https://allowed.example' })).status, 200);
  const ticketResponse = await request('/v1/ws-ticket', 'POST');
  assert.equal(ticketResponse.status, 200);
  const ticket = await ticketResponse.json();
  assert.match(ticket.ticket, /^[0-9a-f]{48}$/);
  const sseAbort = new AbortController();
  const sseResponse = await fetch(`${url}/v1/events?ticket=${encodeURIComponent(ticket.ticket)}`, { signal: sseAbort.signal });
  assert.equal(sseResponse.status, 200);
  assert.match(sseResponse.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal((await fetch(`${url}/v1/events`)).status, 401);
  const invalidOriginTicket = await (await request('/v1/ws-ticket', 'POST')).json();
  assert.equal((await fetch(`${url}/v1/events?ticket=${encodeURIComponent(invalidOriginTicket.ticket)}`, {
    headers: { Origin: 'https://example.invalid' }
  })).status, 403);
  assert.ok(sseResponse.body);
  const sseReader = sseResponse.body.getReader();
  const sseDecoder = new TextDecoder();
  let ssePending = '';
  async function nextSseEvent() {
    while (!ssePending.includes('\n\n')) {
      const next = await Promise.race([sseReader.read(), delay(10_000).then(() => null)]);
      if (!next) throw new Error('SSE event timeout');
      if (next.done) throw new Error('SSE stream ended');
      ssePending += sseDecoder.decode(next.value, { stream: true });
    }
    const raw = ssePending.slice(0, ssePending.indexOf('\n\n'));
    ssePending = ssePending.slice(ssePending.indexOf('\n\n') + 2);
    const line = raw.split('\n').find(value => value.startsWith('data:')) ?? '';
    return JSON.parse(line.slice(5).trim());
  }
  await nextSseEvent();
  assert.equal((await request('/v1/instances', 'POST', { config: null }, { 'X-MyBrowser-Task-Id': 'task-sse' })).status, 400);
  let sseEvent;
  for (let i = 0; i < 5; i++) {
    sseEvent = await nextSseEvent();
    if (sseEvent.action === 'browser_launch') break;
  }
  assert.equal(sseEvent?.externalTaskId, 'task-sse');
  const filteredFlight = await (await request('/v1/flight/events?externalTaskId=task-sse')).json();
  assert.ok(filteredFlight.events.some(event => event.action === 'browser_launch' && event.externalTaskId === 'task-sse'));
  sseAbort.abort();
  await sseReader.cancel().catch(() => undefined);
  assert.equal((await fetch(`${url}/v1/events?ticket=${encodeURIComponent(ticket.ticket)}`)).status, 401);
  for (const payload of [{ config: { noSandbox: true } }, { config: { locale: 'not a locale' } },
    { config: { viewport: { width: 1, height: 1 } } }, { pid: process.pid }, { config: null }, { data: 'x'.repeat(8200) }]) {
    assert.equal((await request('/v1/instances', 'POST', payload)).status, 400);
  }
  for (const payload of [{ name: '' }, { name: 'x', extra: true }, { name: 'x', environment: { locale: 'not a locale' } }]) {
    assert.equal((await request('/v1/profiles', 'POST', payload)).status, 400);
  }
  assert.equal((await request('/v1/profiles/not-a-uuid/launch', 'POST', { headless: true })).status, 404);
  assert.equal((await request('/v1/instances/' + process.pid, 'DELETE')).status, 404);
  assert.equal((await request('/v1/instances/00000000-0000-0000-0000-000000000000', 'DELETE')).status, 404);
  await assert.rejects(client.activate('../untrusted'));
  assert.deepEqual(await client.bundles(), []);
  assert.equal((await client.binary()).source, 'playwright-standard');

  // A previously started standard manager must not accept a signed client's launch.
  const policy = { MYBROWSER_BUNDLE_ROOT: join(local, 'signed'), MYBROWSER_BUNDLE_KEY: join(local, 'developer.pem'),
    MYBROWSER_BUNDLE_PURPOSE: 'development' };
  const publicKey = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  await writeFile(policy.MYBROWSER_BUNDLE_KEY, publicKey());
  const signedClient = (command, override = {}, py = false) => run(py ? python : process.execPath,
    py ? ['-m', 'mybrowser_sdk.cli', command] : [cli, command],
    { ...options, env: { ...options.env, ...policy, ...override } });
  await assert.rejects(signedClient('launch'), /Manager bundle policy mismatch/);
  if (existsSync(python)) await assert.rejects(signedClient('launch', {}, true), /Manager bundle policy mismatch/);
  assert.equal((await request('/v1/instances', 'POST', {}, { 'X-MyBrowser-Bundle-Policy': 'a'.repeat(64) })).status, 409);
  assert.deepEqual(await client.list(), []);

  const profileOne = await client.createProfile('QA Singapore', {
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  });
  const profileTwo = await client.createProfile('QA London', {
    locale: 'en-GB', timezoneId: 'Europe/London', colorScheme: 'light', viewport: { width: 960, height: 640 }
  });
  assert.deepEqual((await client.profiles()).map(profile => profile.id), [profileOne.id, profileTwo.id]);
  assert.deepEqual(profileOne.environment, {
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  });
  const named = await client.launchProfile(profileOne.id);
  assert.equal(named.persistent, true);
  assert.deepEqual(named.environment, profileOne.environment);
  assert.equal(typeof named.version, 'string');
  assert.equal(named.connected, true);
  assert.equal(named.source, 'playwright-standard');
  assert.equal(named.integrity, 'unchecked');
  assert(named.pageCount >= 1);
  assert.equal('context' in named, false);
  assert.equal('temporary' in named, false);
  assert.equal((await client.environment(named.id)).matches, true);
  await assert.rejects(client.launchProfile(profileOne.id), /lock|in use/i);
  assert.equal(await client.stop(named.id), true);

  const profilePath = join(local, 'profile');
  const config = { profilePath, persistent: true, headless: true,
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 } };
  const started = performance.now();
  const responses = await Promise.all([request('/v1/instances', 'POST', { config }), request('/v1/instances', 'POST', { config })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const { instance } = await responses.find(r => r.status === 201).json();
  const launchMs = Math.round(performance.now() - started);
  assert.equal(instance.connected, true);
  assert.equal(instance.source, 'playwright-standard');
  assert.match(instance.version, /^\d+\./);
  assert.deepEqual(instance.environment, {
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  });
  const environment = await client.environment(instance.id);
  assert.equal(environment.matches, true);
  assert.deepEqual(environment.observed.viewport, { width: 1024, height: 720 });
  const screencastTicket = await (await request('/v1/ws-ticket', 'POST')).json();
  const screencast = new WebSocket(`ws://127.0.0.1:${address.port}/v1/instances/${instance.id}/screencast?ticket=${encodeURIComponent(screencastTicket.ticket)}`);
  const frame = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('screencast frame timeout')), 15_000);
    screencast.once('message', raw => { clearTimeout(timeout); resolve(JSON.parse(String(raw))); });
    screencast.once('error', error => { clearTimeout(timeout); reject(error); });
  });
  assert.equal(frame.type, 'frame');
  assert.equal(frame.format, 'jpeg');
  assert.ok(typeof frame.data === 'string' && frame.data.length > 100);
  screencast.close();
  await assert.rejects(direct.launch(config), BrowserProfileInUseError);
  await assert.rejects(client.navigate(instance.id, 'file:///private'));
  assert.equal((await client.stopAutomaticIfIdle()).stopped, false);
  const pythonCli = async (...command) => JSON.parse((await run(python, ['-m', 'mybrowser_sdk.cli', ...command], {
    ...options, env: { ...options.env, LOCALAPPDATA: local, NO_PROXY: '127.0.0.1,localhost' }
  })).stdout);
  const second = existsSync(python) ? (await pythonCli('launch')).instance : await client.launch({ headless: true });
  assert.notEqual(second.profilePath, instance.profilePath);
  const list = await client.list();
  assert.equal(list.length, 2);
  assert(list.every(item => item.resources?.processCount > 0 && item.resources.cpuSeconds >= 0));
  assert(!JSON.stringify(list).includes(address.token));
  if (existsSync(python)) {
    assert.deepEqual((await pythonCli('list')).instances.map(item => item.id), [instance.id, second.id]);
    const pythonProfile = (await pythonCli('profile', 'new', 'Python profile', '--locale', 'zh-CN',
      '--timezone', 'Asia/Shanghai', '--color-scheme', 'light', '--viewport', '900x600')).profile;
    assert.deepEqual(pythonProfile.environment, {
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai', colorScheme: 'light', viewport: { width: 900, height: 600 }
    });
    assert((await pythonCli('profile', 'list')).profiles.some(profile => profile.id === pythonProfile.id));
    const pythonLaunched = (await pythonCli('profile', 'launch', pythonProfile.id)).instance;
    assert.equal(typeof pythonLaunched.version, 'string');
    assert.equal(pythonLaunched.connected, true);
    assert.deepEqual(pythonLaunched.environment, pythonProfile.environment);
    assert.equal('context' in pythonLaunched, false);
    assert.equal((await client.environment(pythonLaunched.id)).matches, true);
    assert.equal(await client.stop(pythonLaunched.id), true);
    console.log('PYTHON_MANAGER_LAUNCH_LIST_PASS');
  }
  const stopped = await run(process.execPath, [cli, 'stop', second.id], options);
  assert.equal(JSON.parse(stopped.stdout).stopped, true);
  assert.equal(existsSync(second.profilePath), false);
  assert.equal(await client.stop(instance.id), true);
  assert.equal(existsSync(profilePath), true);
  assert.deepEqual(await client.list(), []);

  // Terminate only the test service we spawned. A new owner must renew the token.
  await terminate();
  const current = await start();
  assert(current.token !== address.token);
  assert.equal((await fetch(`http://127.0.0.1:${current.port}/v1/health`, { headers: { Authorization: 'Bearer ' + address.token } })).status, 403);
  assert.equal((await client.health()).pid, child.pid);
  const persistedProfiles = await client.profiles();
  assert(persistedProfiles.some(profile => profile.id === profileOne.id));
  const resumed = await client.launchProfile(profileTwo.id);
  assert.equal((await client.environment(resumed.id)).matches, true);
  assert.equal(await client.stop(resumed.id), true);
  const reused = await client.launch(config);
  assert.equal(await client.stop(reused.id), true);
  assert.equal((await client.stopAutomaticIfIdle()).stopped, true);
  await waitFor(() => child.exitCode === 0 && !existsSync(file), 'Automatic service did not release its record');

  const signedAddress = await start(policy);
  assert.match(signedAddress.bundlePolicy, /^[a-f0-9]{64}$/);
  assert.deepEqual(await client.bundles(), []); // An unconfigured client accepts the manager's policy.
  await signedClient('list');
  if (existsSync(python)) await signedClient('list', {}, true);
  await assert.rejects(signedClient('list', { MYBROWSER_BUNDLE_PURPOSE: 'release' }), /Manager bundle policy mismatch/);
  await assert.rejects(signedClient('list', { MYBROWSER_BUNDLE_ROOT: local }), /Manager bundle policy mismatch/);
  await writeFile(policy.MYBROWSER_BUNDLE_KEY, publicKey());
  await assert.rejects(signedClient('list'), /Manager bundle policy mismatch/);
  await assert.rejects(client.bundles()); // The live service may not silently switch signing keys.
  assert.equal((await client.stopAutomaticIfIdle()).stopped, true);
  await waitFor(() => child.exitCode === 0 && !existsSync(file), 'Signed manager did not exit');
  console.log('MANAGER_BUNDLE_POLICY_PASS');

  const opening = direct.launch();
  await assert.rejects(direct.launch(), BrowserLimitError);
  const independent = await opening;
  const page = await independent.newPage();
  const browser = page.context().browser();
  await page.goto('chrome://version/');
  const argv = (await page.locator('#command_line').innerText({ timeout: 5000 })).split(/\s+/);
  assert(argv.includes('--site-per-process'));
  assert(argv.includes('--remote-debugging-pipe'));
  assert(!argv.some(arg => /^--(no-sandbox|disable-site-isolation-trials|disable-web-security)(=|$)/.test(arg)));
  // The CDP takeover proxy needs an ephemeral loopback DevTools port. It must
  // never bind a non-loopback address or reuse a fixed public port.
  assert(argv.includes('--remote-debugging-port=0'));
  assert(argv.includes('--remote-debugging-address=127.0.0.1'));
  // Simulate a browser disappearing outside the manager's own stop path.
  await browser.close();
  await waitFor(() => !direct.list().length && !existsSync(independent.profilePath), 'Unexpected close leaked registry entry or profile');
  console.log(`MANAGER_SERVICE_PASS Chromium ${instance.version} launchMs=${launchMs} processes=${list[0].resources.processCount} cpuSeconds=${list[0].resources.cpuSeconds.toFixed(2)} pageHeapBytes=${list[0].resources.pageHeapBytes}`);
} finally {
  await direct.close();
  if (child && child.exitCode === null && !child.signalCode && (await client.health().catch(() => null))?.pid === child.pid) {
    for (const item of await client.list().catch(() => [])) await client.stop(item.id).catch(() => {});
    await client.stopAutomaticIfIdle().catch(() => {});
  }
  await terminate();
  await rm(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
