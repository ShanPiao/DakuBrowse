import { createHash, createHmac, randomBytes } from 'node:crypto';
import { normalizeChallengeConfig, type ChallengeConfigInput, type NormalizedChallengeConfig } from './challenge.js';
import { normalizeHumanizeConfig, type HumanizeConfigInput, type NormalizedHumanizeConfig } from './humanize.js';

export type StealthMode = 'off' | 'standard' | 'cloak';
export type StealthPlatformProfile = 'win11-chrome159' | 'win10-chrome159' | 'macos14-chrome159' | 'linux-chrome159';

export interface StealthScreen {
  width: number;
  height: number;
  availWidth: number;
  availHeight: number;
}

export interface StealthWebGLConfig {
  vendor: string;
  renderer: string;
}

export interface StealthCanvasConfig {
  mode: 'off' | 'noise';
  amplitude: number;
}

export interface StealthAudioConfig {
  mode: 'off' | 'noise';
  amplitude: number;
}

export interface StealthConfigInput {
  mode?: StealthMode;
  seed?: string;
  platformProfile?: StealthPlatformProfile;
  locale?: string;
  timezoneId?: string;
  userAgent?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  maxTouchPoints?: number;
  screen?: Partial<StealthScreen> & { width: number; height: number };
  devicePixelRatio?: number;
  webgl?: Partial<StealthWebGLConfig>;
  canvas?: Partial<StealthCanvasConfig>;
  audio?: Partial<StealthAudioConfig>;
  challenge?: ChallengeConfigInput;
  humanize?: HumanizeConfigInput;
}

export interface StealthSourceCoverage {
  webdriver?: boolean;
  hardware?: boolean;
  canvas?: boolean;
  audio?: boolean;
  webglReadback?: boolean;
  fontWhitelist?: boolean;
}

/** MB-0002 replaces these fields in Blink; other fields stay on the JS layer. */
export const MB0002_SOURCE_COVERAGE: Readonly<Required<StealthSourceCoverage>> = Object.freeze({
  webdriver: true,
  hardware: true,
  canvas: true,
  audio: true,
  webglReadback: true,
  fontWhitelist: false
});

export interface StealthFingerprint {
  userAgent: string;
  platform: string;
  uaPlatform: string;
  architecture: string;
  bitness: string;
  platformVersion: string;
  fullVersion: string;
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  language: string;
  languages: string[];
  hardwareConcurrency: number;
  deviceMemory: number;
  maxTouchPoints: number;
  screen: StealthScreen;
  devicePixelRatio: number;
  gpu: StealthWebGLConfig;
}

export interface NormalizedStealthConfig {
  mode: StealthMode;
  seed: string;
  platformProfile: StealthPlatformProfile;
  locale: string;
  timezoneId?: string;
  fingerprint: StealthFingerprint;
  canvas: StealthCanvasConfig;
  audio: StealthAudioConfig;
  canvasKey: string;
  audioKey: string;
  fingerprintHash: string;
  challenge: NormalizedChallengeConfig;
  humanize: NormalizedHumanizeConfig;
}

export interface StealthInfo {
  mode: StealthMode;
  platformProfile: StealthPlatformProfile;
  userAgent: string;
  platform: string;
  uaPlatform: string;
  language: string;
  languages: string[];
  timezoneId?: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  maxTouchPoints: number;
  screen: StealthScreen;
  devicePixelRatio: number;
  gpu: StealthWebGLConfig;
  fingerprintHash: string;
}

export interface StealthObservation {
  webdriver: boolean;
  userAgent: string;
  platform: string;
  language: string;
  languages: string[];
  hardwareConcurrency: number;
  deviceMemory: number | null;
  maxTouchPoints: number;
  canvasStable: boolean;
}

export interface StealthReport {
  enabled: boolean;
  info?: StealthInfo;
  observed?: StealthObservation;
  checks: Record<string, boolean>;
  matches: boolean;
}

export class StealthConfigError extends Error {
  readonly name = 'StealthConfigError';
}

