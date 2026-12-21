#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ManagerClient, defaultUserAgent, detectHostCapabilities, platformForHost } from '../packages/typescript-sdk/dist/index.js';

const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-mcp-manager-'));
const orchestratorRoot = await mkdtemp(join(tmpdir(), 'mybrowser-mcp-containers-'));
const appDirectory = join(orchestratorRoot, 'shared-apps', 'relay', '1.0');
await mkdir(appDirectory, { recursive: true });
await writeFile(join(appDirectory, 'index.html'), '<!doctype html><title>relay</title><p>Visible content</p><a href="/docs">Guide</a><a hidden href="/hidden">Hidden</a><button id="go" onclick="document.title=\'clicked\'">Go</button><table><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr></table>');
const localManagerEnv = { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory, MYBROWSER_ORCHESTRATOR_ROOT: orchestratorRoot };
const mcpEnv = { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory,
  MYBROWSER_WSL_MANAGER_DIR: process.env.MYBROWSER_WSL_MANAGER_DIR ?? join(managerDirectory, 'missing-wsl') };
for (const env of [localManagerEnv, mcpEnv]) {
  delete env.MYBROWSER_BUNDLE_ROOT;
  delete env.MYBROWSER_BUNDLE_KEY;
  delete env.MYBROWSER_BUNDLE_PURPOSE;
}
const manager = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'),
  env: localManagerEnv,
  stdio: 'ignore'
});
const port = 18082;
const browserTarget = process.env.MYBROWSER_MCP_BROWSER_TARGET === 'wsl' ? 'wsl' : 'local';
let client;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['packages/mcp-server/dist/index.js'],
    cwd: resolve('.'),
    env: mcpEnv,
    stderr: 'pipe'
  });
  client = new Client({ name: 'mybrowser-mcp-smoke', version: '0.1.0' });
  await client.connect(transport);
  const tools = await client.listTools();
  assert(tools.tools.some(tool => tool.name === 'browser_observe'));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(result.content?.[0]?.text ?? 'MCP tool failed');
    return result;
  };
  const relay = await call('container_launch', {
    target: 'local', kind: 'linux', image: 'nginx:stable-alpine', ports: [{ containerPort: 80, hostPort: port }],
    sharedApps: [{ id: 'relay', version: '1.0', containerPath: '/usr/share/nginx/html' }]
  });
  const relayInfo = JSON.parse(relay.content[0].text);
  // Container startup can finish before nginx is ready to serve the fixture.
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.text()).includes('Visible content')) break;
    } catch { /* retry until the relay is ready */ }
    if (attempt >= 40) throw new Error('Relay fixture did not become ready');
    await new Promise(resolveWait => setTimeout(resolveWait, 250));
  }
  const browser = await call('browser_launch', { target: browserTarget, headless: true });
  const browserInfo = JSON.parse(browser.content[0].text);
  await call('browser_navigate', { target: browserTarget, instanceId: browserInfo.id, url: `http://127.0.0.1:${port}/` });
  const observed = await call('browser_observe', { target: browserTarget, instanceId: browserInfo.id });
  const text = observed.content.find(item => item.type === 'text')?.text ?? '';
  const json = JSON.parse(text.slice(text.indexOf('>') + 1, text.lastIndexOf('</untrusted_page_data')));
  const button = json.nodes.find(node => node.role === 'button' && node.name === 'Go');
  assert(button, 'MCP observe did not find the relay button');
  assert(observed.content.some(item => item.type === 'image'), 'MCP observe did not return the SoM image');
  await call('browser_act', { target: browserTarget, instanceId: browserInfo.id, action: 'click', refId: button.refId });
  const after = await call('browser_observe', { target: browserTarget, instanceId: browserInfo.id });
  const afterText = after.content.find(item => item.type === 'text')?.text ?? '';
  assert(afterText.includes('"title":"clicked"'));
  const pageRead = await call('page_read', { target: browserTarget, instanceId: browserInfo.id });
  assert(pageRead.content.some(item => item.type === 'text' && item.text.includes('Visible content')));
  const pageTable = await call('page_extract_table', { target: browserTarget, instanceId: browserInfo.id });
  assert(pageTable.content.some(item => item.type === 'text' && item.text.includes('"K"')));
  const pageCapture = await call('page_capture', { target: browserTarget, instanceId: browserInfo.id, externalTaskId: 'task-mcp' });
  assert(pageCapture.content.some(item => item.type === 'image'));
  assert(pageCapture.content.some(item => item.type === 'text' && item.text.includes('snap_')));
  const exec = await call('container_exec', { target: 'local', containerId: relayInfo.id, command: ['sh', '-c', 'echo mcp-container-ok'] });
  assert(exec.content.some(item => item.type === 'text' && item.text.includes('<untrusted_page_data')));
  await call('browser_stop', { target: browserTarget, instanceId: browserInfo.id });
  const host = detectHostCapabilities();
  const persona = await call('persona_create', {
    target: 'local',
    spec: {
      label: 'MCP Persona smoke', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
      timezone: 'America/Los_Angeles', egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: `http://127.0.0.1:${port}` },
      userAgent: defaultUserAgent(host.os, 159), uaCH: { platform: platformForHost(host.os), mobile: false }
    }
  });
  const personaInfo = JSON.parse(persona.content[0].text);
  const directory = JSON.parse((await call('persona_list', {})).content[0].text);
  assert.deepEqual(directory.personas, [{ id: personaInfo.id, label: 'MCP Persona smoke' }]);
  const personaValidation = JSON.parse((await call('persona_validate', { target: 'local', personaId: personaInfo.id })).content[0].text);
  assert.equal(personaValidation.ok, true, personaValidation.errors.join('; '));
  const personaAudit = JSON.parse((await call('persona_audit', { target: 'local', personaId: personaInfo.id })).content[0].text);
  assert.equal(personaAudit.networkIsolation, 'proxy-only');
  const personaLaunch = JSON.parse((await call('persona_launch', { target: 'local', personaId: personaInfo.id, headless: true })).content[0].text);
  assert.equal(personaLaunch.report.ok, true);
  const personaId = personaInfo.id;
  const instanceId = personaLaunch.instance.id;
  const url = 'http://relay.test/';
  try {
    await call('browser_navigate', { instanceId, url });
    const observe = async () => {
      const raw = (await call('persona_observe', { personaId })).content[0].text;
      assert(raw.startsWith('<untrusted_page_data'));
      return JSON.parse(raw.slice(raw.indexOf('>') + 1, raw.lastIndexOf('</untrusted_page_data')));
    };
    const page = await observe();
    assert(page.bodyText.includes('Visible content'));
    assert.deepEqual(page.links, [{ text: 'Guide', href: url + 'docs' }]);
    assert.equal(page.linksTruncated, false);
    const go = page.nodes.find(node => node.role === 'button' && node.name === 'Go');
    await call('persona_act', { personaId, action: 'click', refId: go.refId });
    assert.equal((await observe()).title, 'clicked');
  } finally {
    await call('persona_stop', { personaId });
  }
  await assert.rejects(call('persona_act', { personaId, action: 'scroll', deltaY: 10 }), /No matching/);
  const managerClient = new ManagerClient(managerDirectory);
  const events = (await managerClient.flightEvents()).slice(-10);
  assert.deepEqual(events.map(e => e.action), ['persona_create', 'persona_list', 'persona_validate',
    'persona_audit', 'persona_launch', 'browser_navigate', 'persona_observe', 'persona_act', 'persona_observe', 'persona_stop']);
  assert(events.slice(4).every(e => e.instanceId === instanceId && e.personaId === personaId && e.status < 300));
  assert.doesNotMatch(JSON.stringify(events), /Visible content|socks5|profileSecret/);
  assert(!(await managerClient.list()).some(i => i.id === instanceId));
  await call('container_stop', { target: 'local', containerId: relayInfo.id });
  console.log('PASS: MCP stdio tools launch relay/browser, manage Persona, observe, act and clean up');
} finally {
  await client?.close().catch(() => undefined);
  manager.kill();
  await rm(managerDirectory, { recursive: true, force: true });
  await rm(orchestratorRoot, { recursive: true, force: true });
}
