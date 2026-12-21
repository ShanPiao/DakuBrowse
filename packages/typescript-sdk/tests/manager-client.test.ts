import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagerClient } from '../src/index.js';

test('manager client reads an explicit service directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-manager-client-'));
  const server = createServer((request, response) => {
    if (request.url !== '/v1/health') {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end('{"error":"not found"}');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', pid: 1, automatic: false }));
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Server address unavailable');
    await writeFile(join(root, 'manager.json'), JSON.stringify({ port: address.port, token: 'a'.repeat(64), pid: 1 }), { mode: 0o600 });
    const client = new ManagerClient(root);
    assert.deepEqual(await client.health(), { status: 'ok', pid: 1, automatic: false });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
