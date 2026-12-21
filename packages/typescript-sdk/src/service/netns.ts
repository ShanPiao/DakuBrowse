import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { PersonaValidationError } from '../index.js';

export function netnsHelperPath(): string {
  return process.env.MYBROWSER_NETNS_HELPER ?? resolve(process.cwd(), 'scripts', 'wsl-netns-helper.mjs');
}

function validIpv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** Strictly parse the netns transparent-proxy host:port; reject shell syntax. */
export function parseNetnsTransparentProxy(raw?: string): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw !== raw.trim() || /[\s;|&`$()<>"'\\]/.test(raw)) {
    throw new Error('MYBROWSER_NETNS_TRANSPARENT_PROXY must be a host:port without shell characters');
  }
  let host: string;
  let portText: string;
  if (raw.startsWith('[')) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(raw);
    if (!match || match[1] !== '::1') throw new Error('Invalid transparent proxy address');
    host = '[::1]';
    portText = match[2];
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon <= 0 || raw.indexOf(':') !== colon) throw new Error('Invalid transparent proxy address');
    host = raw.slice(0, colon);
    portText = raw.slice(colon + 1);
    if (!(host.toLowerCase() === 'localhost' || validIpv4(host))) {
      throw new Error('Transparent proxy host must be localhost, 127.0.0.1 or an IPv4 address');
    }
    if (host === '127.0.0.1' || host.toLowerCase() === 'localhost') host = host.toLowerCase();
  }
  if (!/^\d+$/.test(portText)) throw new Error('Invalid transparent proxy port');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid transparent proxy port');
  return `${host}:${port}`;
}

export function netnsShortId(personaId: string): string {
  const safe = personaId.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  if (!safe || !/^[A-Za-z0-9]/.test(safe)) throw new Error('Invalid Persona id for netns');
  return safe;
}

export function runNetnsHelper(args: string[]): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(process.execPath, [netnsHelperPath(), ...args], {
      timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error) rejectRun(new Error(`netns helper failed: ${(stderr || error.message).trim()}`));
      else resolveRun(stdout.trim());
    });
  });
}

export async function preparePersonaNetns(record: { id: string; egress: { endpoint?: string } }): Promise<string> {
  if (process.platform !== 'linux') throw new PersonaValidationError('netns-tun requires a Linux/WSL2 manager');
  const id = netnsShortId(record.id);
  const args = ['create', '--id', id, '--ipv6', 'off'];
  const mode = process.env.MYBROWSER_NETNS_MODE ?? 'wireguard';
  if (mode === 'mock') {
    const subnet = process.env.MYBROWSER_NETNS_SUBNET;
    if (!subnet) throw new Error('MYBROWSER_NETNS_SUBNET is required for mock netns');
    args.push('--mode', 'mock', '--subnet', subnet);
  } else {
    if (!record.egress.endpoint) throw new Error('netns-tun requires a WireGuard endpoint file');
    args.push('--endpoint', record.egress.endpoint);
  }
  const transparentProxy = parseNetnsTransparentProxy(process.env.MYBROWSER_NETNS_TRANSPARENT_PROXY);
  if (transparentProxy) args.push('--transparent-proxy', transparentProxy);
  await runNetnsHelper(args);
  return `mb-p-${id}`;
}

export async function destroyNetns(netnsName: string | undefined): Promise<void> {
  if (!netnsName) return;
  await runNetnsHelper(['destroy', '--id', netnsName.replace(/^mb-p-/, '')]).catch(() => undefined);
}
