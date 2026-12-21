#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ssh2 from 'ssh2';
import { startGateway } from '../packages/typescript-sdk/dist/gateway.js';

const { Server } = ssh2;
const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-gateway-'));
const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const privateKeyPath = join(directory, 'id_rsa');
await writeFile(privateKeyPath, keyPair.privateKey, { mode: 0o600 });
const hostKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
}).privateKey;
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root, env: { ...process.env, MYBROWSER_MANAGER_DIR: directory }, stdio: 'ignore', windowsHide: true
});
let address;
let gateway;
let sshServer;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  sshServer = new Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => undefined);
    client.on('authentication', context => {
      if (context.method === 'publickey' && context.username === 'tester') context.accept();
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
  gateway = await startGateway({
    port: 0,
    distPath: join(root, 'packages', 'web-console', 'dist'),
    knownHostsPath: join(directory, 'known-hosts.json'),
    secret: 'gateway-test-secret'
  });
  const page = await fetch(gateway.url + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /DakuBrowse Console|DakuBrowse/);
  assert.equal((await fetch(gateway.url + '/gateway/tunnels', {
    headers: { Origin: 'http://tauri.localhost' }
  })).status, 403);
  assert.equal((await fetch(gateway.url + '/gateway/tunnels', {
    headers: { Origin: 'tauri://localhost', 'X-MyBrowser-Gateway-Secret': 'wrong' }
  })).status, 403);
  assert.equal((await fetch(gateway.url + '/gateway/tunnels', {
    headers: { Origin: 'tauri://localhost', 'X-MyBrowser-Gateway-Secret': 'gateway-test-secret' }
  })).status, 200);
  assert.equal((await fetch(gateway.url + '/gateway/tunnels', {
    method: 'OPTIONS',
    headers: { Origin: 'http://tauri.localhost', 'Access-Control-Request-Headers': 'x-mybrowser-gateway-secret' }
  })).status, 204);
  const created = await fetch(gateway.url + '/gateway/tunnels', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: '127.0.0.1', port: sshServer.address().port, username: 'tester', privateKeyPath, remotePort: address.port })
  });
  assert.equal(created.status, 201);
  const tunnel = await created.json();
  assert.match(tunnel.localUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(tunnel.hostHash, /^[0-9a-f]{64}$/);
  const health = await fetch(tunnel.localUrl + '/v1/health', { headers: { Authorization: `Bearer ${address.token}` } });
  assert.equal(health.status, 200);
  const listed = await (await fetch(gateway.url + '/gateway/tunnels')).json();
  assert.equal(listed.tunnels.length, 1);
  assert.equal(listed.tunnels[0].localUrl, tunnel.localUrl);
  const closed = await fetch(gateway.url + '/gateway/tunnels/' + tunnel.id, { method: 'DELETE' });
  assert.equal(closed.status, 200);
  await assert.rejects(fetch(tunnel.localUrl + '/v1/health'));
  assert.equal((await (await fetch(gateway.url + '/gateway/tunnels')).json()).tunnels.length, 0);
  console.log('PASS: gateway serves console, creates Host-pinned tunnel and releases the local port');
} finally {
  await gateway?.close().catch(() => undefined);
  sshServer?.close();
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
