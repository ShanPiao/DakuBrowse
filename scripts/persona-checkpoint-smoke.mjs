#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import {
  ManagerClient, defaultUserAgent, detectHostCapabilities, platformForHost
} from '../packages/typescript-sdk/dist/index.js';

const socks = createServer(socket => {
  let phase = 'greeting';
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    if (phase === 'greeting') {
      if (pending.length < 2 || pending.length < 2 + pending[1]) return;
      pending = pending.subarray(2 + pending[1]);
      socket.write(Buffer.from([5, 0]));
      phase = 'request';
    }
    if (phase === 'request') {
      if (pending.length < 4) return;
      const type = pending[3];
      let offset = 4;
      if (type === 1) offset = 8;
      else if (type === 3) { if (pending.length < 5) return; offset = 5 + pending[4]; }
      else { socket.destroy(); return; }
      if (pending.length < offset + 2) return;
      pending = pending.subarray(offset + 2);
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      phase = 'http';
    }
    if (phase === 'http' && pending.includes(Buffer.from('\r\n\r\n'))) {
      phase = 'done';
      pending = Buffer.alloc(0);
      const body = '<!doctype html><title>checkpoint fixture</title><h1>Checkpoint fixture</h1>';
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
  });
});
await new Promise(resolveListen => socks.listen(0, '127.0.0.1', resolveListen));
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-checkpoint-smoke-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'), env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory }, stdio: 'ignore'
});
let prepared;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { prepared = JSON.parse(await readFile(join(managerDirectory, 'manager.json'), 'utf8')); break; }
    catch { await delay(100); }
  }
  assert.ok(prepared?.token, 'manager did not start');
  const base = `http://127.0.0.1:${prepared.port}`;
  const request = async (path, method = 'GET', body) => fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${prepared.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000)
  });
  const json = async (response) => {
    const value = await response.json();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value;
  };
  const client = new ManagerClient(managerDirectory);
  const host = detectHostCapabilities();
  const persona = await client.createPersona({
    label: 'checkpoint smoke', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: `socks5://127.0.0.1:${socks.address().port}` },
    userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
  });
  const openProfile = async (id) => {
    const launched = await client.launchPersona(id, true);
    let lastError;
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        const state = await readProfile(launched.instance.profilePath);
        const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${state.port}`);
        const page = cdp.contexts()[0].pages()[0] ?? await cdp.contexts()[0].newPage();
        return { instance: launched.instance, cdp, page };
      } catch (error) {
        lastError = error;
        if (error?.code !== 'ECONNREFUSED') throw error;
        await delay(100);
      }
    }
    throw lastError;
  };
  const readProfile = async (profilePath) => {
    const content = await readFile(join(profilePath, 'DevToolsActivePort'), 'utf8');
    return { port: Number(content.split(/\r?\n/)[0]) };
  };
  const stopProfile = async (opened) => {
    await opened.cdp.close().catch(() => undefined);
    return client.stop(opened.instance.id);
  };
  const currentPage = (cdp) => {
    const pages = cdp.contexts()[0].pages();
    return pages[pages.length - 1];
  };
  const setState = async (page, value) => {
    await page.evaluate(marker => {
      localStorage.setItem('ckpt-marker', marker);
      document.cookie = `ckpt_cookie=${marker}; path=/; max-age=3600`;
    }, value);
  };
  const stateOf = async (page) => page.evaluate(() => ({
    local: localStorage.getItem('ckpt-marker'),
    cookie: document.cookie.includes('ckpt_cookie=')
  }));

  let opened = await openProfile(persona.id);
  await client.navigate(opened.instance.id, 'http://ckpt.test/');
  opened.page = currentPage(opened.cdp);
  await setState(opened.page, 'original');
  assert.deepEqual(await stateOf(opened.page), { local: 'original', cookie: true });
  await stopProfile(opened);

  const created = await json(await request(`/v1/personas/${persona.id}/checkpoints`, 'POST', { label: 'baseline' }));
  const ckpt = created.checkpoint;
  assert.match(ckpt.ckptId, /^ckpt_[0-9a-f]{16}$/);
  assert.match(ckpt.sha256, /^[0-9a-f]{64}$/);
  assert.ok(ckpt.sizeBytes > 0);
  assert.equal((await json(await request(`/v1/personas/${persona.id}/checkpoints`))).checkpoints.length, 1);
  const archive = join(managerDirectory, 'checkpoints', persona.id, ckpt.ckptId, 'profile.tar.gz');
  const listing = (await promisify(execFile)('tar', ['-tzf', archive], { windowsHide: true })).stdout;
  const entries = listing.split(/\r?\n/).filter(Boolean);
  for (const forbidden of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'LOCK', 'DevToolsActivePort']) {
    assert.equal(entries.some(entry => entry.split('/').at(-1) === forbidden), false, `checkpoint kept ${forbidden}`);
  }
  assert.equal(entries.some(entry => /\/(Cache|Code Cache|GPUCache|GrShaderCache|ShaderCache)(\/|$)/.test(entry)), false,
    'checkpoint kept a Chromium cache directory');

  opened = await openProfile(persona.id);
  const busy = await request(`/v1/personas/${persona.id}/checkpoints`, 'POST', {});
  assert.equal(busy.status, 409);
  await client.navigate(opened.instance.id, 'http://ckpt.test/');
  opened.page = currentPage(opened.cdp);
  await setState(opened.page, 'tampered');
  await stopProfile(opened);

  await json(await request(`/v1/personas/${persona.id}/checkpoints/${ckpt.ckptId}/restore`, 'POST', {}));
  opened = await openProfile(persona.id);
  await client.navigate(opened.instance.id, 'http://ckpt.test/');
  opened.page = currentPage(opened.cdp);
  assert.deepEqual(await stateOf(opened.page), { local: 'original', cookie: true });
  await stopProfile(opened);

  const cloned = await json(await request(
    `/v1/personas/${persona.id}/checkpoints/${ckpt.ckptId}/clone`, 'POST', { label: 'clone', preserveFingerprint: true }
  ));
  const clonedId = cloned.persona.id;
  opened = await openProfile(clonedId);
  await client.navigate(opened.instance.id, 'http://ckpt.test/');
  opened.page = currentPage(opened.cdp);
  assert.deepEqual(await stateOf(opened.page), { local: 'original', cookie: true });
  await setState(opened.page, 'clone-only');
  await stopProfile(opened);

  opened = await openProfile(persona.id);
  await client.navigate(opened.instance.id, 'http://ckpt.test/');
  opened.page = currentPage(opened.cdp);
  assert.deepEqual(await stateOf(opened.page), { local: 'original', cookie: true });
  await stopProfile(opened);

  assert.equal((await request(`/v1/personas/${persona.id}/checkpoints/${ckpt.ckptId}`, 'DELETE')).status, 200);
  const events = (await json(await request('/v1/flight/events'))).events;
  assert.ok(events.some(event => event.action === 'persona_checkpoint_create'));
  assert.ok(events.some(event => event.action === 'persona_checkpoint_restore'));
  assert.ok(events.some(event => event.action === 'persona_checkpoint_clone'));
  assert.ok(events.some(event => event.action === 'persona_checkpoint_delete'));
  await client.deletePersona(clonedId);
  await client.deletePersona(persona.id);
  console.log('PASS: Persona checkpoint create, busy conflict, restore, clone and audit events');
} finally {
  child.kill();
  socks.close();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
