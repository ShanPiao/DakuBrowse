import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BrowserConfigError, normalizeConfig, normalizeStealthConfig, publicStealthInfo,
  stealthLaunchArgs, createStealthInitScript
} from '../src/index.js';

test('stealth config is deterministic per seed and isolated across seeds', () => {
  const seed = 'a'.repeat(64);
  const first = normalizeStealthConfig({
    mode: 'cloak', seed, platformProfile: 'win11-chrome159', locale: 'zh-CN', timezoneId: 'Asia/Shanghai'
  });
  const second = normalizeStealthConfig({
    mode: 'cloak', seed, platformProfile: 'win11-chrome159', locale: 'zh-CN', timezoneId: 'Asia/Shanghai'
  });
  const other = normalizeStealthConfig({ mode: 'cloak', seed: 'b'.repeat(64) });
  assert.ok(first && second && other);
  assert.deepEqual(first.fingerprint, second.fingerprint);
  assert.equal(first.fingerprintHash, second.fingerprintHash);
  assert.notEqual(first.fingerprintHash, other.fingerprintHash);
  assert.equal(first.canvasKey, second.canvasKey);
  assert.notEqual(first.canvasKey, other.canvasKey);
  assert.equal(first.fingerprint.language, 'zh-CN');
  assert.deepEqual(first.fingerprint.languages, ['zh-CN', 'zh']);
  const info = publicStealthInfo(first);
  assert.equal(JSON.stringify(info).includes(seed), false);
  assert.equal('seed' in info, false);
});

test('stealth config accepts auto seed and mode off keeps launch untouched', () => {
  const config = normalizeStealthConfig({ mode: 'off' });
  assert.ok(config);
  assert.match(config.seed, /^[0-9a-f]{64}$/);
  assert.deepEqual(stealthLaunchArgs(config), []);
  assert.equal(createStealthInitScript(config), '');
  const standard = normalizeStealthConfig({ mode: 'standard' });
  assert.ok(standard);
  assert.deepEqual(stealthLaunchArgs(standard), [
    '--disable-blink-features=AutomationControlled',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
  ]);
  assert.ok(!stealthLaunchArgs(standard).some(arg => /no-sandbox/i.test(arg)));
});

test('stealth config rejects invalid, conflicting and out-of-range fields', () => {
  const seed = 'c'.repeat(64);
  assert.throws(() => normalizeConfig({
    locale: 'en-US', stealth: { locale: 'zh-CN', seed }
  }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed, platformProfile: 'beos' as never } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed, challenge: { mode: 'bogus' as never } } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed, humanize: { enabled: 'yes' as never } } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed, canvas: { amplitude: 99 } } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed, seed2: 'x' } as never }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ stealth: { seed: 'short' } }), BrowserConfigError);
});

test('challenge and humanize configuration normalize with defaults', () => {
  const seed = 'c'.repeat(64);
  const config = normalizeConfig({
    stealth: {
      seed,
      challenge: { mode: 'auto', timeoutMs: 5000, solver: { type: 'http', url: 'http://127.0.0.1:9/solve', key: 'local-key' } },
      humanize: { enabled: true, keyboard: { typoRate: 0.05 } }
    }
  });
  assert.ok(config.stealth);
  assert.equal(config.stealth.challenge.mode, 'auto');
  assert.equal(config.stealth.challenge.timeoutMs, 5000);
  assert.equal(config.stealth.challenge.solver.type, 'http');
  assert.equal(config.stealth.challenge.solver.url, 'http://127.0.0.1:9/solve');
  assert.equal(config.stealth.humanize.enabled, true);
  assert.equal(config.stealth.humanize.keyboard.typoRate, 0.05);
  const plain = normalizeConfig({ stealth: { seed } });
  assert.ok(plain.stealth);
  assert.equal(plain.stealth.challenge.mode, 'off');
  assert.equal(plain.stealth.humanize.enabled, false);
});

test('normalizeConfig carries a normalized stealth object', () => {
  const seed = 'd'.repeat(64);
  const config = normalizeConfig({
    locale: 'en-US', timezoneId: 'America/New_York',
    stealth: { mode: 'cloak', seed, platformProfile: 'macos14-chrome159', canvas: { mode: 'noise', amplitude: 2 } }
  });
  assert.ok(config.stealth);
  assert.equal(config.stealth.mode, 'cloak');
  assert.equal(config.stealth.platformProfile, 'macos14-chrome159');
  assert.equal(config.stealth.fingerprint.platform, 'MacIntel');
  assert.equal(config.stealth.fingerprint.uaPlatform, 'macOS');
  assert.equal(config.stealth.canvas.amplitude, 2);
  assert.equal(config.environment.locale, 'en-US');
});

test('source coverage skips only native MB-0002 fields and keeps the JS field layer', () => {
  const seed = 'f'.repeat(64);
  const config = normalizeStealthConfig({ mode: 'cloak', seed, locale: 'en-US' });
  assert.ok(config);
  const script = createStealthInitScript(config, {
    webdriver: true, hardware: true, canvas: true, audio: true,
    webglReadback: true, fontWhitelist: true
  });
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /"sourceCoverage":\{"webdriver":true,"hardware":true,"canvas":true,"audio":true,"webglReadback":true,"fontWhitelist":true\}/);
  assert.ok(script.includes('if (!cfg.sourceCoverage.webdriver)'));
  assert.ok(script.includes('if (!cfg.sourceCoverage.hardware)'));
  assert.ok(script.includes('if (!cfg.sourceCoverage.canvas'));
  assert.ok(script.includes('if (!cfg.sourceCoverage.audio'));
  assert.ok(script.includes("define(Navigator.prototype, 'userAgent'"));
  assert.ok(script.includes('patchWebGL'));
  assert.ok(script.includes('window, \'chrome\''));
  assert.ok(script.includes("define(Navigator.prototype, 'plugins'"));
});

test('cloak init script parses and hides automation markers', () => {
  const seed = 'e'.repeat(64);
  const config = normalizeStealthConfig({ mode: 'cloak', seed, locale: 'en-US' });
  assert.ok(config);
  const script = createStealthInitScript(config);
  assert.doesNotThrow(() => new Function(script));
  assert.ok(script.includes("define(Navigator.prototype, 'webdriver'"));
  assert.ok(script.includes('return false;'));
  assert.ok(script.includes("define(Navigator.prototype, 'userAgent'"));
  assert.ok(script.includes('patchWebGL'));
  assert.ok(script.includes('applyCanvasNoise'));
  assert.ok(script.includes('getChannelData'));
  assert.ok(script.includes('userAgentData'));
  assert.equal(script.includes(seed), false);
  const standard = normalizeStealthConfig({ mode: 'standard', seed });
  assert.ok(standard);
  const standardScript = createStealthInitScript(standard);
  assert.doesNotThrow(() => new Function(standardScript));
  assert.ok(standardScript.includes("if (cfg.mode !== 'cloak') return;"));
  assert.equal(standardScript.includes('"mode":"cloak"'), false);
});
