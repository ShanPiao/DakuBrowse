#!/usr/bin/env node
/**
 * WSL2 worker helper for a Persona network namespace.
 *
 * Usage:
 *   node scripts/wsl-netns-helper.mjs create --id <id> --endpoint <wireguard.conf> [--ipv6 off]
 *   node scripts/wsl-netns-helper.mjs create --id <id> --mode mock --subnet 10.201.1.0/24
 *   node scripts/wsl-netns-helper.mjs exec --id <id> -- <command> [args...]
 *   node scripts/wsl-netns-helper.mjs destroy --id <id> [--endpoint <wireguard.conf> | --mode mock]
 *
 * The endpoint is a WireGuard profile path. DNS from its DNS= lines is written
 * to /etc/netns/mb-p-<id>/resolv.conf so the browser inside the namespace does
 * not fall back to the host resolver.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const command = argv[0];
const option = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const id = option('id');
if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,55}$/.test(id)) throw new Error('Invalid Persona id');
const namespace = `mb-p-${id}`;
const endpoint = option('endpoint');
const mode = option('mode') ?? 'wireguard';
const subnet = option('subnet');
const ipv6 = option('ipv6') ?? 'off';
const transparentProxyRaw = option('transparent-proxy');
const hasTransparentProxy = argv.includes('--transparent-proxy');
function validIpv4(value) {
  const parts = value.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function parseTransparentProxy(raw) {
  if (!raw || raw !== raw.trim() || /[\s;|&`$()<>"'\\]/.test(raw)) {
    throw new Error('Invalid --transparent-proxy address');
  }
  let host;
  let portText;
  if (raw.startsWith('[')) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(raw);
    if (!match || match[1] !== '::1') throw new Error('Invalid --transparent-proxy address');
    host = '[::1]';
    portText = match[2];
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon <= 0 || raw.indexOf(':') !== colon) throw new Error('Invalid --transparent-proxy address');
    host = raw.slice(0, colon);
    portText = raw.slice(colon + 1);
    if (!(host.toLowerCase() === 'localhost' || validIpv4(host))) {
      throw new Error('--transparent-proxy host must be localhost, 127.0.0.1 or an IPv4 address');
    }
  }
  if (!/^\d+$/.test(portText)) throw new Error('Invalid --transparent-proxy port');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --transparent-proxy port');
  return `${host}:${port}`;
}
if (hasTransparentProxy && !transparentProxyRaw) throw new Error('--transparent-proxy requires host:port');
const transparentProxy = transparentProxyRaw ? parseTransparentProxy(transparentProxyRaw) : undefined;
const run = (file, args, allowed = [0]) => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (allowed.includes(error.status)) return '';
    throw error;
  }
};
const netns = (args) => run('ip', ['netns', 'exec', namespace, ...args]);

function ensureNamespace() {
  if (!run('ip', ['netns', 'list'], [0]).split('\n').some(line => line.split(/\s+/)[0] === namespace)) {
    run('ip', ['netns', 'add', namespace]);
  }
  netns(['ip', 'link', 'set', 'lo', 'up']);
}

function configureEndpoint() {
  if (!endpoint || !existsSync(endpoint)) throw new Error('--endpoint must point to a WireGuard profile');
  const config = readFileSync(endpoint, 'utf8');
  const dns = config.split(/\r?\n/)
    .find(line => /^\s*DNS\s*=/i.test(line))?.split('=').slice(1).join('=').trim();
  mkdirSync(`/etc/netns/${namespace}`, { recursive: true });
  writeFileSync(`/etc/netns/${namespace}/resolv.conf`,
    `${dns ? dns.split(',').map(value => `nameserver ${value.trim()}`).join('\n') : '# no DNS= line in endpoint'}\n`, { mode: 0o644 });
  netns(['wg-quick', 'up', endpoint]);
  if (ipv6 === 'off') {
    run('ip', ['netns', 'exec', namespace, 'sysctl', '-w', 'net.ipv6.conf.all.disable_ipv6=1']);
    run('ip', ['netns', 'exec', namespace, 'sysctl', '-w', 'net.ipv6.conf.default.disable_ipv6=1']);
  }
}

function configureMock() {
  if (!subnet || !/^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(subnet)) throw new Error('--subnet is required in mock mode');
  const [base, prefix] = subnet.split('/');
  const octets = base.split('.').map(Number);
  if (octets.some(value => value < 0 || value > 255) || Number(prefix) !== 24) throw new Error('mock mode currently requires an IPv4 /24 subnet');
  const gateway = `${octets[0]}.${octets[1]}.${octets[2]}.1`;
  const address = `${octets[0]}.${octets[1]}.${octets[2]}.2`;
  const hostLink = `v${id.slice(0, 12)}`;
  const peer = `p${id.slice(0, 12)}`;
  run('ip', ['link', 'add', hostLink, 'type', 'veth', 'peer', 'name', peer]);
  run('ip', ['link', 'set', peer, 'netns', namespace]);
  run('ip', ['addr', 'add', `${gateway}/24`, 'dev', hostLink]);
  run('ip', ['link', 'set', hostLink, 'up']);
  netns(['ip', 'addr', 'add', `${address}/24`, 'dev', peer]);
  netns(['ip', 'link', 'set', peer, 'up']);
  netns(['ip', 'route', 'add', 'default', 'via', gateway]);
  mkdirSync(`/etc/netns/${namespace}`, { recursive: true });
  writeFileSync(`/etc/netns/${namespace}/resolv.conf`, `nameserver ${gateway}\n`, { mode: 0o644 });
  if (ipv6 === 'off') {
    run('ip', ['netns', 'exec', namespace, 'sysctl', '-w', 'net.ipv6.conf.all.disable_ipv6=1']);
    run('ip', ['netns', 'exec', namespace, 'sysctl', '-w', 'net.ipv6.conf.default.disable_ipv6=1']);
  }
}

function destroyNamespace() {
  if (mode === 'wireguard' && endpoint && existsSync(endpoint)) {
    try { netns(['wg-quick', 'down', endpoint]); } catch { /* already gone */ }
  }
  run('ip', ['netns', 'del', namespace], [0]);
  run('ip', ['link', 'del', `v${id.slice(0, 12)}`], [0, 1]);
  run('rm', ['-rf', `/etc/netns/${namespace}`]);
}

if (command === 'create') {
  ensureNamespace();
  if (mode === 'mock') configureMock();
  else configureEndpoint();
  if (transparentProxy) {
    mkdirSync(`/etc/netns/${namespace}`, { recursive: true });
    writeFileSync(`/etc/netns/${namespace}/transparent-proxy.json`,
      JSON.stringify({ proxy: transparentProxy }) + '\n', { mode: 0o600 });
  }
  process.stdout.write(`netns=${namespace} dns=${dnsPath(namespace)}${transparentProxy ? ` transparentProxy=${transparentProxy}` : ''}\n`);
} else if (command === 'exec') {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator + 1 >= argv.length) throw new Error('exec requires -- <command> [args...]');
  const result = spawnSync('ip', ['netns', 'exec', namespace, ...argv.slice(separator + 1)], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} else if (command === 'destroy') {
  destroyNamespace();
  process.stdout.write(`netns=${namespace} removed\n`);
} else {
  throw new Error('Usage: wsl-netns-helper.mjs create|exec|destroy --id <id>');
}

function dnsPath(name) { return `/etc/netns/${name}/resolv.conf`; }
