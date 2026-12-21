#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-handoff-smoke-'));
const manager = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'), env: {
    ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory, MYBROWSER_IDLE_TTL_MS: '1200', MYBROWSER_MAX_INSTANCES: '4'
  }, stdio: 'ignore'
});
const pageServer = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>handoff</title><h1>Human gate</h1><input type="password" id="pw">');
});
let address;
let instanceId;
let secondInstanceId;
let closeSse = async () => undefined;
let screencast;
try {
  await new Promise(listen => pageServer.listen(0, '127.0.0.1', listen));
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(managerDirectory, 'manager.json'), 'utf8')); break; }
    catch { await delay(100); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = async (path, method = 'GET', body) => fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000)
  });
  const value = async response => {
    const result = await response.json();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result;
  };
  const ticket = (await value(await request('/v1/ws-ticket', 'POST', {}))).ticket;
  const sseAbort = new AbortController();
  const sse = await fetch(base + `/v1/events?ticket=${encodeURIComponent(ticket)}`, { signal: sseAbort.signal });
  const sseReader = sse.body.getReader();
  let sseText = '';
  const ssePump = (async () => {
    try {
      for (;;) {
        const { done, value: chunk } = await sseReader.read();
        if (done) break;
        sseText += new TextDecoder().decode(chunk);
      }
    } catch { /* closed after assertions */ }
  })();
  closeSse = async () => { sseAbort.abort(); await ssePump.catch(() => undefined); };
  const waitForSse = async (needle) => {
    for (let attempt = 0; attempt < 100 && !sseText.includes(needle); attempt++) await delay(100);
    assert.match(sseText, new RegExp(needle));
  };
  const page = `http://127.0.0.1:${pageServer.address().port}/`;

  const launched = await request('/v1/instances', 'POST', { config: { headless: true } });
  assert.equal(launched.status, 201);
  instanceId = (await launched.json()).instance.id;
  const wsTicket = (await value(await request('/v1/ws-ticket', 'POST', {}))).ticket;
  screencast = new WebSocket(`ws://127.0.0.1:${address.port}/v1/instances/${instanceId}/screencast?ticket=${wsTicket}`);
  await new Promise((resolveOpen, rejectOpen) => {
    screencast.once('open', resolveOpen);
    screencast.once('error', rejectOpen);
    setTimeout(() => rejectOpen(new Error('screencast did not open')), 10_000).unref?.();
  });
  const frame = await new Promise((resolveFrame, rejectFrame) => {
    const timeout = setTimeout(() => rejectFrame(new Error('screencast did not produce a frame')), 15_000);
    screencast.once('message', data => { clearTimeout(timeout); resolveFrame(data); });
  });
  assert.ok(frame, 'screencast frame was empty');

  const requested = await request(`/v1/instances/${instanceId}/handoff`, 'POST', { reason: '2FA verification required', timeoutMs: 5000 });
  assert.equal(requested.status, 201);
  const handoff = await requested.json();
  assert.match(handoff.handoffId, /^hoff_[0-9a-f]{16}$/);
  assert.equal(handoff.status, 'pending');
  await waitForSse('human_handoff_requested');
  const duplicate = await request(`/v1/instances/${instanceId}/handoff`, 'POST', { reason: 'again' });
  assert.equal(duplicate.status, 409);

  for (const [path, body] of [
    [`/v1/instances/${instanceId}/navigate`, { url: page }],
    [`/v1/instances/${instanceId}/act`, { action: 'scroll', deltaY: 100 }],
    [`/v1/instances/${instanceId}/cdp-endpoint`, {}]
  ]) {
    const blocked = await request(path, 'POST', body);
    assert.equal(blocked.status, 423, `${path} was not locked`);
    const data = await blocked.json();
    assert.equal(data.error, 'HUMAN_HANDOFF_ACTIVE');
    assert.equal(data.handoffId, handoff.handoffId);
  }

  screencast.close();
  await delay(2500);
  const stillAlive = await value(await request('/v1/instances'));
  assert.ok(stillAlive.instances.some(item => item.id === instanceId), 'handoff instance was idle-reaped');

  const resolved = await request(`/v1/instances/${instanceId}/handoff/${handoff.handoffId}/resolve`, 'POST', { decision: 'resume' });
  assert.equal(resolved.status, 200);
  assert.equal((await resolved.json()).status, 'resumed');
  await waitForSse('human_handoff_resolved');
  assert.equal((await request(`/v1/instances/${instanceId}/navigate`, 'POST', { url: page })).status, 200);
  assert.equal((await request(`/v1/instances/${instanceId}/act`, 'POST', { action: 'scroll', deltaY: 100 })).status, 200);

  const client = new ManagerClient(managerDirectory);
  const waiting = client.awaitHuman(instanceId, { reason: 'SDK await test', timeoutMs: 5000 });
  let sdkHandoff;
  for (let attempt = 0; attempt < 50; attempt++) {
    sdkHandoff = await client.getHandoff(instanceId);
    if (sdkHandoff?.status === 'pending' && sdkHandoff.reason === 'SDK await test') break;
    await delay(100);
  }
  assert.ok(sdkHandoff, 'awaitHuman did not request a handoff');
  await request(`/v1/instances/${instanceId}/handoff/${sdkHandoff.handoffId}/resolve`, 'POST', { decision: 'resume' });
  const awaited = await waiting;
  assert.equal(awaited.handoff.status, 'resumed');
  assert.equal(awaited.page?.url, page);

  const timed = await request(`/v1/instances/${instanceId}/handoff`, 'POST', { reason: 'timeout test', timeoutMs: 5000 });
  assert.equal(timed.status, 201);
  await delay(5500);
  const timedStatus = await value(await request(`/v1/instances/${instanceId}/handoff`));
  assert.equal(timedStatus.handoff.status, 'timed_out');
  assert.equal((await request(`/v1/instances/${instanceId}/navigate`, 'POST', { url: page })).status, 200);

  const second = await request('/v1/instances', 'POST', {
    config: { headless: true, policy: { requireHumanFor: ['password_input'] } }
  });
  assert.equal(second.status, 201);
  secondInstanceId = (await second.json()).instance.id;
  assert.equal((await request(`/v1/instances/${secondInstanceId}/navigate`, 'POST', { url: page })).status, 200);
  const gated = await request(`/v1/instances/${secondInstanceId}/act`, 'POST', {
    action: 'type', selector: 'input[type=password]', text: 'secret'
  });
  assert.equal(gated.status, 423);
  const gate = await gated.json();
  assert.equal(gate.error, 'HUMAN_HANDOFF_ACTIVE');
  const gateHandoff = await value(await request(`/v1/instances/${secondInstanceId}/handoff`));
  assert.equal(gateHandoff.handoff.status, 'pending');
  assert.equal((await request(
    `/v1/instances/${secondInstanceId}/handoff/${gate.handoffId}/resolve`, 'POST', { decision: 'abort' }
  )).status, 200);
  console.log('PASS: human handoff lock, screencast, idle lease, resume, timeout and policy auto-handoff');
} finally {
  await closeSse().catch(() => undefined);
  screencast?.close();
  for (const id of [instanceId, secondInstanceId]) {
    if (id && address?.token) {
      await fetch(`http://127.0.0.1:${address.port}/v1/instances/${id}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
      }).catch(() => undefined);
    }
  }
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  pageServer.close();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
