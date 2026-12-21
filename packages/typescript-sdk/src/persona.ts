import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { networkInterfaces, arch as nodeArch, platform as nodePlatform } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { BrowserPolicy } from './security/policy.js';

export const SUPPORTED_ENGINE_MAJOR = 159;

export type HostOs = 'windows' | 'macos' | 'linux';
export type HostArch = 'x64' | 'arm64' | 'x86' | 'arm';
export type PersonaNetworkMode = 'netns-tun' | 'proxy';

export interface HostScreen {
  width: number;
  height: number;
}

export interface HostCapabilities {
  os: HostOs;
  arch: HostArch;
  gpuVendor: string;
  gpuRenderer: string;
  screen: HostScreen;
  dpr: number;
  fonts: string[];
}

export interface PersonaEgress {
  mode: PersonaNetworkMode;
  country: string;
  sticky: boolean;
  endpoint?: string;
}

export interface PersonaUaCH {
  platform?: string;
  mobile?: boolean;
}

export interface PersonaSpec {
  id: string;
  label: string;
  engineMajor: number;
  locale: string;
  acceptLanguage: string;
  timezone: string;
  egress: PersonaEgress;
  profileDir: string;
  profileSecret: string;
  userAgent?: string;
  uaCH?: PersonaUaCH;
  policy?: BrowserPolicy;
  /** Optional stable fingerprint seed used by cloned Personas. Never exposed publicly. */
  fingerprintSeed?: string;
}

export interface PersonaCreateInput extends Omit<PersonaSpec, 'profileSecret' | 'id' | 'profileDir'> {
  id?: string;
  profileDir?: string;
}

export interface PersonaPublic extends Omit<PersonaSpec, 'profileSecret' | 'fingerprintSeed'> {
  createdAt?: string;
  updatedAt?: string;
}

export interface PersonaValidationCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface PersonaValidationResult {
  ok: boolean;
  checks: PersonaValidationCheck[];
  errors: string[];
}

