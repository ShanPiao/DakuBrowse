#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'dakubrowse-tabs-smoke-'));
const fixture = createServer((request, response) => {
  const beta = request.url === '/beta';
  const title = beta ? 'Beta tab' : 'Alpha tab';
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>${title}</title><style>body{background:${beta ? '#7a1f3d' : '#15324f'};color:#fff;font:48px sans-serif}</style><h1>${title}</h1>`);
});
await new Promise(resolveListen => fixture.listen(0, '127.0.0.1', resolveListen));
const fixtureBase = `http://127.0.0.1:${fixture.address().port}`;
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root, env: { ...process.env, MYBROWSER_MANAGER_DIR: directory }, stdio: 'ignore', windowsHide: true
});
let browserId;
let screencastWs;
try {
  let address;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body) => fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000)
  });
  const value = async response => {
    const result = await response.json();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result;
  };
  const launched = await value(await request('/v1/instances', 'POST', { config: { headless: true } }));
  browserId = launched.instance.id;
  const instancePath = `/v1/instances/${browserId}`;
  const tabs = async () => (await value(await request(`${instancePath}/tabs`))).tabs;
  const activeTab = list => list.find(tab => tab.active);

  let list = await tabs();
  assert.equal(list.length, 1, 'instance starts with one tab');
  assert.equal(list[0].url, 'about:blank');
  assert.equal(activeTab(list)?.tabId, list[0].tabId);

  const alpha = `${fixtureBase}/alpha`;
  const beta = `${fixtureBase}/beta`;
  assert.equal((await request(`${instancePath}/navigate`, 'POST', { url: alpha })).status, 200);
  list = await tabs();
  assert.equal(list.length, 1, 'navigate keeps the active tab instead of opening another');
  assert.equal(list[0].url, alpha);
  assert.equal(activeTab(list)?.tabId, list[0].tabId);

  const created = await value(await request(`${instancePath}/tabs`, 'POST', { url: beta }));
  assert.equal(created.tab.url, beta);
  assert.equal(created.tab.active, true);
  list = await tabs();
  assert.equal(list.length, 2);
  const alphaTab = list.find(tab => tab.url === alpha);
  const betaTab = list.find(tab => tab.url === beta);
  assert.ok(alphaTab && betaTab, 'both fixture tabs are listed');
  assert.equal(activeTab(list)?.tabId, betaTab.tabId);

  await value(await request(`${instancePath}/tabs/${alphaTab.tabId}/activate`, 'POST', {}));
  list = await tabs();
  assert.equal(activeTab(list)?.tabId, alphaTab.tabId);
  let capture = await value(await request(`${instancePath}/page/capture`, 'POST', {}));
  assert.equal(capture.url, alpha);

  const back = await value(await request(`${instancePath}/nav`, 'POST', { action: 'back' }));
  assert.equal(back.action, 'back');
  capture = await value(await request(`${instancePath}/page/capture`, 'POST', {}));
  assert.equal(capture.url, 'about:blank');
  const forward = await value(await request(`${instancePath}/nav`, 'POST', { action: 'forward' }));
  assert.equal(forward.action, 'forward');
  capture = await value(await request(`${instancePath}/page/capture`, 'POST', {}));
  assert.equal(capture.url, alpha);
  const reload = await value(await request(`${instancePath}/nav`, 'POST', { action: 'reload' }));
  assert.equal(reload.action, 'reload');
  capture = await value(await request(`${instancePath}/page/capture`, 'POST', {}));
  assert.equal(capture.url, alpha);

  const frames = [];
  const ticket = await value(await request('/v1/ws-ticket', 'POST', {}));
  screencastWs = new WebSocket(`ws://127.0.0.1:${address.port}${instancePath}/screencast?ticket=${ticket.ticket}`);
  screencastWs.on('message', raw => {
    try {
      const message = JSON.parse(String(raw));
      if (message.type === 'frame' && message.data) frames.push(message.data);
    } catch { /* ignore malformed frames */ }
  });
  await new Promise((resolveOpen, reject) => {
    screencastWs.once('open', resolveOpen);
    screencastWs.once('error', reject);
  });
  const waitFrame = async (start, timeout = 8_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (frames.length > start) return frames.at(-1);
      await new Promise(resolveWait => setTimeout(resolveWait, 50));
    }
    throw new Error('screencast frame timeout');
  };
  const digest = value => createHash('sha256').update(value).digest('hex');
  const beforeSwitch = await waitFrame(0);
  const frameCount = frames.length;
  await value(await request(`${instancePath}/tabs/${betaTab.tabId}/activate`, 'POST', {}));
  const afterSwitch = await waitFrame(frameCount);
  assert.notEqual(digest(beforeSwitch), digest(afterSwitch), 'screencast must follow the active tab');
  screencastWs.close();
  screencastWs = undefined;

  const closedBeta = await value(await request(`${instancePath}/tabs/${betaTab.tabId}`, 'DELETE'));
  assert.equal(closedBeta.reset, false);
  assert.equal(closedBeta.tabs.length, 1);
  assert.equal(activeTab(closedBeta.tabs)?.tabId, alphaTab.tabId);

  const closedLast = await value(await request(`${instancePath}/tabs/${alphaTab.tabId}`, 'DELETE'));
  assert.equal(closedLast.reset, true);
  assert.equal(closedLast.tabs.length, 1);
  assert.equal(closedLast.tabs[0].url, 'about:blank');
  assert.equal(closedLast.tabs[0].active, true);

  console.log('PASS: tabs, activate, close, back/forward/reload, single-tab navigation and screencast rebind');
} finally {
  screencastWs?.close();
  try {
    if (browserId) {
      const address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8'));
      await fetch(`http://127.0.0.1:${address.port}/v1/instances/${browserId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
      }).catch(() => undefined);
    }
  } catch { /* manager may be stopping */ }
  manager.kill('SIGTERM');
  fixture.close();
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
