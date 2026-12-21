#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const port = 18765;
const child = spawn(process.execPath, ['packages/mcp-server/dist/index.js', '--sse'], {
  cwd: resolve('.'),
  env: { ...process.env, MYBROWSER_MCP_PORT: String(port) },
  stdio: ['ignore', 'ignore', 'pipe']
});
let ready = false;
child.stderr.on('data', chunk => { if (String(chunk).includes('MCP SSE server listening')) ready = true; });
let client;
try {
  for (let attempt = 0; attempt < 100 && !ready; attempt++) await new Promise(resolveWait => setTimeout(resolveWait, 50));
  assert(ready, 'MCP SSE server did not start');
  const transport = new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`));
  client = new Client({ name: 'mybrowser-mcp-sse-smoke', version: '0.1.0' });
  await client.connect(transport);
  const tools = await client.listTools();
  assert(tools.tools.some(tool => tool.name === 'browser_observe'));
  console.log('PASS: MCP SSE transport lists the lab tools');
} finally {
  await client?.close().catch(() => undefined);
  child.kill();
}
