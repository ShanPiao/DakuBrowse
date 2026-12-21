#!/usr/bin/env node
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createConnection } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
const { Server } = ssh2;
import { openTunnel, probeTunnel } from '../packages/typescript-sdk/dist/index.js';

const directory = await mkdtemp(join(tmpdir(), 'mybrowser-ssh-tunnel-'));
const target = createHttpServer((_request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.end('{"status":"ok","through":"ssh-tunnel"}');
});
await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
const targetPort = target.address().port;
const hostKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
}).privateKey;
let sshServer;
let tunnel;
try {
  sshServer = new Server({ hostKeys: [hostKey] }, client => {
    client.on('authentication', context => {
      if (context.method === 'password' && context.username === 'tester' && context.password === 'secret') context.accept();
      else context.reject();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== '127.0.0.1' || info.destPort !== targetPort) { reject(); return; }
        const stream = accept();
        const socket = createConnection(targetPort, '127.0.0.1');
        socket.on('error', () => stream.close());
        stream.on('error', () => socket.destroy());
        socket.on('close', () => stream.close());
        stream.on('close', () => socket.destroy());
        socket.pipe(stream).pipe(socket);
      });
    });
  });
  await new Promise(resolve => sshServer.listen(0, '127.0.0.1', resolve));
  const sshPort = sshServer.address().port;
  const knownHostsPath = join(directory, 'known-hosts.json');
  tunnel = await openTunnel({
    host: '127.0.0.1', port: sshPort, username: 'tester', password: 'secret',
    remotePort: targetPort, knownHostsPath, readyTimeout: 5000
  });
  assert.equal(tunnel.status, 'open');
  assert.ok(tunnel.localPort > 0);
  const response = await probeTunnel(tunnel);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', through: 'ssh-tunnel' });
  const pins = JSON.parse(await readFile(knownHostsPath, 'utf8'));
  assert.match(Object.values(pins)[0], /^[0-9a-f]{64}$/);
  await tunnel.close();
  assert.equal(tunnel.status, 'closed');
  await assert.rejects(fetch(`http://127.0.0.1:${tunnel.localPort}/`));

  const secondKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  }).privateKey;
  await new Promise(resolve => sshServer.close(resolve));
  sshServer = new Server({ hostKeys: [secondKey] }, client => {
    client.on('error', () => undefined);
    client.on('authentication', context => context.accept());
  });
  await new Promise((resolve, reject) => {
    sshServer.once('error', reject);
    sshServer.listen(sshPort, '127.0.0.1', resolve);
  });
  await assert.rejects(openTunnel({
    host: '127.0.0.1', port: sshPort, username: 'tester', password: 'secret',
    remotePort: targetPort, knownHostsPath, readyTimeout: 3000
  }), /Host|key|verification|denied/i);
  console.log('PASS: SSH tunnel forwards traffic, pins the host key and rejects a changed key');
} finally {
  await tunnel?.close().catch(() => undefined);
  sshServer?.close();
  target.close();
  await rm(directory, { recursive: true, force: true });
}
