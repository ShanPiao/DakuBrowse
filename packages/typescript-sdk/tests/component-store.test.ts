import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ComponentStore, ComponentStoreError, componentPackageSigningBytes, type ComponentPackageInput
} from '../src/index.js';

// These fixtures use an ephemeral loopback HTTP server. The production default
// remains to reject loopback/private addresses; see network-guard.test.ts.
process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK = '1';

function makePackage(url: string, artifact: Buffer, id = 'linux-demo', version = '1.2.3') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const base = {
    id, name: 'Linux demo', version, kind: 'linux-wasm', fileName: 'linux-demo.tar.zst',
    url, sizeBytes: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex')
  };
  const signature = sign(null, componentPackageSigningBytes(base), privateKey).toString('base64');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    package: { ...base, signature } as ComponentPackageInput
  };
}

test('component store downloads, verifies, resumes, runs and uninstalls', async () => {
  const artifact = Buffer.from('verified component artifact '.repeat(256));
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.headers.range ?? 'full');
    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      const body = artifact.subarray(start);
      response.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${artifact.length - 1}/${artifact.length}`,
        'Content-Length': body.length
      });
      response.end(body);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': artifact.length });
    response.end(artifact);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address missing');
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-component-store-'));
  try {
    const url = `http://127.0.0.1:${address.port}/artifact`;
    const { publicKeyPem, package: pkg } = makePackage(url, artifact);
    const store = new ComponentStore(root, { publicKeyPem });
    await mkdir(join(root, '.downloads'), { recursive: true });
    await writeFile(join(root, '.downloads', `${pkg.id}-${pkg.version}.part`), artifact.subarray(0, 1000));

    const installed = await store.install(pkg);
    assert.equal(installed.state, 'installed');
    assert.ok(requests.includes('bytes=1000-'));
    assert.equal(await store.stateOf(pkg.id), 'installed');
    assert.equal(await store.verify(pkg.id), true);
    assert.deepEqual(await readFile(installed.artifactPath!), artifact);

    const running = await store.markRunning(pkg.id, true);
    assert.equal(running.state, 'running');
    await assert.rejects(() => store.uninstall(pkg.id), ComponentStoreError);
    await store.markRunning(pkg.id, false);
    await store.uninstall(pkg.id);
    assert.equal(await store.stateOf(pkg.id), 'not_installed');
    await assert.rejects(() => stat(installed.artifactPath!));
    const saved = JSON.parse(await readFile(join(root, 'store.json'), 'utf8')) as unknown[];
    assert.deepEqual(saved, []);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('component store rejects tampered metadata and artifact digests', async () => {
  const artifact = Buffer.from('component body');
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-component-store-bad-'));
  const server = createServer((_request, response) => response.end(Buffer.from('tampered body')));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server address missing');
    const url = `http://127.0.0.1:${address.port}/artifact`;
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const base = {
      id: 'bad-demo', name: 'Bad demo', version: '1.0.0', kind: 'linux-wasm', fileName: 'bad.bin',
      url, sizeBytes: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex')
    };
    const signature = sign(null, componentPackageSigningBytes(base), privateKey).toString('base64');
    const store = new ComponentStore(root, { publicKeyPem });

    await assert.rejects(() => store.install({ ...base, signature: 'AA==' }), ComponentStoreError);
    assert.equal(await store.stateOf('bad-demo'), 'not_installed');

    await assert.rejects(() => store.install({ ...base, signature }), ComponentStoreError);
    assert.equal(await store.stateOf('bad-demo'), 'error');
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