export interface PersonaAuditReport extends PersonaValidationResult {
  personaId: string;
  checkedAt: string;
  networkIsolation: 'netns-tun' | 'proxy-only';
  host: HostCapabilities;
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const localePattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const countryPattern = /^[A-Z]{2}$/;

const commonFonts: Record<HostOs, string[]> = {
  windows: ['Arial', 'Calibri', 'Segoe UI', 'Tahoma', 'Times New Roman', 'Verdana'],
  macos: ['Arial', 'Helvetica Neue', 'Menlo', 'SF Pro Text', 'Times New Roman'],
  linux: ['DejaVu Sans', 'Liberation Sans', 'Noto Sans', 'Ubuntu', 'Liberation Serif']
};

const timezoneCountries: Record<string, string> = {
  'America/Los_Angeles': 'US', 'America/Denver': 'US', 'America/Chicago': 'US',
  'America/New_York': 'US', 'America/Phoenix': 'US', 'America/Anchorage': 'US',
  'America/Toronto': 'CA', 'America/Vancouver': 'CA', 'America/Mexico_City': 'MX',
  'America/Sao_Paulo': 'BR', 'America/Argentina/Buenos_Aires': 'AR',
  'Europe/London': 'GB', 'Europe/Dublin': 'IE', 'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE', 'Europe/Amsterdam': 'NL', 'Europe/Madrid': 'ES',
  'Europe/Rome': 'IT', 'Europe/Stockholm': 'SE', 'Europe/Warsaw': 'PL',
  'Europe/Moscow': 'RU', 'Europe/Istanbul': 'TR',
  'Asia/Shanghai': 'CN', 'Asia/Chongqing': 'CN', 'Asia/Harbin': 'CN',
  'Asia/Hong_Kong': 'HK', 'Asia/Taipei': 'TW', 'Asia/Tokyo': 'JP',
  'Asia/Seoul': 'KR', 'Asia/Singapore': 'SG', 'Asia/Bangkok': 'TH',
  'Asia/Jakarta': 'ID', 'Asia/Kolkata': 'IN', 'Asia/Dubai': 'AE',
  'Asia/Jerusalem': 'IL', 'Asia/Riyadh': 'SA',
  'Africa/Johannesburg': 'ZA', 'Africa/Cairo': 'EG', 'Africa/Nairobi': 'KE',
  'Australia/Sydney': 'AU', 'Australia/Melbourne': 'AU', 'Pacific/Auckland': 'NZ'
};

export function platformForHost(os: HostOs): string {
  return os === 'windows' ? 'Windows' : os === 'macos' ? 'macOS' : 'Linux';
}

export function defaultUserAgent(os: HostOs, engineMajor: number): string {
  const platform = os === 'windows' ? 'Windows NT 10.0; Win64; x64'
    : os === 'macos' ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${engineMajor}.0.0.0 Safari/537.36`;
}

export function timezoneCountry(timezone: string): string | undefined {
  return timezoneCountries[timezone];
}

function currentOs(): HostOs {
  if (nodePlatform() === 'win32') return 'windows';
  if (nodePlatform() === 'darwin') return 'macos';
  return 'linux';
}

function currentArch(): HostArch {
  const arch = nodeArch();
  if (arch === 'x64') return 'x64';
  if (arch === 'arm64') return 'arm64';
  if (arch === 'ia32') return 'x86';
  if (arch === 'arm') return 'arm';
  return 'x64';
}

function detectFonts(os: HostOs): string[] {
  const fonts = new Set(commonFonts[os]);
  try {
    if (os === 'windows') {
      const directory = join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts');
      if (existsSync(directory)) {
        for (const name of readdirSync(directory).slice(0, 500)) {
          fonts.add(name.replace(/\.(ttf|otf|ttc)$/i, ''));
        }
      }
    } else if (os === 'linux') {
      for (const directory of ['/usr/share/fonts', '/usr/local/share/fonts']) {
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory).slice(0, 500)) fonts.add(name);
      }
    }
  } catch { /* capability detection must remain best-effort */ }
  return [...fonts].sort();
}

/** Best-effort host facts. Environment overrides let the manager report a probed value. */
export function detectHostCapabilities(overrides: Partial<HostCapabilities> = {}): HostCapabilities {
  const os = overrides.os ?? currentOs();
  const width = Number(process.env.MYBROWSER_SCREEN_WIDTH ?? 1920);
  const height = Number(process.env.MYBROWSER_SCREEN_HEIGHT ?? 1080);
  const dpr = Number(process.env.MYBROWSER_DPR ?? 1);
  const screen = overrides.screen ?? { width, height };
  const defaults: HostCapabilities = {
    os,
    arch: currentArch(),
    gpuVendor: process.env.MYBROWSER_GPU_VENDOR ?? 'Unknown',
    gpuRenderer: process.env.MYBROWSER_GPU_RENDERER ?? 'Unknown',
    screen,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
    fonts: detectFonts(os)
  };
  return { ...defaults, ...overrides, fonts: overrides.fonts ? [...overrides.fonts] : defaults.fonts };
}

function check(name: string, ok: boolean, detail?: string): PersonaValidationCheck {
  return { name, ok, ...(detail ? { detail } : {}) };
}

function parseChromeMajor(userAgent: string | undefined): number | undefined {
  if (!userAgent) return undefined;
  const match = /(?:Chrome|Chromium)\/(\d+)(?:\.| )/.exec(userAgent);
  return match ? Number(match[1]) : undefined;
}

function uaPlatform(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  if (/Windows NT/.test(userAgent)) return 'Windows';
  if (/Android/.test(userAgent)) return 'Android';
  if (/Macintosh|Mac OS X/.test(userAgent)) return 'macOS';
  if (/Linux|X11/.test(userAgent)) return 'Linux';
  return undefined;
}

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-TW', { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

export function validatePersona(
  spec: PersonaSpec,
  hostCaps: HostCapabilities,
  others: PersonaSpec[] = []
): PersonaValidationResult {
  const checks: PersonaValidationCheck[] = [];
  const errors: string[] = [];
  const add = (name: string, ok: boolean, detail?: string) => {
    checks.push(check(name, ok, detail));
    if (!ok && detail) errors.push(detail);
  };

  add('id', idPattern.test(spec.id), 'Persona id must be 1..80 safe characters');
  add('label', typeof spec.label === 'string' && spec.label.trim().length > 0, 'Persona label is required');
  add('engineMajor', spec.engineMajor === SUPPORTED_ENGINE_MAJOR,
    `engineMajor must be ${SUPPORTED_ENGINE_MAJOR} for this runtime`);
  add('locale', localePattern.test(spec.locale), 'locale is not a valid language tag');
  add('acceptLanguage', typeof spec.acceptLanguage === 'string' &&
    spec.acceptLanguage.toLowerCase().startsWith(spec.locale.toLowerCase()),
    'Accept-Language does not start with locale');
  add('timezone', typeof spec.timezone === 'string' && validTimezone(spec.timezone),
    'timezone is not a valid IANA timezone');

  const effectiveUserAgent = spec.userAgent ?? defaultUserAgent(hostCaps.os, spec.engineMajor);
  const major = parseChromeMajor(effectiveUserAgent);
  add('ua-major', major === spec.engineMajor,
    `UA Chrome major ${major ?? 'missing'} does not match engineMajor ${spec.engineMajor}`);
  const platform = spec.uaCH?.platform ?? platformForHost(hostCaps.os);
  add('ua-platform', platform === platformForHost(hostCaps.os),
    `UA-CH platform ${platform} does not match host OS ${hostCaps.os}`);
  const detectedUaPlatform = uaPlatform(effectiveUserAgent);
  add('ua-os', detectedUaPlatform === platformForHost(hostCaps.os) ||
    (hostCaps.os === 'macos' && detectedUaPlatform === 'macOS') ||
    (hostCaps.os === 'windows' && detectedUaPlatform === 'Windows') ||
    (hostCaps.os === 'linux' && detectedUaPlatform === 'Linux'),
    `UA platform ${detectedUaPlatform ?? 'missing'} does not match host OS ${hostCaps.os}`);
  add('ua-mobile', spec.uaCH?.mobile === undefined || spec.uaCH.mobile === /Mobile/.test(effectiveUserAgent),
    'UA-CH mobile conflicts with the user agent');

  const expectedCountry = timezoneCountry(spec.timezone);
  add('egress-country', countryPattern.test(spec.egress.country) &&
    (!expectedCountry || expectedCountry === spec.egress.country),
    `Timezone ${spec.timezone} belongs to ${expectedCountry ?? 'an unknown region'}, not egress ${spec.egress.country}`);
  add('egress-mode', spec.egress.mode === 'netns-tun' || spec.egress.mode === 'proxy',
    'egress.mode must be netns-tun or proxy');
  add('egress-endpoint', spec.egress.mode !== 'proxy' || (typeof spec.egress.endpoint === 'string' && spec.egress.endpoint.length > 0),
    'proxy mode requires an egress endpoint');
  add('egress-sticky', spec.egress.sticky === true, 'Persona egress must be sticky');
  add('host-netns', !(hostCaps.os === 'windows' && spec.egress.mode === 'netns-tun'),
    'Windows host cannot create per-persona network namespaces; route this Persona to the WSL2 Worker');
  add('profile-dir', typeof spec.profileDir === 'string' && isAbsolute(spec.profileDir),
    'profileDir must be an absolute path');
  add('profile-secret', typeof spec.profileSecret === 'string' && spec.profileSecret.length >= 32,
    'profileSecret must be at least 32 characters');
  add('fingerprint-seed', spec.fingerprintSeed === undefined ||
    (typeof spec.fingerprintSeed === 'string' && spec.fingerprintSeed.length >= 32),
    'fingerprintSeed must be at least 32 characters when supplied');

  for (const other of others) {
    if (other.id === spec.id) continue;
    if (resolve(other.profileDir) === resolve(spec.profileDir)) {
      add('profile-exclusive', false, `profileDir is already bound to Persona ${other.id}`);
    }
    if (other.profileSecret === spec.profileSecret) {
      add('secret-exclusive', false, `profileSecret is already used by Persona ${other.id}`);
    }
  }
  return { ok: errors.length === 0, checks, errors };
}

export function assertValidPersona(
  spec: PersonaSpec,
  hostCaps: HostCapabilities,
  others: PersonaSpec[] = []
): PersonaValidationResult {
  const result = validatePersona(spec, hostCaps, others);
  if (!result.ok) throw new PersonaValidationError(result.errors.join('; '), result);
  return result;
}

export class PersonaValidationError extends Error {
  readonly statusCode = 422;
  readonly report?: PersonaValidationResult;
  constructor(message: string, report?: PersonaValidationResult) {
    super(message);
    this.name = 'PersonaValidationError';
    this.report = report;
  }
}

export function personaHashInput(spec: PersonaSpec): string {
  return createHash('sha256').update(`${spec.profileSecret}\n${spec.egress.country}\n${spec.timezone}`).digest('hex');
}

export function personaNetworkLabel(mode: PersonaNetworkMode): 'netns-tun' | 'proxy-only' {
  return mode === 'netns-tun' ? 'netns-tun' : 'proxy-only';
}

export function personaPublic(spec: PersonaSpec): PersonaPublic {
  const { profileSecret: _profileSecret, fingerprintSeed: _fingerprintSeed, ...rest } = spec;
  return rest;
}

export function profileDirectoryOwner(profileDir: string): string {
  return createHash('sha256').update(resolve(profileDir)).digest('hex').slice(0, 32);
}

export function hostNetworkSnapshot(): string[] {
  return Object.values(networkInterfaces()).flat()
    .filter((item): item is NonNullable<typeof item> => item !== undefined && item.family === 'IPv4' && !item.internal)
    .map(item => item.address);
}
