#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-concurrency-'));
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root,
  env: { ...process.env, MYBROWSER_MANAGER_DIR: directory, MYBROWSER_MAX_INSTANCES: '1', MYBROWSER_IDLE_TTL_MS: '500' },
  stdio: 'ignore', windowsHide: true
});
const wait = (ms) => new Promise(resolveWait => setTimeout(resolveWait, ms));
const open = (url) => new Promise((resolveOpen, rejectOpen) => {
  const socket = new WebSocket(url);
  socket.once('open', () => resolveOpen(socket));
  socket.once('error', rejectOpen);
});
let address;
let instanceId;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await wait(100); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const launched = await request('/v1/instances', 'POST', { config: { headless: true } });
  assert.equal(launched.status, 201);
  instanceId = (await launched.json()).instance.id;
  const rejected = await request('/v1/instances', 'POST', { config: { headless: true } });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get('retry-after'), '5');
  const capacity = await rejected.json();
  assert.equal(capacity.error, 'NODE_CAPACITY_EXCEEDED');
  assert.equal(capacity.reason, 'slots');
  assert.equal(capacity.activeInstances, 1);
  assert.equal(capacity.maxInstances, 1);

  const profile = await request('/v1/profiles', 'POST', { name: 'capacity-profile', environment: {} });
  assert.equal(profile.status, 201);
  const profileId = (await profile.json()).profile.id;
  const rejectedProfile = await request(`/v1/profiles/${profileId}/launch`, 'POST', { headless: true });
  assert.equal(rejectedProfile.status, 429);
  assert.equal((await rejectedProfile.json()).error, 'NODE_CAPACITY_EXCEEDED');

  const endpoint = await (await request(`/v1/instances/${instanceId}/cdp-endpoint`, 'POST', {})).json();
  const cdp = await open(endpoint.wsEndpoint);
  await wait(1_200);
  const alive = await (await request('/v1/instances')).json();
  assert.ok(alive.instances.some(item => item.id === instanceId), 'active CDP stream was reaped');
  cdp.close();
  let reaped = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    await wait(150);
    const events = await (await request('/v1/flight/events')).json();
    if (events.events.some(item => item.action === 'instance_reaped' && item.instanceId === instanceId)) { reaped = true; break; }
  }
  assert.equal(reaped, true, 'idle instance was not reaped');
  const metrics = await (await request('/v1/node/metrics')).json();
  assert.equal(metrics.activeInstances, 0);
  assert.equal(metrics.maxInstances, 1);
  assert.equal(metrics.idleTtlMs, 500);
  assert.equal(typeof metrics.memAvailableMb, 'number');
  assert.ok(['mb-0002', 'standard'].includes(metrics.capabilities.engine));
  for (const capability of ['netns', 'docker', 'geoip', 'transparentProxy']) {
    assert.equal(typeof metrics.capabilities[capability], 'boolean', capability);
  }

  const secondLaunch = await request('/v1/instances', 'POST', { config: { headless: true } });
  assert.equal(secondLaunch.status, 201);
  instanceId = (await secondLaunch.json()).instance.id;
  const ticket = await (await request('/v1/ws-ticket', 'POST', {})).json();
  const screencast = await open(`ws://127.0.0.1:${address.port}/v1/instances/${instanceId}/screencast?ticket=${ticket.ticket}`);
  await wait(1_200);
  const aliveWhileStreaming = await (await request('/v1/instances')).json();
  assert.ok(aliveWhileStreaming.instances.some(item => item.id === instanceId), 'active screencast stream was reaped');
  screencast.close();
  let reapedAfterScreencast = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    await wait(150);
    const afterScreencast = await (await request('/v1/instances')).json();
    if (!afterScreencast.instances.some(item => item.id === instanceId)) { reapedAfterScreencast = true; break; }
  }
  assert.equal(reapedAfterScreencast, true, 'screencast instance was not reaped after close');
  console.log('PASS: 429 slots, active CDP/screencast leases and idle instance reaping');
  instanceId = undefined;
} finally {
  if (instanceId && address?.token) {
    await fetch(`http://127.0.0.1:${address.port}/v1/instances/${instanceId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
    }).catch(() => undefined);
  }
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
