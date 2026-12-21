#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-geoip-service-'));
const geo = createServer((_request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.end('{"ip":"203.0.113.8","country_code":"SG","city":"Singapore","timezone":"Asia/Singapore"}');
});
await new Promise(resolveListen => geo.listen(0, '127.0.0.1', resolveListen));
const geoPort = geo.address().port;
// The launch probe uses curl through the Persona proxy; this tiny HTTP proxy
// answers the fixed GeoIP URL locally without contacting the network.
const proxy = createServer((_request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.end('{"ip":"203.0.113.8","country_code":"SG","city":"Singapore","timezone":"Asia/Singapore"}');
});
await new Promise(resolveListen => proxy.listen(0, '127.0.0.1', resolveListen));
const proxyPort = proxy.address().port;
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root,
  env: { ...process.env, MYBROWSER_MANAGER_DIR: directory,
    MYBROWSER_ALLOW_PRIVATE_NETWORK: '1', MYBROWSER_GEOIP_URL: `http://127.0.0.1:${geoPort}/geo` },
  stdio: 'ignore', windowsHide: true
});
let browserId;
let address;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body, headers = {}) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const created = await (await request('/v1/personas', 'POST', {
    label: 'Geo Service', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: `http://127.0.0.1:${proxyPort}` }
  })).json();
  const response = await request(`/v1/personas/${created.persona.id}/launch`, 'POST', { headless: true, geoip: true });
  assert.equal(response.status, 201);
  const launched = await response.json();
  assert.equal(launched.geo.country, 'SG');
  assert.equal(launched.persona.timezone, 'Asia/Singapore');
  assert.equal(launched.persona.locale, 'en-SG');
  assert.equal(launched.persona.egress.country, 'SG');
  browserId = launched.instance.id;
  console.log('PASS: Persona launch geoip=true realigns timezone/locale/country before launch');
} finally {
  try {
    if (browserId && address?.port) {
      await fetch(`http://127.0.0.1:${address.port}/v1/instances/${browserId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
      }).catch(() => undefined);
    }
  } catch { /* best effort */ }
  manager.kill('SIGTERM');
  geo.close();
  proxy.close();
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
