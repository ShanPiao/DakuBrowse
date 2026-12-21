#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-cdp-smoke-'));
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root, env: { ...process.env, MYBROWSER_MANAGER_DIR: directory }, stdio: 'ignore', windowsHide: true
});
let address;
let instanceId;
const open = (url) => new Promise((resolveOpen, rejectOpen) => {
  const socket = new WebSocket(url);
  socket.once('open', () => resolveOpen(socket));
  socket.once('error', rejectOpen);
});
const rejected = (url) => new Promise(resolveReject => {
  const socket = new WebSocket(url);
  socket.once('unexpected-response', (_request, response) => resolveReject(response.statusCode));
  socket.once('open', () => { socket.close(); resolveReject(200); });
  socket.once('error', () => resolveReject(0));
});
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const launched = await (await request('/v1/instances', 'POST', { config: { headless: true } })).json();
  instanceId = launched.instance.id;
  const first = await (await request(`/v1/instances/${instanceId}/cdp-endpoint`, 'POST', {})).json();
  assert.match(first.wsEndpoint, /^ws:\/\/127\.0\.0\.1:\d+\/v1\/instances\/[^/]+\/cdp\?ticket=/);
  assert.equal(first.expiresInMs, 10_000);

  const raw = await open(first.wsEndpoint);
  raw.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
  await new Promise((resolveMessage, rejectMessage) => {
    raw.once('message', data => {
      try { assert.ok('result' in JSON.parse(String(data))); resolveMessage(undefined); }
      catch (error) { rejectMessage(error); }
    });
    raw.once('error', rejectMessage);
  });
  raw.close();
  await new Promise(resolveWait => setTimeout(resolveWait, 200));
  assert.equal(await rejected(first.wsEndpoint), 401);
  const stillRunning = await (await request('/v1/instances')).json();
  assert.ok(stillRunning.instances.some(item => item.id === instanceId), 'closing the CDP proxy stopped the browser');

  const second = await (await request(`/v1/instances/${instanceId}/cdp-endpoint`, 'POST', {})).json();
  const browser = await chromium.connectOverCDP(second.wsEndpoint);
  const context = browser.contexts()[0];
  const page = context.pages()[0];
  await page.goto('data:text/html,<title>CDP Takeover</title>');
  assert.equal(await page.title(), 'CDP Takeover');
  await browser.close();
  console.log('PASS: Playwright connect_over_cdp takeover, one-use ticket and proxy-only disconnect');
} finally {
  try {
    if (instanceId && address?.port) {
      await fetch(`http://127.0.0.1:${address.port}/v1/instances/${instanceId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
      }).catch(() => undefined);
    }
  } catch { /* best effort */ }
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