interface PlatformCatalogEntry {
  userAgent: string;
  platform: string;
  uaPlatform: string;
  platformVersion: string;
  gpus: StealthWebGLConfig[];
  hardwareConcurrency: number[];
  deviceMemory: number[];
  maxTouchPoints: number;
  screens: StealthScreen[];
  devicePixelRatio: number[];
}

const CHROME_FULL_VERSION = '159.0.8154.6';

const WINDOWS_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36`;
const MACOS_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36`;
const LINUX_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36`;

const PLATFORMS: Record<StealthPlatformProfile, PlatformCatalogEntry> = {
  'win11-chrome159': {
    userAgent: WINDOWS_UA,
    platform: 'Win32',
    uaPlatform: 'Windows',
    platformVersion: '15.0.0',
    gpus: [
      { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)' }
    ],
    hardwareConcurrency: [4, 8, 12, 16],
    deviceMemory: [4, 8, 16],
    maxTouchPoints: 0,
    screens: [
      { width: 1920, height: 1080, availWidth: 1920, availHeight: 1032 },
      { width: 2560, height: 1440, availWidth: 2560, availHeight: 1392 },
      { width: 1366, height: 768, availWidth: 1366, availHeight: 720 }
    ],
    devicePixelRatio: [1, 1.25, 1.5]
  },
  'win10-chrome159': {
    userAgent: WINDOWS_UA,
    platform: 'Win32',
    uaPlatform: 'Windows',
    platformVersion: '10.0.0',
    gpus: [
      { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)' },
      { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)' }
    ],
    hardwareConcurrency: [4, 8, 12],
    deviceMemory: [4, 8, 16],
    maxTouchPoints: 0,
    screens: [
      { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040 },
      { width: 1366, height: 768, availWidth: 1366, availHeight: 728 }
    ],
    devicePixelRatio: [1]
  },
  'macos14-chrome159': {
    userAgent: MACOS_UA,
    platform: 'MacIntel',
    uaPlatform: 'macOS',
    platformVersion: '14.6.1',
    gpus: [
      { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' },
      { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)' }
    ],
    hardwareConcurrency: [8, 10, 12],
    deviceMemory: [8, 16],
    maxTouchPoints: 0,
    screens: [
      { width: 1728, height: 1117, availWidth: 1728, availHeight: 1079 },
      { width: 1440, height: 900, availWidth: 1440, availHeight: 862 }
    ],
    devicePixelRatio: [2]
  },
  'linux-chrome159': {
    userAgent: LINUX_UA,
    platform: 'Linux x86_64',
    uaPlatform: 'Linux',
    platformVersion: '6.8.0',
    gpus: [
      { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070, OpenGL 4.5.0 NVIDIA 535.104.05)' },
      { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 770 (RPL-S), OpenGL 4.6)' }
    ],
    hardwareConcurrency: [4, 8, 12, 16],
    deviceMemory: [8, 16],
    maxTouchPoints: 0,
    screens: [
      { width: 1920, height: 1080, availWidth: 1920, availHeight: 1053 },
      { width: 2560, height: 1440, availWidth: 2560, availHeight: 1413 }
    ],
    devicePixelRatio: [1]
  }
};

const localePattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const timezonePattern = /^(?:UTC|GMT|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;
const seedPattern = /^[A-Za-z0-9_-]{32,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(input: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(input).filter(key => !allowed.includes(key));
  if (unknown.length) throw new StealthConfigError(`Unknown ${label} fields: ${unknown.join(', ')}`);
}

function checkInteger(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new StealthConfigError(`${label} must be an integer ${min}..${max}`);
  }
  return value as number;
}

function checkString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new StealthConfigError(`${label} must be a nonempty string of at most ${max} characters`);
  }
  return value;
}

function normalizeScreen(input: unknown): StealthScreen {
  if (!isRecord(input)) throw new StealthConfigError('stealth.screen must be an object with width and height');
  const width = checkInteger(input.width, 'stealth.screen.width', 320, 7680);
  const height = checkInteger(input.height, 'stealth.screen.height', 240, 4320);
  const availWidth = input.availWidth === undefined ? width : checkInteger(input.availWidth, 'stealth.screen.availWidth', 1, width);
  const availHeight = input.availHeight === undefined ? Math.max(1, height - 40) : checkInteger(input.availHeight, 'stealth.screen.availHeight', 1, height);
  return { width, height, availWidth, availHeight };
}

function pick<T>(items: T[], seed: string, tag: string): T {
  const digest = createHmac('sha256', Buffer.from(seed, 'utf8')).update(tag).digest();
  return items[digest.readUInt32BE(0) % items.length]!;
}

function lowercaseLocale(locale: string): string {
  return locale.toLowerCase().replace('_', '-');
}

/** Normalize and derive a deterministic stealth configuration from one profile seed. */
export function normalizeStealthConfig(
  input: unknown,
  environment: { locale?: string; timezoneId?: string } = {}
): NormalizedStealthConfig | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new StealthConfigError('stealth must be an object');
  rejectUnknown(input, [
    'mode', 'seed', 'platformProfile', 'locale', 'timezoneId', 'userAgent',
    'hardwareConcurrency', 'deviceMemory', 'maxTouchPoints', 'screen',
    'devicePixelRatio', 'webgl', 'canvas', 'audio', 'challenge', 'humanize'
  ], 'stealth');
  let challenge: NormalizedChallengeConfig;
  let humanize: NormalizedHumanizeConfig;
  try {
    challenge = normalizeChallengeConfig(input.challenge);
    humanize = normalizeHumanizeConfig(input.humanize);
  } catch (error) {
    throw new StealthConfigError(error instanceof Error ? error.message : String(error));
  }

  const mode = input.mode ?? 'standard';
  if (!['off', 'standard', 'cloak'].includes(mode as string)) throw new StealthConfigError('stealth.mode must be off, standard or cloak');

  let seed: string;
  if (input.seed === undefined || input.seed === 'auto') {
    seed = randomBytes(32).toString('hex');
  } else if (typeof input.seed === 'string' && seedPattern.test(input.seed)) {
    seed = input.seed;
  } else {
    throw new StealthConfigError('stealth.seed must be auto or 32..128 base64url characters');
  }

  const platformProfile = input.platformProfile ?? 'win11-chrome159';
  if (typeof platformProfile !== 'string' || !(platformProfile in PLATFORMS)) {
    throw new StealthConfigError(`stealth.platformProfile must be one of: ${Object.keys(PLATFORMS).join(', ')}`);
  }
  const platform = PLATFORMS[platformProfile as StealthPlatformProfile];

  if (input.locale !== undefined && (typeof input.locale !== 'string' || input.locale.length > 35 || !localePattern.test(input.locale))) {
    throw new StealthConfigError('stealth.locale must be a BCP 47 language tag such as en-US');
  }
  if (input.timezoneId !== undefined && (typeof input.timezoneId !== 'string' || input.timezoneId.length > 64 || !timezonePattern.test(input.timezoneId))) {
    throw new StealthConfigError('stealth.timezoneId must be an IANA timezone identifier such as Asia/Singapore');
  }
  if (environment.locale !== undefined && input.locale !== undefined && input.locale !== environment.locale) {
    throw new StealthConfigError('stealth.locale must match locale when both are set');
  }
  if (environment.timezoneId !== undefined && input.timezoneId !== undefined && input.timezoneId !== environment.timezoneId) {
    throw new StealthConfigError('stealth.timezoneId must match timezoneId when both are set');
  }
  const locale = (input.locale as string | undefined) ?? environment.locale ?? 'en-US';
  const timezoneId = (input.timezoneId as string | undefined) ?? environment.timezoneId;

  const userAgent = input.userAgent === undefined ? platform.userAgent : checkString(input.userAgent, 'stealth.userAgent', 512);
  const hardwareConcurrency = input.hardwareConcurrency === undefined
    ? pick(platform.hardwareConcurrency, seed, 'hardware-concurrency')
    : checkInteger(input.hardwareConcurrency, 'stealth.hardwareConcurrency', 2, 64);
  const deviceMemory = input.deviceMemory === undefined
    ? pick(platform.deviceMemory, seed, 'device-memory')
    : checkInteger(input.deviceMemory, 'stealth.deviceMemory', 1, 64);
  const maxTouchPoints = input.maxTouchPoints === undefined
    ? platform.maxTouchPoints
    : checkInteger(input.maxTouchPoints, 'stealth.maxTouchPoints', 0, 10);
  const screen = input.screen === undefined ? pick(platform.screens, seed, 'screen') : normalizeScreen(input.screen);
  const devicePixelRatio = input.devicePixelRatio === undefined
    ? pick(platform.devicePixelRatio, seed, 'device-pixel-ratio')
    : (typeof input.devicePixelRatio === 'number' && Number.isFinite(input.devicePixelRatio) &&
      input.devicePixelRatio >= 0.5 && input.devicePixelRatio <= 4
      ? input.devicePixelRatio
      : (() => { throw new StealthConfigError('stealth.devicePixelRatio must be 0.5..4'); })());

  let gpu = pick(platform.gpus, seed, 'gpu');
  if (input.webgl !== undefined) {
    if (!isRecord(input.webgl)) throw new StealthConfigError('stealth.webgl must be an object');
    rejectUnknown(input.webgl, ['vendor', 'renderer'], 'stealth.webgl');
    gpu = {
      vendor: input.webgl.vendor === undefined ? gpu.vendor : checkString(input.webgl.vendor, 'stealth.webgl.vendor', 256),
      renderer: input.webgl.renderer === undefined ? gpu.renderer : checkString(input.webgl.renderer, 'stealth.webgl.renderer', 256)
    };
  }

  const canvas = { mode: 'noise' as 'off' | 'noise', amplitude: 1 };
  if (input.canvas !== undefined) {
    if (!isRecord(input.canvas)) throw new StealthConfigError('stealth.canvas must be an object');
    rejectUnknown(input.canvas, ['mode', 'amplitude'], 'stealth.canvas');
    if (input.canvas.mode !== undefined && !['off', 'noise'].includes(input.canvas.mode as string)) throw new StealthConfigError('stealth.canvas.mode must be off or noise');
    if (input.canvas.mode !== undefined) canvas.mode = input.canvas.mode as 'off' | 'noise';
    if (input.canvas.amplitude !== undefined) canvas.amplitude = checkInteger(input.canvas.amplitude, 'stealth.canvas.amplitude', 0, 8);
  }
  if (canvas.mode === 'off') canvas.amplitude = 0;

  const audio = { mode: 'noise' as 'off' | 'noise', amplitude: 1e-7 };
  if (input.audio !== undefined) {
    if (!isRecord(input.audio)) throw new StealthConfigError('stealth.audio must be an object');
    rejectUnknown(input.audio, ['mode', 'amplitude'], 'stealth.audio');
    if (input.audio.mode !== undefined && !['off', 'noise'].includes(input.audio.mode as string)) throw new StealthConfigError('stealth.audio.mode must be off or noise');
    if (input.audio.mode !== undefined) audio.mode = input.audio.mode as 'off' | 'noise';
    if (input.audio.amplitude !== undefined) {
      if (typeof input.audio.amplitude !== 'number' || !Number.isFinite(input.audio.amplitude) || input.audio.amplitude < 0 || input.audio.amplitude > 1e-3) {
        throw new StealthConfigError('stealth.audio.amplitude must be 0..0.001');
      }
      audio.amplitude = input.audio.amplitude;
    }
  }
  if (audio.mode === 'off') audio.amplitude = 0;

  const base = lowercaseLocale(locale);
  const language = base.split('-')[0]!;
  const languages = base === language ? [locale] : [locale, language];
  const fullVersionList = [
    { brand: 'Chromium', version: CHROME_FULL_VERSION },
    { brand: 'Google Chrome', version: CHROME_FULL_VERSION },
    { brand: 'Not_A Brand', version: '24.0.0.0' }
  ];
  const brands = [
    { brand: 'Not_A Brand', version: '24' },
    { brand: 'Chromium', version: '159' },
    { brand: 'Google Chrome', version: '159' }
  ];

  return {
    mode: mode as StealthMode,
    seed,
    platformProfile: platformProfile as StealthPlatformProfile,
    locale,
    timezoneId,
    fingerprint: {
      userAgent,
      platform: platform.platform,
      uaPlatform: platform.uaPlatform,
      architecture: 'x86',
      bitness: '64',
      platformVersion: platform.platformVersion,
      fullVersion: CHROME_FULL_VERSION,
      brands,
      fullVersionList,
      language: locale,
      languages,
      hardwareConcurrency,
      deviceMemory,
      maxTouchPoints,
      screen,
      devicePixelRatio,
      gpu
    },
    canvas,
    audio,
    canvasKey: createHmac('sha256', Buffer.from(seed, 'utf8')).update('canvas').digest('hex'),
    audioKey: createHmac('sha256', Buffer.from(seed, 'utf8')).update('audio').digest('hex'),
    fingerprintHash: createHash('sha256').update(JSON.stringify({
      platformProfile, locale, userAgent, platform: platform.platform, hardwareConcurrency, deviceMemory,
      maxTouchPoints, screen, devicePixelRatio, gpu
    })).digest('hex'),
    challenge,
    humanize
  };
}

/** Public, seed-free description of the fingerprint used by a browser. */
export function publicStealthInfo(config: NormalizedStealthConfig): StealthInfo {
  return {
    mode: config.mode,
    platformProfile: config.platformProfile,
    userAgent: config.fingerprint.userAgent,
    platform: config.fingerprint.platform,
    uaPlatform: config.fingerprint.uaPlatform,
    language: config.fingerprint.language,
    languages: [...config.fingerprint.languages],
    ...(config.timezoneId ? { timezoneId: config.timezoneId } : {}),
    hardwareConcurrency: config.fingerprint.hardwareConcurrency,
    deviceMemory: config.fingerprint.deviceMemory,
    maxTouchPoints: config.fingerprint.maxTouchPoints,
    screen: { ...config.fingerprint.screen },
    devicePixelRatio: config.fingerprint.devicePixelRatio,
    gpu: { ...config.fingerprint.gpu },
    fingerprintHash: config.fingerprintHash
  };
}

/** Chromium launch switches used by the stealth layer. Sandbox flags stay untouched. */
export function stealthLaunchArgs(config: NormalizedStealthConfig | undefined): string[] {
  if (!config || config.mode === 'off') return [];
  return ['--disable-blink-features=AutomationControlled', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
}

/**
 * Build the page bootstrap script. It hides automation markers and, in cloak
 * mode, presents the deterministic fingerprint. No seed or HMAC key material
 * for other sites is exposed outside this generated script.
 */
export function createStealthInitScript(config: NormalizedStealthConfig, coverage: StealthSourceCoverage = {}): string {
  if (config.mode === 'off') return '';
  const data = {
    mode: config.mode,
    fp: config.fingerprint,
    sourceCoverage: {
      webdriver: coverage.webdriver === true,
      hardware: coverage.hardware === true,
      canvas: coverage.canvas === true,
      audio: coverage.audio === true,
      webglReadback: coverage.webglReadback === true,
      fontWhitelist: coverage.fontWhitelist === true
    },
    canvas: config.mode === 'cloak' ? config.canvas : { mode: 'off', amplitude: 0 },
    audio: config.mode === 'cloak' ? config.audio : { mode: 'off', amplitude: 0 },
    canvasKey: config.mode === 'cloak' ? config.canvasKey : '',
    audioKey: config.mode === 'cloak' ? config.audioKey : ''
  };
  return `(() => {
  'use strict';
  const cfg = ${JSON.stringify(data)};
  const nativeToString = Function.prototype.toString;
  const nativeMap = new WeakMap();
  const patchedToString = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      if (nativeMap.has(thisArg)) return nativeMap.get(thisArg);
      return Reflect.apply(target, thisArg, args);
    }
  });
  nativeMap.set(patchedToString, 'function toString() { [native code] }');
  Object.defineProperty(Function.prototype, 'toString', { value: patchedToString, writable: true, configurable: true, enumerable: false });
  const native = (fn, name) => { nativeMap.set(fn, 'function ' + name + '() { [native code] }'); return fn; };
  const define = (proto, prop, getter, enumerable = true) => {
    try { Object.defineProperty(proto, prop, { configurable: true, enumerable, get: native(getter, 'get ' + prop) }); } catch (e) {}
  };
  const defineOn = (obj, prop, getter, enumerable = true) => {
    try { Object.defineProperty(obj, prop, { configurable: true, enumerable, get: native(getter, 'get ' + prop) }); } catch (e) {}
  };
  if (!cfg.sourceCoverage.webdriver) {
    define(Navigator.prototype, 'webdriver', function webdriver() { return false; });
  }
  for (const key of Object.keys(window)) {
    if (/^(__playwright|__pw_|cdc_)/.test(key)) { try { delete window[key]; } catch (e) {} }
  }
  for (const key of Object.keys(document)) {
    if (/^\\$cdc_/.test(key)) { try { delete document[key]; } catch (e) {} }
  }
  if (cfg.mode !== 'cloak') return;
  const fp = cfg.fp;
  if (!('chrome' in window)) {
    try { Object.defineProperty(window, 'chrome', { configurable: true, enumerable: true, value: { runtime: {} } }); } catch (e) {}
  }
  const pluginNames = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'];
  const pluginList = pluginNames.map((name) => Object.freeze({
    name, filename: name + '.dll', description: '', length: 1,
    item(index) { return index === 0 ? this : null; },
    namedItem(item) { return item === this.name ? this : null; }
  }));
  Object.defineProperty(pluginList, 'item', { value: (index) => pluginList[index] || null });
  Object.defineProperty(pluginList, 'namedItem', { value: (name) => pluginList.find((item) => item.name === name) || null });
  Object.freeze(pluginList);
  define(Navigator.prototype, 'plugins', function plugins() { return pluginList; });
  const mimeList = [
    Object.freeze({ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pluginList[0] }),
    Object.freeze({ type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pluginList[0] })
  ];
  Object.defineProperty(mimeList, 'item', { value: (index) => mimeList[index] || null });
  Object.defineProperty(mimeList, 'namedItem', { value: (type) => mimeList.find((item) => item.type === type) || null });
  Object.freeze(mimeList);
  define(Navigator.prototype, 'mimeTypes', function mimeTypes() { return mimeList; });
  define(Navigator.prototype, 'userAgent', function userAgent() { return fp.userAgent; });
  define(Navigator.prototype, 'appVersion', function appVersion() { return fp.userAgent.replace(/^Mozilla\\//, ''); });
  define(Navigator.prototype, 'platform', function platform() { return fp.platform; });
  define(Navigator.prototype, 'language', function language() { return fp.language; });
  define(Navigator.prototype, 'languages', function languages() { return Object.freeze(fp.languages.slice()); });
  if (!cfg.sourceCoverage.hardware) {
    define(Navigator.prototype, 'hardwareConcurrency', function hardwareConcurrency() { return fp.hardwareConcurrency; });
    define(Navigator.prototype, 'deviceMemory', function deviceMemory() { return fp.deviceMemory; });
  }
  define(Navigator.prototype, 'maxTouchPoints', function maxTouchPoints() { return fp.maxTouchPoints; });
  define(Navigator.prototype, 'vendor', function vendor() { return 'Google Inc.'; });
  const uaData = {
    brands: fp.brands.map(b => Object.freeze({ brand: b.brand, version: b.version })),
    mobile: false,
    platform: fp.uaPlatform,
    getHighEntropyValues: native(function getHighEntropyValues(hints) {
      const all = {
        architecture: fp.architecture,
        bitness: fp.bitness,
        brands: fp.brands,
        formFactors: ['Desktop'],
        fullVersionList: fp.fullVersionList,
        mobile: false,
        model: '',
        platform: fp.uaPlatform,
        platformVersion: fp.platformVersion,
        uaFullVersion: fp.fullVersion,
        wow64: false
      };
      const wanted = Array.isArray(hints) ? hints : [];
      const result = { brands: fp.brands, mobile: false, platform: fp.uaPlatform };
      for (const key of wanted) if (Object.prototype.hasOwnProperty.call(all, key)) result[key] = all[key];
      return Promise.resolve(result);
    }, 'getHighEntropyValues')
  };
  define(Navigator.prototype, 'userAgentData', function userAgentData() { return window.isSecureContext ? uaData : undefined; });
  define(Screen.prototype, 'width', function width() { return fp.screen.width; });
  define(Screen.prototype, 'height', function height() { return fp.screen.height; });
  define(Screen.prototype, 'availWidth', function availWidth() { return fp.screen.availWidth; });
  define(Screen.prototype, 'availHeight', function availHeight() { return fp.screen.availHeight; });
  define(Screen.prototype, 'colorDepth', function colorDepth() { return 24; });
  define(Screen.prototype, 'pixelDepth', function pixelDepth() { return 24; });
  define(Window.prototype, 'devicePixelRatio', function devicePixelRatio() { return fp.devicePixelRatio; });
  defineOn(window, 'devicePixelRatio', function devicePixelRatio() { return fp.devicePixelRatio; });
  const patchWebGL = (proto) => {
    if (!proto) return;
    const originalGetParameter = proto.getParameter;
    proto.getParameter = native(function getParameter(p) {
      if (p === 37473) return fp.gpu.vendor;
      if (p === 37474) return fp.gpu.renderer;
      return originalGetParameter.call(this, p);
    }, 'getParameter');
    const originalGetExtension = proto.getExtension;
    proto.getExtension = native(function getExtension(name) {
      const ext = originalGetExtension.call(this, name);
      if (!ext || name !== 'WEBGL_debug_renderer_info') return ext;
      return new Proxy(ext, {
        get(target, key) {
          if (key === 'UNMASKED_VENDOR_WEBGL') return 37473;
          if (key === 'UNMASKED_RENDERER_WEBGL') return 37474;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }, 'getExtension');
  };
  if (typeof WebGLRenderingContext !== 'undefined') patchWebGL(WebGLRenderingContext.prototype);
  if (typeof WebGL2RenderingContext !== 'undefined') patchWebGL(WebGL2RenderingContext.prototype);
  const fnv = (value) => {
    let hash = 2166136261 >>> 0;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash >>> 0;
  };
  const rng = (state) => {
    let a = state | 0;
    return () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const applyCanvasNoise = (data) => {
    const random = rng(fnv(cfg.canvasKey + '|' + location.origin));
    const amplitude = cfg.canvas.amplitude;
    for (let i = 0; i < data.length; i += 4) {
      const delta = Math.round((random() * 2 - 1) * amplitude);
      data[i] = Math.min(255, Math.max(0, data[i] + delta));
    }
  };
  if (!cfg.sourceCoverage.canvas && cfg.canvas.mode === 'noise' && cfg.canvas.amplitude > 0) {
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = native(function toDataURL() {
      let target = this;
      try {
        if (this.getContext('2d') && this.width > 0 && this.height > 0) {
          const clone = document.createElement('canvas');
          clone.width = this.width;
          clone.height = this.height;
          const cloneContext = clone.getContext('2d');
          if (cloneContext) {
            cloneContext.drawImage(this, 0, 0);
            const image = cloneContext.getImageData(0, 0, clone.width, clone.height);
            applyCanvasNoise(image.data);
            cloneContext.putImageData(image, 0, 0);
            target = clone;
          }
        }
      } catch (e) { target = this; }
      return originalToDataURL.apply(target, arguments);
    }, 'toDataURL');
  }
  if (!cfg.sourceCoverage.audio && cfg.audio.mode === 'noise' && cfg.audio.amplitude > 0 && typeof AudioBuffer !== 'undefined') {
    const originalGetChannelData = AudioBuffer.prototype.getChannelData;
    const touched = new WeakSet();
    AudioBuffer.prototype.getChannelData = native(function getChannelData(channel) {
      const data = originalGetChannelData.call(this, channel);
      if (!touched.has(data)) {
        touched.add(data);
        const random = rng(fnv(cfg.audioKey + '|' + location.origin + '|' + data.length + '|' + channel));
        for (let i = 0; i < data.length; i++) data[i] += (random() * 2 - 1) * cfg.audio.amplitude;
      }
      return data;
    }, 'getChannelData');
  }
})();`;
}
