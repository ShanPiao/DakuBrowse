#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const hits = [];
const proxy = createServer((request, response) => {
  hits.push(request.url ?? '');
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>proxied</title><h1>through proxy</h1>');
});
await new Promise(resolveListen => proxy.listen(0, '127.0.0.1', resolveListen));
const proxyPort = proxy.address().port;
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-proxy-manager-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'),
  env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory },
  stdio: 'ignore'
});
try {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDirectory);
  const instance = await client.launch({
    headless: true,
    proxy: { server: `http://127.0.0.1:${proxyPort}` }
  });
  await client.navigate(instance.id, 'http://proxy-test.invalid/');
  assert(hits.some(url => url.includes('proxy-test.invalid')), 'request did not use the configured HTTP proxy');
  const observed = await client.observe(instance.id);
  assert.equal(observed.title, 'proxied');
  console.log('PASS: profile proxy carries navigation through the configured HTTP proxy');
  await client.stop(instance.id);
} finally {
  child.kill();
  proxy.close();
  await rm(managerDirectory, { recursive: true, force: true });
}
