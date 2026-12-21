#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const distro = process.env.MYBROWSER_WSL_DISTRO ?? 'MyBrowserBuild';
const node = process.env.MYBROWSER_WSL_NODE ?? '/mybrowser/checkout/src/third_party/node/linux/node-linux-x64/bin/node';
const helper = process.env.MYBROWSER_WSL_NETNS_HELPER ?? toWslPath(resolve('scripts/wsl-netns-helper.mjs'));
const ids = ['smoke-a', 'smoke-b'];
const subnets = ['10.201.1.0/24', '10.201.2.0/24'];

function toWslPath(path) {
  const match = /^([A-Za-z]):\\(.*)$/.exec(path);
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}` : path.replace(/\\/g, '/');
}

function wsl(args, allowFailure = false) {
  const result = spawnSync('wsl.exe', ['-d', distro, '-u', 'root', '--exec', ...args], { encoding: 'utf8' });
  if (!allowFailure && result.status !== 0) throw new Error(result.stderr || result.stdout || `wsl failed: ${args.join(' ')}`);
  return result;
}

if (process.platform === 'win32' && !existsSync('C:\\Windows\\System32\\wsl.exe')) {
  console.log('SKIP: WSL is not installed');
  process.exit(0);
}
if (process.platform === 'win32') {
  const probe = spawnSync('wsl.exe', ['-d', distro, '--exec', 'true'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    console.log(`SKIP: WSL distribution ${distro} is unavailable`);
    process.exit(0);
  }
}

const cleanup = () => {
  for (const id of ids) wsl([node, helper, 'destroy', '--id', id, '--mode', 'mock'], true);
};

try {
  cleanup();
  for (let index = 0; index < ids.length; index++) {
    const result = wsl([node, helper, 'create', '--id', ids[index], '--mode', 'mock', '--subnet', subnets[index]]);
    assert.match(result.stdout, new RegExp(`netns=mb-p-${ids[index]}`));
  }
  const observations = ids.map((id, index) => {
    const result = wsl(['ip', 'netns', 'exec', `mb-p-${id}`, 'sh', '-c', 'ip -4 -o addr show; cat /etc/netns/mb-p-' + id + '/resolv.conf']);
    assert.match(result.stdout, new RegExp(`10\\.201\\.${index + 1}\\.2/24`));
    assert.match(result.stdout, new RegExp(`nameserver 10\\.201\\.${index + 1}\\.1`));
    return result.stdout;
  });
  assert.notEqual(observations[0], observations[1], 'mock netns observations are not isolated');
  cleanup();
  const remaining = wsl(['ip', 'netns', 'list']).stdout;
  assert.doesNotMatch(remaining, /mb-p-smoke-[ab]/);
  console.log('PASS: two WSL mock netns have independent veth subnets, resolvers, and clean teardown');
} finally {
  cleanup();
}
