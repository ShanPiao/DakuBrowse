#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ssh2 from 'ssh2';
import { openTunnel } from '../packages/typescript-sdk/dist/index.js';

const { Server } = ssh2;
const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-ssh-manager-'));
const managerEnv = { ...process.env, MYBROWSER_MANAGER_DIR: directory };
for (const key of ['MYBROWSER_BUNDLE_ROOT', 'MYBROWSER_BUNDLE_KEY', 'MYBROWSER_BUNDLE_PURPOSE']) delete managerEnv[key];
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root, env: managerEnv, stdio: 'ignore', windowsHide: true
});
const hostKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
}).privateKey;
let sshServer;
let tunnel;
try {
  let address;
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8'));
      break;
    } catch {
      await new Promise(resolveWait => setTimeout(resolveWait, 100));
    }
  }
  assert.ok(address?.port && address?.token, 'manager did not start');
  sshServer = new Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => undefined);
    client.on('authentication', context => {
      if (context.method === 'password' && context.username === 'tester' && context.password === 'secret') context.accept();
      else context.reject();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== '127.0.0.1' || info.destPort !== address.port) { reject(); return; }
        const stream = accept();
        const socket = createConnection(address.port, '127.0.0.1');
        socket.on('error', () => stream.close());
        stream.on('error', () => socket.destroy());
        socket.on('close', () => stream.close());
        stream.on('close', () => socket.destroy());
        socket.pipe(stream).pipe(socket);
      });
    });
  });
  await new Promise(resolveListen => sshServer.listen(0, '127.0.0.1', resolveListen));
  tunnel = await openTunnel({
    host: '127.0.0.1', port: sshServer.address().port, username: 'tester', password: 'secret',
    remotePort: address.port, knownHostsPath: join(directory, 'known-hosts.json'), readyTimeout: 5000
  });
  const base = `http://127.0.0.1:${tunnel.localPort}`;
  const health = await fetch(base + '/v1/health', {
    headers: { Authorization: `Bearer ${address.token}` }, signal: AbortSignal.timeout(5000)
  });
  assert.equal(health.status, 200);
  const ticketResponse = await fetch(base + '/v1/ws-ticket', {
    method: 'POST', headers: { Authorization: `Bearer ${address.token}` }, signal: AbortSignal.timeout(5000)
  });
  assert.equal(ticketResponse.status, 200);
  const ticket = await ticketResponse.json();
  const sse = await fetch(base + `/v1/events?ticket=${encodeURIComponent(ticket.ticket)}`, {
    signal: AbortSignal.timeout(5000)
  });
  assert.equal(sse.status, 200);
  const reader = sse.body.getReader();
  const initial = await reader.read();
  assert.match(new TextDecoder().decode(initial.value), /event: ready/);
  await reader.cancel().catch(() => undefined);
  console.log('PASS: SSH tunnel reaches Manager health, ws-ticket and SSE');
} finally {
  await tunnel?.close().catch(() => undefined);
  sshServer?.close();
  manager.kill('SIGKILL');
  await rm(directory, { recursive: true, force: true });
}
