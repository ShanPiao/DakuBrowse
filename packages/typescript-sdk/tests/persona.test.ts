import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultUserAgent, detectHostCapabilities, validatePersona,
  type HostCapabilities, type PersonaSpec
} from '../src/persona.js';
import { PersonaLeaseError, PersonaManager } from '../src/persona-manager.js';

const host: HostCapabilities = {
  os: 'linux', arch: 'x64', gpuVendor: 'Test GPU', gpuRenderer: 'Test Renderer',
  screen: { width: 1920, height: 1080 }, dpr: 1, fonts: ['DejaVu Sans']
};

function validSpec(overrides: Partial<PersonaSpec> = {}): PersonaSpec {
  return {
    id: 'us-linux', label: 'US Linux', engineMajor: 159,
    locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
    timezone: 'America/Los_Angeles',
    egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'socks5://127.0.0.1:1080' },
    profileDir: '/tmp/persona-profile', profileSecret: 'a'.repeat(64),
    userAgent: defaultUserAgent('linux', 159),
    uaCH: { platform: 'Linux', mobile: false },
    ...overrides
  };
}

test('valid Persona passes the hard validator', () => {
  const result = validatePersona(validSpec(), host);
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
});

test('UA major, UA-CH platform and cross-OS conflicts are rejected', () => {
  const major = validatePersona(validSpec({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/158.0.0.0 Safari/537.36'
  }), host);
  assert.equal(major.ok, false);
  assert(major.errors.some(error => error.includes('UA Chrome major')));

  const crossPlatform = validatePersona(validSpec({ uaCH: { platform: 'Windows', mobile: false } }), host);
  assert.equal(crossPlatform.ok, false);
  assert(crossPlatform.errors.some(error => error.includes('UA-CH platform')));

  const crossOs = validatePersona(validSpec({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36'
  }), host);
  assert.equal(crossOs.ok, false);
  assert(crossOs.errors.some(error => error.includes('UA platform')));
});

test('locale, timezone and Windows netns conflicts are rejected', () => {
  const locale = validatePersona(validSpec({ acceptLanguage: 'zh-CN,zh;q=0.9' }), host);
  assert.equal(locale.ok, false);
  assert(locale.errors.some(error => error.includes('Accept-Language')));

  const timezone = validatePersona(validSpec({
    timezone: 'Asia/Shanghai', egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'socks5://127.0.0.1:1080' }
  }), host);
  assert.equal(timezone.ok, false);
  assert(timezone.errors.some(error => error.includes('Timezone')));

  const windows = validatePersona(validSpec({ egress: { mode: 'netns-tun', country: 'US', sticky: true } }), { ...host, os: 'windows' });
  assert.equal(windows.ok, false);
  assert(windows.errors.some(error => error.includes('WSL2 Worker')));
});

test('duplicate profile directory and secret are rejected', () => {
  const first = validSpec();
  const sameDir = validSpec({
    id: 'other', profileDir: first.profileDir,
    profileSecret: 'b'.repeat(64), userAgent: defaultUserAgent('linux', 159)
  });
  const dirResult = validatePersona(sameDir, host, [first]);
  assert.equal(dirResult.ok, false);
  assert(dirResult.errors.some(error => error.includes('profileDir')));

  const sameSecret = validSpec({
    id: 'third', profileDir: '/tmp/other-profile', profileSecret: first.profileSecret,
    userAgent: defaultUserAgent('linux', 159)
  });
  const secretResult = validatePersona(sameSecret, host, [first]);
  assert.equal(secretResult.ok, false);
  assert(secretResult.errors.some(error => error.includes('profileSecret')));
});

test('PersonaManager persists records, hides secrets and leases profile directories', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-persona-'));
  const manager = new PersonaManager(directory, host);
  try {
    const created = await manager.create({
      label: 'US Linux', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
      timezone: 'America/Los_Angeles',
      egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'socks5://127.0.0.1:1080' },
      userAgent: defaultUserAgent('linux', 159),
      uaCH: { platform: 'Linux', mobile: false }
    });
    assert.match(created.profileSecret, /^[0-9a-f]{64}$/);
    const listed = await manager.list();
    assert.equal(listed.length, 1);
    assert.equal('profileSecret' in listed[0]!, false);
    assert.equal(JSON.parse(await readFile(join(directory, 'personas', created.id, 'persona.json'), 'utf8')).profileSecret.length, 64);
    await manager.acquireLease(created.id);
    await assert.rejects(() => manager.delete(created.id), PersonaLeaseError);
    await manager.releaseLease(created.id);
    await manager.delete(created.id);
    assert.equal((await manager.list()).length, 0);
  } finally {
    manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('detectHostCapabilities returns a host shape with real platform values', () => {
  const detected = detectHostCapabilities();
  assert.ok(['windows', 'macos', 'linux'].includes(detected.os));
  assert.ok(['x64', 'arm64', 'x86', 'arm'].includes(detected.arch));
  assert(detected.screen.width > 0 && detected.screen.height > 0);
  assert(detected.dpr > 0);
  assert(Array.isArray(detected.fonts));
});
