#!/usr/bin/env node
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BrowserManager } from './index.js';
import { serve, serviceRequest } from './service.js';

const [command, ...args] = process.argv.slice(2);
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function option(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return value;
}

function viewportOption() {
  const raw = option('--viewport');
  if (!raw) return undefined;
  const match = /^([0-9]+)x([0-9]+)$/.exec(raw);
  if (!match) throw new Error('Viewport must use WIDTHxHEIGHT, such as 1280x800');
  return { width: Number(match[1]), height: Number(match[2]) };
}

function environmentOptions() {
  const locale = option('--locale');
  const timezoneId = option('--timezone');
  const colorScheme = option('--color-scheme');
  const viewport = viewportOption();
  return {
    ...(locale ? { locale } : {}),
    ...(timezoneId ? { timezoneId } : {}),
    ...(colorScheme ? { colorScheme } : {}),
    ...(viewport ? { viewport } : {})
  };
}

function stealthOptions(): Record<string, unknown> | undefined {
  const raw = option('--stealth');
  if (raw) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('--stealth must be a JSON object'); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--stealth must be a JSON object');
    return parsed as Record<string, unknown>;
  }
  const mode = option('--stealth-mode');
  if (!mode) return undefined;
  const platformProfile = option('--platform-profile');
  return { mode, ...(platformProfile ? { platformProfile } : {}) };
}

async function main(): Promise<void> {
  switch (command) {
    case 'serve': await serve(args.includes('--auto')); return;
    case 'doctor': {
      const path = chromium.executablePath();
      output({ node: process.version, platform: process.platform, architecture: process.arch, chromiumPath: path, installed: await import('node:fs').then(fs => fs.existsSync(path)) });
      return;
    }
    case 'version': output({ sdk: '0.1.0', playwright: '1.65.1' }); return;
    case 'launch': {
      const headed = args.includes('--headed');
      const profile = option('--profile');
      const binary = option('--binary');
      const stealth = stealthOptions();
      output(await serviceRequest('/v1/instances', 'POST', { config: {
        headless: !headed,
        ...(profile ? { profilePath: resolve(profile), persistent: true } : {}),
        ...(binary ? { executablePath: resolve(binary) } : {}),
        ...environmentOptions(),
        ...(stealth ? { stealth } : {})
      } }));
      return;
    }
    case 'list': output(await serviceRequest('/v1/instances')); return;
    case 'stop': {
      if (!args[0]) throw new Error('Usage: mybrowser-ts stop <instance-id>');
      output(await serviceRequest(`/v1/instances/${encodeURIComponent(args[0])}`, 'DELETE')); return;
    }
    case 'profile': {
      if (args[0] === 'list') { output(await serviceRequest('/v1/profiles')); return; }
      if (args[0] === 'new' && args[1]) {
        const stealth = stealthOptions();
        output(await serviceRequest('/v1/profiles', 'POST', {
          name: args[1], environment: environmentOptions(), ...(stealth ? { stealth } : {})
        }));
        return;
      }
      if (args[0] === 'launch' && args[1]) {
        output(await serviceRequest(`/v1/profiles/${encodeURIComponent(args[1])}/launch`, 'POST',
          { headless: !args.includes('--headed') }));
        return;
      }
      if (args[0] === 'create' && args[1]) {
        const path = resolve(args[1]); await mkdir(path, { recursive: true }); output({ path }); return;
      }
      throw new Error('Usage: mybrowser-ts profile create <path> | list | new <name> [environment options] | launch <id> [--headed]');
    }
    case 'stealth': {
      if (!args[0]) throw new Error('Usage: mybrowser-ts stealth <instance-id>');
      output(await serviceRequest(`/v1/instances/${encodeURIComponent(args[0])}/stealth`)); return;
    }
    case 'challenge': {
      if (!args[0]) throw new Error('Usage: mybrowser-ts challenge <instance-id>');
      output(await serviceRequest(`/v1/instances/${encodeURIComponent(args[0])}/challenge`)); return;
    }
    case 'solve': {
      if (!args[0]) throw new Error('Usage: mybrowser-ts solve <instance-id>');
      output(await serviceRequest(`/v1/instances/${encodeURIComponent(args[0])}/challenge/solve`, 'POST', {})); return;
    }
    case 'info': output(await serviceRequest('/v1/binary')); return;
    case 'test': {
      const manager = new BrowserManager(1);
      try {
        const browser = await manager.launch({ headless: true });
        output({ launch: 'passed', info: browser.info() });
      } finally { await manager.close(); }
      return;
    }
    case 'build': output({ status: 'not-checked', instruction: 'See docs/KERNEL_BUILD.md for Linux build and recovery commands.' }); return;
    default: console.log('Commands: doctor, version, serve, launch, list, stop, profile create|list|new|launch, stealth, challenge, solve, info, test, build');
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
