#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const requests = [];
const socks = createServer(socket => {
  let phase = 'greeting';
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    if (phase === 'greeting') {
      if (pending.length < 2) return;
      const length = 2 + pending[1];
      if (pending.length < length) return;
      pending = pending.subarray(length);
      socket.write(Buffer.from([5, 0]));
      phase = 'request';
    }
    if (phase === 'request') {
      if (pending.length < 5) return;
      const addressType = pending[3];
      let offset = 4;
      let host = '';
      if (addressType === 1) { host = `${pending[4]}.${pending[5]}.${pending[6]}.${pending[7]}`; offset = 8; }
      else if (addressType === 3) { const length = pending[4]; if (pending.length < 5 + length + 2) return; host = pending.subarray(5, 5 + length).toString('utf8'); offset = 5 + length; }
      else { socket.destroy(); return; }
      if (pending.length < offset + 2) return;
      requests.push(host);
      pending = pending.subarray(offset + 2);
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      phase = 'http';
    }
    if (phase === 'http' && pending.includes(Buffer.from('\r\n\r\n'))) {
      phase = 'done';
      pending = Buffer.alloc(0);
      const body = '<!doctype html><title>socks proxied</title>';
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
  });
});
await new Promise(resolveListen => socks.listen(0, '127.0.0.1', resolveListen));
const socksPort = socks.address().port;
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-socks-manager-'));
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
    proxy: { server: `socks5://127.0.0.1:${socksPort}` }
  });
  await client.navigate(instance.id, 'http://proxy-test.invalid/');
  assert(requests.includes('proxy-test.invalid'), 'SOCKS5 request did not carry the target hostname');
  const observed = await client.observe(instance.id);
  assert.equal(observed.title, 'socks proxied');
  console.log('PASS: profile SOCKS5 proxy receives the target hostname and serves the page');
  await client.stop(instance.id);
} finally {
  child.kill();
  socks.close();
  await rm(managerDirectory, { recursive: true, force: true });
}
