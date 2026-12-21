#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';
import { defaultUserAgent, detectHostCapabilities, platformForHost } from '../packages/typescript-sdk/dist/index.js';

const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-persona-smoke-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'), env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory }, stdio: 'ignore'
});
try {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDirectory);
  const host = detectHostCapabilities();
  const persona = await client.createPersona({
    label: 'persona smoke', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'socks5://127.0.0.1:1080' },
    userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  assert.equal(persona.id.startsWith('persona-'), true);
  assert.equal('profileSecret' in persona, false);
  const validation = await client.validatePersona(persona.id);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  const invalid = await client.createPersona({
    label: 'invalid timezone', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'Asia/Shanghai',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'socks5://127.0.0.1:1080' },
    userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  const invalidReport = await client.validatePersona(invalid.id);
  assert.equal(invalidReport.ok, false);
  await assert.rejects(() => client.launchPersona(invalid.id, true), /validation failed/i);
  assert.equal((await client.list()).length, 0, 'invalid Persona launch created a browser');
  await client.deletePersona(invalid.id);
  const launched = await client.launchPersona(persona.id, true);
  assert.equal(launched.report.ok, true);
  assert.equal(launched.instance.persistent, true);
  assert.equal(launched.instance.connected, true);
  await client.stop(launched.instance.id);
  const audit = await client.auditPersona(persona.id);
  assert.equal(audit.networkIsolation, 'proxy-only');
  const events = await client.flightEvents();
  assert(events.some(event => event.action === 'persona_audit'), 'Flight Recorder did not record persona_audit');
  await client.deletePersona(persona.id);
  assert.equal((await client.personas()).length, 0);
  console.log('PASS: Persona create/validate/launch/audit/delete through the manager');
} finally {
  child.kill();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
