#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';
import { defaultUserAgent, detectHostCapabilities, platformForHost } from '../packages/typescript-sdk/dist/index.js';

const page = `<!doctype html><meta charset="utf-8"><title>auditing</title><script>
(async () => {
  const canvas = document.createElement('canvas'); canvas.width = 240; canvas.height = 40;
  const context = canvas.getContext('2d');
  context.fillStyle = '#f60'; context.fillRect(10, 10, 100, 20);
  context.fillStyle = '#069'; context.font = '16px sans-serif'; context.fillText('Persona audit', 15, 25);
  const encoded = new TextEncoder().encode(canvas.toDataURL());
  let canvasHash = 2166136261;
  for (const value of encoded) canvasHash = Math.imul(canvasHash ^ value, 16777619) >>> 0;
  const audio = new OfflineAudioContext(1, 256, 44100).createBuffer(1, 256, 44100);
  const samples = audio.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i / 7) * 0.5;
  let audioHash = 2166136261;
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  for (const value of bytes) audioHash = Math.imul(audioHash ^ value, 16777619) >>> 0;
  const shim = {
    fn: Function.prototype.toString.toString(),
    descriptor: typeof Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver'),
    stack: typeof new Error().stack
  };
  document.title = JSON.stringify({ canvasHash, audioHash, shim });
})();
</script>`;
const proxy = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(page);
});
await new Promise(resolveListen => proxy.listen(0, '127.0.0.1', resolveListen));
const proxyPort = proxy.address().port;
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-persona-audit-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'), env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory }, stdio: 'ignore'
});

async function titleFor(client, personaId, url) {
  const launched = await client.launchPersona(personaId, true);
  try {
    await client.navigate(launched.instance.id, url);
    for (let attempt = 0; attempt < 100; attempt++) {
      const observed = await client.observe(launched.instance.id);
      if (observed.title?.startsWith('{')) return JSON.parse(observed.title);
      await new Promise(resolveWait => setTimeout(resolveWait, 100));
    }
    throw new Error('audit page did not publish its title');
  } finally {
    await client.stop(launched.instance.id);
  }
}

try {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDirectory);
  const host = detectHostCapabilities();
  const spec = label => ({
    label, engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9', timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: `http://127.0.0.1:${proxyPort}` },
    userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  const first = await client.createPersona(spec('audit A'));
  const second = await client.createPersona(spec('audit B'));
  const validation = await client.validatePersona(first.id);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  const siteA = 'http://site-a.local/';
  const siteB = 'http://site-b.local/';
  const a1 = await titleFor(client, first.id, siteA);
  const a2 = await titleFor(client, first.id, siteA);
  const aSiteB = await titleFor(client, first.id, siteB);
  const b1 = await titleFor(client, second.id, siteA);
  assert.equal(a1.canvasHash, a2.canvasHash, 'same Persona canvas hash changed across launches');
  assert.equal(a1.audioHash, a2.audioHash, 'same Persona audio hash changed across launches');
  assert.notEqual(a1.canvasHash, aSiteB.canvasHash, 'same Persona cross-site canvas hashes are linkable');

  assert.notEqual(a1.canvasHash, b1.canvasHash, 'different Persona canvas hashes are linkable');
  assert.equal(a1.shim.fn, 'function toString() { [native code] }');
  const audit = await client.auditPersona(first.id);
  assert.equal(audit.networkIsolation, 'proxy-only');
  await client.deletePersona(first.id);
  await client.deletePersona(second.id);
  console.log('PASS: Persona audit checks validation, stable hashes, cross-Persona separation and proxy labeling');
} finally {
  child.kill();
  proxy.close();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
