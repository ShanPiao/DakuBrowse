#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function connect(entry) {
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-mcp-role-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: resolve('.'),
    env: { ...process.env, MYBROWSER_MANAGER_DIR: directory },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'mybrowser-mcp-role-smoke', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

let readonly;
let ops;
try {
  readonly = await connect('packages/mcp-server/dist/readonly.js');
  const readonlyTools = (await readonly.listTools()).tools.map(tool => tool.name);
  assert(readonlyTools.includes('browser_observe'));
  assert.equal(readonlyTools.some(name => name.startsWith('container_')), false);
  const denied = await readonly.callTool({ name: 'container_exec', arguments: {
    target: 'local', containerId: '00000000-0000-0000-0000-000000000000', command: ['id']
  } });
  assert.equal(denied.isError, true);
  assert.match(denied.content?.[0]?.text ?? '', /not allowed for MCP role readonly/);

  ops = await connect('packages/mcp-server/dist/ops.js');
  const opsTools = (await ops.listTools()).tools.map(tool => tool.name);
  assert(opsTools.length > 0);
  assert.equal(opsTools.every(name => name.startsWith('container_')), true);
  console.log('PASS: MCP readonly cannot call container tools; ops only exposes container tools');
} finally {
  await readonly?.close().catch(() => undefined);
  await ops?.close().catch(() => undefined);
}
