import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP server exposes the browser and container tool surface', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    cwd: resolve('.'),
    env: { ...process.env, MYBROWSER_MANAGER_DIR: resolve('artifacts/mcp-unused-manager') },
    stderr: 'ignore'
  });
  const client = new Client({ name: 'mcp-contract-test', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    for (const name of ['persona_list', 'persona_act', 'persona_create', 'persona_validate', 'persona_launch', 'persona_observe', 'persona_audit', 'persona_stop',
      'browser_launch', 'browser_navigate', 'browser_observe', 'browser_act', 'browser_await_human',
      'browser_export_skill', 'browser_replay_skill', 'browser_solve_challenge', 'browser_stop',
      'container_launch', 'container_exec', 'container_snapshot_create', 'container_snapshot_restore', 'container_network_shape', 'container_stop']) {
      assert(names.has(name), 'missing MCP tool: ' + name);
    }
    assert(tools.find(tool => tool.name === 'browser_observe')?.description?.includes('UNTRUSTED_PAGE_OBSERVATION'));
    assert(tools.find(tool => tool.name === 'container_exec')?.description?.includes('UNTRUSTED_CONTAINER_OUTPUT'));
  } finally {
    await client.close();
  }
});
