#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ManagerClient, defaultUserAgent, detectHostCapabilities, platformForHost
} from '../packages/typescript-sdk/dist/index.js';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-crash-recovery-'));
process.env.MYBROWSER_MANAGER_DIR = directory;
const cli = join(root, 'packages', 'typescript-sdk', 'dist', 'cli.js');
let manager;
let client;

async function startManager() {
  manager = spawn(process.execPath, [cli, 'serve', '--auto'], {
    cwd: root,
    env: { ...process.env, MYBROWSER_MANAGER_DIR: directory, MYBROWSER_MAX_INSTANCES: '1', MYBROWSER_IDLE_TTL_MS: '0' },
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    if (manager.exitCode !== null) throw new Error('Manager terminated during startup');
    try {
      const address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8'));
      if (address.pid === manager.pid) {
        client = new ManagerClient(directory);
        if ((await client.health()).pid === manager.pid) return address;
      }
    } catch { /* not published yet */ }
    await delay(100);
  }
  throw new Error('Manager startup timed out');
}

async function stopManager(signal = 'SIGTERM') {
  if (!manager || manager.exitCode !== null || manager.signalCode) return;
  manager.kill(signal);
  await Promise.race([
    new Promise(resolveExit => manager.once('exit', resolveExit)),
    delay(5_000)
  ]);
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

try {
  await startManager();
  const host = detectHostCapabilities();
  const persona = await client.createPersona({
    label: 'crash recovery profile',
    engineMajor: 159,
    locale: 'en-US',
    acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'http://127.0.0.1:9' },
    userAgent: defaultUserAgent(host.os, 159),
    uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  const launched = await client.launchPersona(persona.id, true);
  const state = JSON.parse(await readFile(join(directory, 'runtime-state.json'), 'utf8'));
  const record = state.instances.find(item => item.instanceId === launched.instance.id);
  assert.ok(record, 'runtime-state did not record the launched instance');
  assert.equal(state.managerPid, manager.pid);
  const oldBrowserPid = record.browserPid;

  await stopManager('SIGKILL');
  await startManager();

  const after = JSON.parse(await readFile(join(directory, 'runtime-state.json'), 'utf8'));
  assert.equal(after.managerPid, manager.pid);
  assert.deepEqual(after.instances, []);
  const locks = await readdir(join(directory, 'persona-locks')).catch(() => []);
  assert.deepEqual(locks, []);
  const events = await client.flightEvents();
  assert.ok(events.some(event => event.action === 'reconciler_recovered'), 'reconciler recovery event missing');
  if (oldBrowserPid) {
    for (let attempt = 0; attempt < 30 && alive(oldBrowserPid); attempt++) await delay(100);
    assert.equal(alive(oldBrowserPid), false, 'orphan browser process survived reconciliation');
  }

  const relaunched = await client.launchPersona(persona.id, true);
  try {
    assert.equal(await client.stop(relaunched.instance.id), true);
  } finally {
    await client.deletePersona(persona.id).catch(() => undefined);
  }
  console.log('PASS: crash reconciler clears runtime state, stale leases and orphan browsers');
} finally {
  await stopManager('SIGTERM');
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
