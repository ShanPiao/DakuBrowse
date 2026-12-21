#!/usr/bin/env node
// Run inside WSL/Linux as root:
//   PLAYWRIGHT_BROWSERS_PATH=/tmp/pw node /mnt/c/.../scripts/persona-netns-live-smoke.mjs
// The manager is started with MYBROWSER_NETNS_MODE=mock so this test does not
// need a WireGuard key; the browser still runs under ip netns exec.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient, defaultUserAgent, detectHostCapabilities, platformForHost } from '../packages/typescript-sdk/dist/index.js';

if (process.platform !== 'linux') {
  console.log('SKIP: live netns smoke requires Linux/WSL');
  process.exit(0);
}
const root = resolve('.');
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-netns-live-'));
const helper = process.env.MYBROWSER_NETNS_HELPER ?? join(root, 'scripts', 'wsl-netns-helper.mjs');
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: root,
  env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory,
    MYBROWSER_NETNS_MODE: 'mock', MYBROWSER_NETNS_SUBNET: '10.201.17.0/24', MYBROWSER_NETNS_HELPER: helper },
  stdio: ['ignore', 'inherit', 'inherit']
});
let persona;
let launched;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDirectory);
  const host = detectHostCapabilities();
  persona = await client.createPersona({
    label: 'live netns smoke', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'netns-tun', country: 'US', sticky: true, endpoint: 'mock' },
    userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  const validation = await client.validatePersona(persona.id);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  launched = await client.launchPersona(persona.id, true);
  assert.equal(launched.instance.networkIsolation, 'netns-tun');
  const netns = launched.instance.networkNamespace;
  assert.match(netns, /^mb-p-persona-/);
  const names = execFileSync('ip', ['netns', 'list'], { encoding: 'utf8' });
  assert.match(names, new RegExp(netns), 'launched browser did not have a namespace');
  await client.stop(launched.instance.id);
  launched = undefined;
  const after = execFileSync('ip', ['netns', 'list'], { encoding: 'utf8' });
  assert.doesNotMatch(after, new RegExp(netns), 'netns remained after stop');
  await client.deletePersona(persona.id);
  persona = undefined;
  console.log('PASS: live WSL Persona launches through ip netns exec and cleans up');
} finally {
  child.kill();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
