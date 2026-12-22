import { chromium, type BrowserContext, type Page } from 'playwright';
import { createHmac, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
export { SignedBinaryManager, BinaryIntegrityError, sha256File } from './signed-binary.js';
import { sha256File } from './signed-binary.js';
import { acquireManagerLock } from './manager-lock.js';
import { resolveRuntime, verifyBuildIdentity, type LaunchRuntime } from './runtime.js';
export * from './runtime.js';
export * from './signed-bundle.js';
export * from './component-store.js';
export * from './node-registry.js';
export * from './archive-unpacker.js';
export * from './ssh-tunnel.js';
export * from './gateway.js';
export * from './page-primitives.js';
export * from './geoip.js';
export * from './resources.js';
import type { CapacitySnapshot } from './resources.js';
import { pageRead, pageExtractTable, pageCapture, type PageReadOptions, type PageExtractTableOptions, type PageCaptureOptions } from './page-primitives.js';
export { ManagerClient } from './manager-client.js';
import {
  normalizeStealthConfig, publicStealthInfo, stealthLaunchArgs, createStealthInitScript, StealthConfigError, MB0002_SOURCE_COVERAGE,
  type NormalizedStealthConfig, type StealthConfigInput, type StealthInfo, type StealthReport, type StealthObservation
} from './stealth.js';
import {
  humanMouseMove as humanMoveOnPage, humanClick as humanClickOnPage,
  humanType as humanTypeOnPage, humanScroll as humanScrollOnPage
} from './humanize.js';
import { detectChallenge as detectOnPage, handleChallenge as handleOnPage, type ChallengeInfo, type ChallengeResult } from './challenge.js';
import { distillPage, type DistilledState, type DistillOptions } from './distill.js';
import {
  guardDocument, attachBrowserPolicy, checkNavigationPolicy, normalizeBrowserPolicy, PolicyBlockedError,
  type BrowserPolicy, type PolicyBlockedEvent
} from './security/policy.js';
export * from './stealth.js';
export * from './humanize.js';
export * from './challenge.js';
export * from './distill.js';
export * from './flight-recorder.js';
export * from './persona.js';
export * from './persona-manager.js';
export * from './persona-checkpoints.js';
export * from './service/handoff.js';
export * from './skill-replay.js';
export * from './security/content-guard.js';
export * from './security/policy.js';

type RuntimeInfo = Omit<LaunchRuntime, 'release'>;

export type BrowserColorScheme = 'light' | 'dark';

export interface BrowserViewport {
  width: number;
  height: number;
}

export interface BrowserEnvironment {
  locale?: string;
  timezoneId?: string;
  colorScheme?: BrowserColorScheme;
  viewport: BrowserViewport;
}

export interface BrowserEnvironmentConfig {
  locale?: string;
  timezoneId?: string;
  colorScheme?: BrowserColorScheme;
  viewport?: BrowserViewport;
}

export interface BrowserProxyConfig {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

export interface BrowserConfig extends BrowserEnvironmentConfig {
  headless?: boolean;
  executablePath?: string;
  profilePath?: string;
  persistent?: boolean;
  timeoutMs?: number;
  stealth?: StealthConfigInput;
  proxy?: BrowserProxyConfig;
  /** Linux only: run the browser under `ip netns exec <namespace>`. */
  networkNamespace?: string;
  /** Immutable domain, upload and network-exfiltration boundary. */
  policy?: BrowserPolicy;
}

export interface NormalizedBrowserConfig {
  headless: boolean;
  persistent: boolean;
  timeoutMs: number;
  executablePath?: string;
  profilePath?: string;
  environment: BrowserEnvironment;
  stealth?: NormalizedStealthConfig;
  proxy?: BrowserProxyConfig;
  networkNamespace?: string;
  policy?: BrowserPolicy;
}

export interface BrowserEnvironmentObservation {
  locale: string;
  languages: string[];
  timezoneId: string;
  colorScheme: BrowserColorScheme;
  viewport: BrowserViewport;
}

export interface BrowserEnvironmentReport {
  expected: BrowserEnvironment;
  observed: BrowserEnvironmentObservation;
  matches: boolean;
}

export interface ProfileInfo {
  id: string;
  name: string;
  createdAt: string;
  environment: BrowserEnvironment;
  stealth?: StealthInfo;
}

export interface BrowserInfo extends RuntimeInfo {
  id: string;
  kind: 'chromium';
  capabilities: string[];
  version: string;
  executablePath: string;
  profilePath: string;
  persistent: boolean;
  connected: boolean;
  pageCount: number;
  startedAt: string;
  environment: BrowserEnvironment;
  stealth?: StealthInfo;
  networkNamespace?: string;
  networkIsolation?: 'netns-tun' | 'proxy-only';
  resources?: { processCount: number; cpuSeconds: number; pageHeapBytes?: number };
}

export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

export class BrowserConfigError extends Error { readonly name = 'BrowserConfigError'; }
export class BrowserLaunchError extends Error { readonly name = 'BrowserLaunchError'; }
export class BrowserLimitError extends Error { readonly name = 'BrowserLimitError'; }
export class BrowserClosedError extends Error { readonly name = 'BrowserClosedError'; }
export class BrowserProfileInUseError extends Error { readonly name = 'BrowserProfileInUseError'; }
export type BrowserCapacityReason = 'slots' | 'memory';

/** 429-class capacity failure with enough detail for an operator to back off safely. */
export class BrowserCapacityError extends Error {
  readonly name = 'BrowserCapacityError';
  constructor(readonly reason: BrowserCapacityReason, readonly snapshot: CapacitySnapshot, readonly retryAfterSeconds = 5) {
    super(reason === 'memory'
      ? `Available memory ${snapshot.memAvailableMb} MB is below the ${snapshot.reserveMb} MB safety reserve`
      : `Maximum ${snapshot.maxInstances} instances reached`);
  }
}

const localePattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const timezonePattern = /^(?:UTC|GMT|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;

function normalizeViewport(input: unknown): BrowserViewport {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BrowserConfigError('viewport must contain integer width and height');
  }
  const viewport = input as Record<string, unknown>;
  const unknown = Object.keys(viewport).filter(key => !['width', 'height'].includes(key));
  if (unknown.length) throw new BrowserConfigError(`Unknown viewport fields: ${unknown.join(', ')}`);
  const { width, height } = viewport;
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      (width as number) < 320 || (width as number) > 3840 ||
      (height as number) < 240 || (height as number) > 2160) {
    throw new BrowserConfigError('viewport must use integer width 320..3840 and height 240..2160');
  }
  return { width: width as number, height: height as number };
}

export function normalizeEnvironment(input: BrowserEnvironmentConfig = {}): BrowserEnvironment {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new BrowserConfigError('Environment must be an object');
  const unknown = Object.keys(input).filter(key => !['locale', 'timezoneId', 'colorScheme', 'viewport'].includes(key));
  if (unknown.length) throw new BrowserConfigError(`Unknown environment fields: ${unknown.join(', ')}`);
  if (input.locale !== undefined && (typeof input.locale !== 'string' || input.locale.length > 35 || !localePattern.test(input.locale))) {
    throw new BrowserConfigError('locale must be a BCP 47 language tag such as en-US');
  }
  if (input.timezoneId !== undefined && (typeof input.timezoneId !== 'string' || input.timezoneId.length > 64 || !timezonePattern.test(input.timezoneId))) {
    throw new BrowserConfigError('timezoneId must be an IANA timezone identifier such as Asia/Singapore');
  }
  if (input.colorScheme !== undefined && !['light', 'dark'].includes(input.colorScheme)) {
    throw new BrowserConfigError('colorScheme must be light or dark');
  }
  return {
    ...(input.locale !== undefined ? { locale: input.locale } : {}),
    ...(input.timezoneId !== undefined ? { timezoneId: input.timezoneId } : {}),
    ...(input.colorScheme !== undefined ? { colorScheme: input.colorScheme } : {}),
    viewport: input.viewport === undefined ? { width: 1280, height: 800 } : normalizeViewport(input.viewport)
  };
}

export function normalizeConfig(config: BrowserConfig = {}): NormalizedBrowserConfig {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new BrowserConfigError('Config must be an object');
  const unknown = Object.keys(config).filter(key => ![
    'headless', 'persistent', 'timeoutMs', 'executablePath', 'profilePath',
    'locale', 'timezoneId', 'colorScheme', 'viewport', 'stealth', 'proxy', 'networkNamespace', 'policy'
  ].includes(key));
  if (unknown.length) throw new BrowserConfigError(`Unknown config fields: ${unknown.join(', ')}`);
  if (config.headless !== undefined && typeof config.headless !== 'boolean') throw new BrowserConfigError('headless must be a boolean');
  if (config.persistent !== undefined && typeof config.persistent !== 'boolean') throw new BrowserConfigError('persistent must be a boolean');
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new BrowserConfigError('timeoutMs must be 1000..120000');
  for (const key of ['executablePath', 'profilePath'] as const) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key]?.trim())) throw new BrowserConfigError(`${key} must be a nonempty path`);
  }
  if (config.persistent && !config.profilePath) throw new BrowserConfigError('persistent sessions require profilePath');
  if (config.networkNamespace !== undefined &&
      (typeof config.networkNamespace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(config.networkNamespace))) {
    throw new BrowserConfigError('networkNamespace must be an interface-safe name');
  }
  let proxy: BrowserProxyConfig | undefined;
  if (config.proxy !== undefined) {
    if (typeof config.proxy !== 'object' || config.proxy === null || Array.isArray(config.proxy)) throw new BrowserConfigError('proxy must be an object');
    const proxyUnknown = Object.keys(config.proxy).filter(key => !['server', 'bypass', 'username', 'password'].includes(key));
    if (proxyUnknown.length) throw new BrowserConfigError(`Unknown proxy fields: ${proxyUnknown.join(', ')}`);
    if (typeof config.proxy.server !== 'string' || !/^(https?|socks[45]):\/\/[^\s]+$/i.test(config.proxy.server)) {
      throw new BrowserConfigError('proxy.server must be an http(s) or socks URL');
    }
    for (const key of ['bypass', 'username', 'password'] as const) {
      if (config.proxy[key] !== undefined && (typeof config.proxy[key] !== 'string' || config.proxy[key]!.length > 2048)) {
        throw new BrowserConfigError(`proxy.${key} must be a string`);
      }
    }
    proxy = { ...config.proxy };
  }
  const environmentInput: BrowserEnvironmentConfig = {};
  if (config.locale !== undefined) environmentInput.locale = config.locale;
  if (config.timezoneId !== undefined) environmentInput.timezoneId = config.timezoneId;
  if (config.colorScheme !== undefined) environmentInput.colorScheme = config.colorScheme;
  if (config.viewport !== undefined) environmentInput.viewport = config.viewport;
  const environment = normalizeEnvironment(environmentInput);
  let stealth: NormalizedStealthConfig | undefined;
  try {
    stealth = normalizeStealthConfig(config.stealth, environment);
  } catch (error) {
    if (error instanceof StealthConfigError) throw new BrowserConfigError(error.message);
    throw error;
  }
  let policy: BrowserPolicy | undefined;
  try {
    policy = normalizeBrowserPolicy(config.policy);
  } catch (error) {
    throw new BrowserConfigError(error instanceof Error ? error.message : 'Invalid browser policy');
  }
  return { headless: config.headless ?? true, persistent: config.persistent ?? false, timeoutMs,
    executablePath: config.executablePath, profilePath: config.profilePath, environment,
    ...(stealth ? { stealth } : {}), ...(proxy ? { proxy } : {}),
    ...(config.networkNamespace ? { networkNamespace: config.networkNamespace } : {}),
    ...(policy ? { policy } : {}) };
}

export class BinaryManager {
  static defaultExecutablePath(): string { return chromium.executablePath(); }

  static async inspect(path = chromium.executablePath()): Promise<{ path: string; sha256: string; bytes: number }> {
    const absolute = resolve(path);
    const file = await stat(absolute);
    if (!file.isFile()) throw new BrowserConfigError('Browser executable must be a regular file');
    const sha256 = await sha256File(absolute);
    return { path: absolute, sha256, bytes: file.size };
  }
}

export class ProfileManager {
  static async prepare(config: ReturnType<typeof normalizeConfig>): Promise<{ path: string; temporary: boolean }> {
    if (config.profilePath) {
      const path = resolve(config.profilePath);
      await mkdir(path, { recursive: true });
      return { path: await realpath(path), temporary: false };
    }
    return { path: await mkdtemp(join(tmpdir(), 'mybrowser-profile-')), temporary: true };
  }
}

function httpUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new BrowserConfigError('Expected an HTTP(S) URL without credentials');
  return url.href;
}

function fingerprintEnvironment(stealth: NormalizedStealthConfig | undefined): Record<string, string> {
  if (!stealth || stealth.mode === 'off') return {};
  const key = (value: string) => Number.parseInt(value.slice(0, 8), 16) >>> 0;
  return {
    MYBROWSER_FP_HARDWARE_CONCURRENCY: String(stealth.fingerprint.hardwareConcurrency),
    MYBROWSER_FP_DEVICE_MEMORY_GIB: String(stealth.fingerprint.deviceMemory),
    MYBROWSER_FP_WEBGL_VENDOR: stealth.fingerprint.gpu.vendor,
    MYBROWSER_FP_WEBGL_RENDERER: stealth.fingerprint.gpu.renderer,
    MYBROWSER_FP_CANVAS_KEY: stealth.canvas.mode === 'noise' ? String(key(stealth.canvasKey)) : '0',
    MYBROWSER_FP_AUDIO_KEY: stealth.audio.mode === 'noise' ? String(key(stealth.audioKey)) : '0',
    MYBROWSER_FP_SITE_SECRET: createHmac('sha256', stealth.seed).update('mb-farbling-v2').digest('hex')
  };
}

export interface BrowserActInput {
  action: 'click' | 'type' | 'scroll' | 'key';
  selector?: string;
  refId?: string;
  text?: string;
  deltaY?: number;
  key?: string;
}

async function readCdpEndpoint(profilePath: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const lines = (await readFile(join(profilePath, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      if (lines.length >= 2 && /^[0-9]+$/.test(lines[0]) && lines[1].startsWith('/')) {
        return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
      }
    } catch { /* Chromium writes the file shortly after launch */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return undefined;
}

export class NavigationError extends Error {
  constructor(readonly statusCode: 500 | 502 | 504, readonly code: string) {
    super(statusCode === 500 ? 'NAVIGATION_INTERNAL_ERROR' : 'NAVIGATION_NETWORK_ERROR');
  }
}

function navigationFailure(error: unknown): Error {
  if (error instanceof PolicyBlockedError || error instanceof NavigationError) return error;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return new NavigationError(504, 'ERR_TIMED_OUT');
    // Only classify Chromium's leading diagnostic, never URLs or the call log.
    const code = /^page[.]goto: net::(ERR_[A-Z_]+)\b/.exec(error.message)?.[1];
    if (code === 'ERR_TIMED_OUT' || code === 'ERR_CONNECTION_TIMED_OUT') return new NavigationError(504, code);
    if (code && ['ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_EMPTY_RESPONSE',
      'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_REFUSED', 'ERR_ADDRESS_UNREACHABLE',
      'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED'].includes(code)) {
      return new NavigationError(502, code);
    }
  }
  return new NavigationError(500, 'UNKNOWN');
}

export class BrowserInstance {
  readonly id = randomUUID();
  readonly startedAt = new Date().toISOString();
  private cleanup?: Promise<void>;
  private closing?: Promise<void>;
  private sampling?: Promise<BrowserInfo['resources']>;
  private observationRefs = new Map<string, { x: number; y: number; width: number; height: number }>();
  private policyAttached = false;
  private policy?: BrowserPolicy;
  private policyReporter?: (event: PolicyBlockedEvent) => void;
  private readonly documentGuards = new WeakMap<Page, Awaited<ReturnType<typeof guardDocument>>>();
  private readonly navigating = new WeakSet<Page>();
  private readonly pageIds = new Map<Page, string>();
  private readonly activePageListeners = new Set<(page: Page) => void>();
  private readonly tabsListeners = new Set<() => void>();
  private activePageRef?: Page;
  private nextTabId = 1;
  private suppressPageActivation = 0;
  private suppressPageTracking = 0;
  constructor(
    private readonly context: BrowserContext,
    readonly executablePath: string,
    readonly profilePath: string,
    readonly persistent: boolean,
    private readonly temporary: boolean,
    readonly environment: BrowserEnvironment,
    private readonly stealth: NormalizedStealthConfig | undefined,
    private readonly onClose: (id: string) => Promise<void>,
    private readonly runtime: RuntimeInfo,
    readonly networkNamespace?: string,
    private readonly cdpEndpointValue?: string,
    private readonly navigationTimeout = 30_000
  ) {
    context.once('close', () => { void this.finish().catch(() => console.error('Browser cleanup failed')); });
    for (const page of context.pages().filter(page => !page.isClosed())) this.trackPage(page);
    this.activePageRef = context.pages().filter(page => !page.isClosed()).at(-1);
    context.on('page', page => {
      if (this.suppressPageTracking > 0) return;
      this.trackPage(page);
      if (this.suppressPageActivation === 0) this.setActivePage(page);
      else this.notifyTabsChanged();
    });
  }

  /** Install an immutable context-level policy after the instance has an ID. */
  attachPolicy(policy: BrowserPolicy, onBlocked?: (event: PolicyBlockedEvent) => void): void {
    if (this.policyAttached) return;
    this.policyAttached = true;
    this.policy = policy;
    this.policyReporter = onBlocked;
    attachBrowserPolicy(this.context, policy, onBlocked);
  }

  private finish(): Promise<void> {
    return this.cleanup ??= (async () => {
      try {
        if (this.temporary) await rm(this.profilePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } finally { await this.onClose(this.id); }
    })();
  }

  info(): BrowserInfo {
    const closed = Boolean(this.closing || this.cleanup);
    return { ...this.runtime, id: this.id, kind: 'chromium',
      capabilities: ['dom', 'screenshot', 'navigation', 'stealth', 'humanize', 'challenge'],
      version: this.context.browser()?.version() ?? 'unknown',
      profilePath: this.profilePath, persistent: this.persistent, connected: !closed && (this.context.browser()?.isConnected() ?? true),
      pageCount: closed ? 0 : this.context.pages().length, startedAt: this.startedAt,
      environment: { ...this.environment, viewport: { ...this.environment.viewport } },
      ...(this.stealth ? { stealth: publicStealthInfo(this.stealth) } : {}),
      ...(this.networkNamespace ? { networkNamespace: this.networkNamespace, networkIsolation: 'netns-tun' as const } : {}) };
  }

  async environmentReport(): Promise<BrowserEnvironmentReport> {
    const page = await this.createPage(false, false);
    try {
      await page.goto('about:blank');
      const observed = await page.evaluate((): BrowserEnvironmentObservation => ({
        locale: navigator.language,
        languages: [...navigator.languages],
        timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
        colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
        viewport: { width: window.innerWidth, height: window.innerHeight }
      }));
      const expected: BrowserEnvironment = { ...this.environment, viewport: { ...this.environment.viewport } };
      const matches = (expected.locale === undefined || observed.locale === expected.locale) &&
        (expected.timezoneId === undefined || observed.timezoneId === expected.timezoneId) &&
        (expected.colorScheme === undefined || observed.colorScheme === expected.colorScheme) &&
        observed.viewport.width === expected.viewport.width && observed.viewport.height === expected.viewport.height;
      return { expected, observed, matches };
    } finally { await page.close(); }
  }

  private livePages(): Page[] {
    return this.context.pages().filter(page => !page.isClosed());
  }

  private tabIdFor(page: Page): string {
    let tabId = this.pageIds.get(page);
    if (!tabId) {
      tabId = `tab-${this.nextTabId++}`;
      this.pageIds.set(page, tabId);
    }
    return tabId;
  }

  private trackPage(page: Page): void {
    const first = !this.pageIds.has(page);
    this.tabIdFor(page);
    if (!first) return;
    page.on('close', () => this.handlePageClosed(page));
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.notifyTabsChanged();
    });
    page.on('load', () => this.notifyTabsChanged());
  }

  private notifyTabsChanged(): void {
    for (const listener of this.tabsListeners) {
      try { listener(); } catch { /* tab observers must not affect the browser */ }
    }
  }

  private emitActivePage(page: Page): void {
    for (const listener of this.activePageListeners) {
      try { listener(page); } catch { /* stream observers must not affect the browser */ }
    }
  }

  private setActivePage(page: Page): void {
    if (page.isClosed()) return;
    const changed = this.activePageRef !== page;
    this.activePageRef = page;
    if (changed) this.emitActivePage(page);
    this.notifyTabsChanged();
  }

  private handlePageClosed(page: Page): void {
    const wasActive = this.activePageRef === page;
    this.pageIds.delete(page);
    if (wasActive) {
      const next = this.livePages().at(-1);
      this.activePageRef = next;
      if (next) this.emitActivePage(next);
    }
    this.notifyTabsChanged();
    if (!this.livePages().length && !this.closing && !this.cleanup) {
      void this.createPage(true).catch(() => undefined);
    }
  }

  /** Subscribe to active-page changes; used to rebind a CDP screencast. */
  onActivePageChanged(listener: (page: Page) => void): () => void {
    this.activePageListeners.add(listener);
    return () => { this.activePageListeners.delete(listener); };
  }

  /** Subscribe to tab create, activate, close and URL/title changes. */
  onTabsChanged(listener: () => void): () => void {
    this.tabsListeners.add(listener);
    return () => { this.tabsListeners.delete(listener); };
  }

  private async tabInfo(page: Page): Promise<BrowserTabInfo> {
    let title = '';
    try { title = await page.title(); } catch { /* page may be navigating or closed */ }
    return { tabId: this.tabIdFor(page), url: page.url(), title, active: this.activePageRef === page };
  }

  async tabs(): Promise<BrowserTabInfo[]> {
    const pages = this.livePages();
    if (!pages.length) return [];
    await this.activePage();
    return await Promise.all(pages.map(page => this.tabInfo(page)));
  }

  private pageForTab(tabId: string): Page {
    for (const [page, id] of this.pageIds) {
      if (id === tabId && !page.isClosed()) return page;
    }
    throw new Error('Tab not found');
  }

  async createTab(url?: string): Promise<BrowserTabInfo> {
    const page = await this.createPage(true);
    this.trackPage(page);
    this.setActivePage(page);
    if (url && url.trim() && url.trim() !== 'about:blank') await this.goto(url);
    return await this.tabInfo(page);
  }

  async activateTab(tabId: string): Promise<BrowserTabInfo> {
    const page = this.pageForTab(tabId);
    this.setActivePage(page);
    await page.bringToFront().catch(() => undefined);
    return await this.tabInfo(page);
  }

  async closeTab(tabId: string): Promise<{ reset: boolean }> {
    const page = this.pageForTab(tabId);
    const pages = this.livePages();
    if (pages.length <= 1) {
      await page.goto('about:blank', { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      this.setActivePage(page);
      return { reset: true };
    }
    const wasActive = this.activePageRef === page;
    await page.close();
    this.pageIds.delete(page);
    if (wasActive) {
      const next = this.livePages().at(-1);
      if (next) {
        this.setActivePage(next);
        await next.bringToFront().catch(() => undefined);
      }
    }
    this.notifyTabsChanged();
    return { reset: false };
  }

  async navigateAction(action: 'back' | 'forward' | 'reload'): Promise<{ action: string; url: string; title: string }> {
    const page = this.activePage();
    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded' });
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded' });
    else await page.reload({ waitUntil: 'domcontentloaded' });
    let title = '';
    try { title = await page.title(); } catch { /* page may still be navigating */ }
    this.notifyTabsChanged();
    return { action, url: page.url(), title };
  }

  private activePage(): Page {
    const pages = this.livePages();
    if (this.activePageRef && !this.activePageRef.isClosed() && pages.includes(this.activePageRef)) return this.activePageRef;
    const page = pages.at(-1);
    if (!page) throw new BrowserClosedError('No open page');
    this.trackPage(page);
    this.setActivePage(page);
    return page;
  }

  async humanClick(selector: string): Promise<void> { await humanClickOnPage(this.activePage(), selector); }

  async distilledState(options: DistillOptions = {}): Promise<DistilledState> {
    const state = await distillPage(this.activePage(), options);
    this.observationRefs = new Map(state.nodes.map(node => [node.refId, { x: node.x, y: node.y, width: node.width, height: node.height }]));
    return state;
  }

  async pageRead(options: PageReadOptions = {}) {
    return await pageRead(this.activePage(), options);
  }

  async pageExtractTable(options: PageExtractTableOptions = {}) {
    return await pageExtractTable(this.activePage(), options);
  }

  async pageCapture(options: PageCaptureOptions = {}) {
    return await pageCapture(this.activePage(), options);
  }

  /** Browser-level CDP WebSocket endpoint of this owned Chromium process. */
  cdpEndpoint(): string | undefined {
    return this.cdpEndpointValue;
  }

  async act(input: BrowserActInput): Promise<{ ok: true; action: string }> {
    const page = this.activePage();
    if (this.policy && this.policy.allowFileUpload !== true && input.selector) {
      const locator = page.locator(input.selector);
      const isFileInput = await locator.count().then(async count => count > 0
        ? await locator.evaluate(element => element instanceof HTMLInputElement && element.type === 'file')
        : false).catch(() => false);
      if (isFileInput) throw new PolicyBlockedError('file_upload_not_allowed', page.url());
    }
    const refPoint = (refId: string | undefined) => {
      if (!refId) throw new Error('refId is required');
      const rect = this.observationRefs.get(refId);
      if (!rect) throw new Error('Unknown refId; call browser_observe first');
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    if (input.action === 'click') {
      if (input.refId) { const point = refPoint(input.refId); await page.mouse.click(point.x, point.y); }
      else if (input.selector) await humanClickOnPage(page, input.selector);
      else throw new Error('click requires selector or refId');
    } else if (input.action === 'type') {
      if (typeof input.text !== 'string') throw new Error('type requires text');
      if (input.refId) {
        const point = refPoint(input.refId);
        await page.mouse.click(point.x, point.y);
        await page.keyboard.type(input.text);
      } else if (input.selector) await humanTypeOnPage(page, input.selector, input.text);
      else throw new Error('type requires selector or refId');
    } else if (input.action === 'scroll') {
      if (typeof input.deltaY !== 'number' || !Number.isFinite(input.deltaY)) throw new Error('scroll requires deltaY');
      await humanScrollOnPage(page, input.deltaY);
    } else if (input.action === 'key') {
      if (typeof input.key !== 'string' || !input.key || input.key.length > 80) throw new Error('key requires a key name');
      await page.keyboard.press(input.key);
    } else throw new Error('Unsupported browser action');
    return { ok: true, action: input.action };
  }

  /** Whitelisted audit metadata; never includes typed plaintext or ref coordinates. */
  async auditAction(input: BrowserActInput): Promise<Record<string, unknown>> {
    const metadata: Record<string, unknown> = { action: input.action };
    if (typeof input.selector === 'string' && input.selector.length <= 256) metadata.selector = input.selector;
    if (input.action === 'key' && typeof input.key === 'string') metadata.key = input.key;
    if (input.action === 'scroll' && typeof input.deltaY === 'number') metadata.deltaY = input.deltaY;
    if (input.action === 'type') {
      metadata.hasText = typeof input.text === 'string' && input.text.length > 0;
      if (input.selector) {
        const selector = input.selector;
        metadata.isPassword = await this.activePage().locator(selector).count()
          .then(async count => count > 0
            ? await this.activePage().locator(selector).evaluate(element =>
              element instanceof HTMLInputElement && element.type === 'password')
            : false)
          .catch(() => false);
      } else metadata.isPassword = false;
    }
    return metadata;
  }

  /** Return a human-readable reason when a policy requires takeover for an action. */
  async handoffRequiredFor(input: BrowserActInput): Promise<string | undefined> {
    const requirements = this.policy?.requireHumanFor;
    if (!requirements?.length || !input.selector) return undefined;
    const page = this.activePage();
    const locator = page.locator(input.selector);
    const descriptor = await locator.count().then(async count => count > 0 ? await locator.evaluate(element => ({
      tag: element.tagName.toLowerCase(),
      type: (element as HTMLInputElement).type?.toLowerCase() ?? '',
      role: element.getAttribute('role') ?? ''
    })) : null).catch(() => null);
    if (!descriptor) return undefined;
    if (requirements.includes('password_input') && input.action === 'type' &&
        descriptor.tag === 'input' && descriptor.type === 'password') return 'password input requires human confirmation';
    if (requirements.includes('file_upload') && input.action === 'click' &&
        descriptor.tag === 'input' && descriptor.type === 'file') return 'file upload requires human confirmation';
    if (requirements.includes('sensitive_submit') && input.action === 'click' &&
        ((descriptor.tag === 'button' || descriptor.tag === 'input') && descriptor.type === 'submit')) {
      return 'sensitive submit requires human confirmation';
    }
    return undefined;
  }

  async keyframe(): Promise<string> {
    return (await this.activePage().screenshot({ type: 'png' })).toString('base64');
  }
  async humanType(selector: string, text: string): Promise<void> { await humanTypeOnPage(this.activePage(), selector, text); }
  async humanScroll(deltaY: number): Promise<void> { await humanScrollOnPage(this.activePage(), deltaY); }
  async mouseMove(x: number, y: number): Promise<void> { await humanMoveOnPage(this.activePage(), x, y); }
  async detectChallenge(): Promise<ChallengeInfo | null> { return detectOnPage(this.activePage()); }
  async solveChallenge(): Promise<ChallengeResult> {
    if (!this.stealth) return { detected: false, solved: false, method: 'none', elapsedMs: 0, reason: 'stealth-disabled' };
    return handleOnPage(this.activePage(), this.stealth.challenge);
  }

  async stealthReport(): Promise<StealthReport> {
    if (!this.stealth || this.stealth.mode === 'off') return { enabled: false, checks: {}, matches: true };
    const page = await this.createPage(false, false);
    try {
      await page.goto('about:blank');
      const observed = await page.evaluate((): StealthObservation => {
        const nav = navigator as Navigator & { deviceMemory?: number };
        const canvas = document.createElement('canvas');
        canvas.width = 240;
        canvas.height = 40;
        const context = canvas.getContext('2d');
        if (context) {
          context.fillStyle = '#f60';
          context.fillRect(10, 10, 100, 20);
          context.fillStyle = '#069';
          context.font = '16px Arial';
          context.fillText('MyBrowser stealth', 15, 25);
        }
        const first = canvas.toDataURL();
        const second = canvas.toDataURL();
        return {
          webdriver: nav.webdriver,
          userAgent: nav.userAgent,
          platform: nav.platform,
          language: nav.language,
          languages: [...nav.languages],
          hardwareConcurrency: nav.hardwareConcurrency,
          deviceMemory: nav.deviceMemory ?? null,
          maxTouchPoints: nav.maxTouchPoints,
          canvasStable: first === second
        };
      });
      const info = publicStealthInfo(this.stealth);
      const checks: Record<string, boolean> = {
        webdriverHidden: observed.webdriver === false,
        userAgent: observed.userAgent === info.userAgent,
        platform: observed.platform === info.platform,
        language: observed.language === info.language,
        hardwareConcurrency: observed.hardwareConcurrency === info.hardwareConcurrency,
        deviceMemory: observed.deviceMemory === info.deviceMemory,
        maxTouchPoints: observed.maxTouchPoints === info.maxTouchPoints,
        ...(this.stealth.mode === 'cloak' ? { canvasStable: observed.canvasStable } : {})
      };
      return { enabled: true, info, observed, checks, matches: Object.values(checks).every(Boolean) };
    } finally { await page.close(); }
  }

  /** Best-effort OS pid of this browser process, used only for crash recovery metadata. */
  async browserProcessId(): Promise<number | undefined> {
    const browser = this.context.browser();
    if (!browser?.isConnected()) return undefined;
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      return processInfo.find(item => item.type === 'browser')?.id;
    } finally {
      await session.detach();
    }
  }

  /** Query only this browser's own DevTools pipe. No TCP debugger or OS PID lookup. */
  async sample(): Promise<BrowserInfo> {
    const resources = await (this.sampling ??= this.measure().catch(() => undefined).finally(() => { this.sampling = undefined; }));
    return { ...this.info(), resources };
  }

  private async measure(): Promise<BrowserInfo['resources']> {
    const browser = this.context.browser();
    if (!browser?.isConnected()) return;
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const page = this.context.pages()[0];
      let pageHeapBytes: number | undefined;
      if (page) {
        const pageSession = await this.context.newCDPSession(page);
        try { pageHeapBytes = (await pageSession.send('Runtime.getHeapUsage')).usedSize; }
        finally { await pageSession.detach(); }
      }
      return { processCount: processInfo.length, cpuSeconds: processInfo.reduce((sum, item) => sum + item.cpuTime, 0), pageHeapBytes };
    } finally { await session.detach(); }
  }

  async newPage(): Promise<Page> {
    return await this.createPage(true);
  }

  private async createPage(activate: boolean, track = true): Promise<Page> {
    if (this.closing || this.cleanup) throw new BrowserClosedError('Browser instance is closed');
    const previousActivation = this.suppressPageActivation;
    const previousTracking = this.suppressPageTracking;
    if (!activate) this.suppressPageActivation++;
    if (!track) this.suppressPageTracking++;
    try {
      const page = await this.context.newPage();
      if (track) {
        this.trackPage(page);
        if (activate) this.setActivePage(page);
      }
      return page;
    } finally {
      this.suppressPageActivation = previousActivation;
      this.suppressPageTracking = previousTracking;
    }
  }

  /** Current active page, used by the authenticated screencast bridge. */
  async pageForStream(): Promise<Page> {
    return this.activePage();
  }

  async goto(url: string): Promise<{ title: string; url: string; status: number | null }> {
    const target = httpUrl(url);
    if (this.policy) checkNavigationPolicy(target, this.policy);
    const page = this.activePage();
    if (this.navigating.has(page)) throw new NavigationError(500, 'NAVIGATION_IN_PROGRESS');
    this.navigating.add(page);
    let guard: Awaited<ReturnType<typeof guardDocument>> | undefined;
    try {
      if (this.policy) {
        guard = this.documentGuards.get(page);
        if (!guard) {
          guard = await guardDocument(page, this.policy, this.policyReporter);
          this.documentGuards.set(page, guard);
        }
        guard.begin(target);
      }
      const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeout });
      const failure = guard?.failure();
      if (failure) throw failure;
      this.setActivePage(page);
      return { title: await page.title(), url: page.url(), status: response?.status() ?? null };
    } catch (error) {
      throw guard?.failure() ?? navigationFailure(error);
    } finally {
      guard?.end();
      this.navigating.delete(page);
    }
  }

  async screenshot(path: string, url?: string): Promise<string> {
    const page = url ? await this.createPage(false, false) : await this.activePage();
    if (url) await page.goto(httpUrl(url), { waitUntil: 'domcontentloaded' });
    await page.screenshot({ path, fullPage: true });
    return resolve(path);
  }

  close(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    return this.closing ??= this.context.close().then(() => this.finish()).catch(error => {
      this.closing = undefined;
      throw error;
    });
  }
}

export class BrowserManager {
  private readonly instances = new Map<string, BrowserInstance>();
  private readonly pending = new Set<Promise<BrowserInstance>>();
  private closing = false;
  constructor(
    readonly maxInstances = 4,
    private readonly expectedPolicy?: string | null,
    private readonly onPolicyBlocked?: (event: PolicyBlockedEvent & { instanceId: string }) => void
  ) {
    if (!Number.isInteger(maxInstances) || maxInstances < 1 || maxInstances > 32) throw new BrowserConfigError('maxInstances must be 1..32');
  }

  async launch(input: BrowserConfig = {}): Promise<BrowserInstance> {
    if (this.closing) throw new BrowserClosedError('Browser manager is closing');
    if (this.instances.size + this.pending.size >= this.maxInstances) throw new BrowserLimitError(`Maximum ${this.maxInstances} instances reached`);
    const launch = this.start(normalizeConfig(input));
    this.pending.add(launch);
    try { return await launch; } finally { this.pending.delete(launch); }
  }

  private async start(config: ReturnType<typeof normalizeConfig>): Promise<BrowserInstance> {
    const { release, ...runtime } = await resolveRuntime(config.executablePath, this.expectedPolicy);
    const { executablePath } = runtime;
    let profile: Awaited<ReturnType<typeof ProfileManager.prepare>> | undefined;
    let unlock: (() => Promise<void>) | undefined;
    let context: BrowserContext | undefined;
    let netnsDirectory: string | undefined;
    let launchExecutablePath = executablePath;
    const free = async () => {
      try { await unlock?.(); } finally {
        await release?.();
        if (netnsDirectory) await rm(netnsDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    };
    try {
      if (config.networkNamespace) {
        if (process.platform !== 'linux') throw new BrowserConfigError('networkNamespace requires Linux/WSL');
        const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
        netnsDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-netns-'));
        launchExecutablePath = join(netnsDirectory, 'run.sh');
        await writeFile(launchExecutablePath,
          `#!/bin/sh\nexec ip netns exec ${quote(config.networkNamespace)} ${quote(executablePath)} "$@"\n`,
          { mode: 0o700 });
        await chmod(launchExecutablePath, 0o700);
      }
      const binary = await stat(launchExecutablePath).catch(() => null);
      if (!binary?.isFile()) throw new BrowserConfigError(`Browser executable not found: ${executablePath}`);
      profile = await ProfileManager.prepare(config);
      if (!profile.temporary) {
        try { unlock = await acquireManagerLock('profile:' + profile.path, 'Browser profile is already in use'); }
        catch { throw new BrowserProfileInUseError('Could not exclusively lock this browser profile'); }
      }
      const stealthArgs = stealthLaunchArgs(config.stealth);
      const fingerprintEnv = fingerprintEnvironment(config.stealth);
      const effectiveLocale = config.environment.locale ?? config.stealth?.locale;
      const effectiveTimezoneId = config.environment.timezoneId ?? config.stealth?.timezoneId;
      context = await chromium.launchPersistentContext(profile.path, {
        executablePath: launchExecutablePath, headless: config.headless, timeout: config.timeoutMs,
        chromiumSandbox: process.env.MYBROWSER_CHROMIUM_SANDBOX !== '0' &&
          !(config.networkNamespace && typeof process.getuid === 'function' && process.getuid() === 0),
        ...(stealthArgs.length ? { ignoreDefaultArgs: ['--enable-automation'] } : {}),
        args: ['--site-per-process', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', ...stealthArgs],
        ...(Object.keys(fingerprintEnv).length ? {
          env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), ...fingerprintEnv }
        } : {}),
        acceptDownloads: config.policy?.allowDownloads === true, permissions: [],
        ...(config.proxy ? { proxy: config.proxy } : {}),
        viewport: { ...config.environment.viewport },
        ...(effectiveLocale ? { locale: effectiveLocale } : {}),
        ...(effectiveTimezoneId ? { timezoneId: effectiveTimezoneId } : {}),
        ...(config.environment.colorScheme ? { colorScheme: config.environment.colorScheme } : {})
      });
      const sourceFingerprint = runtime.patchVersion?.includes('MB-0002') ?? false;
      if (config.stealth && config.stealth.mode !== 'off') {
        await context.addInitScript(createStealthInitScript(
          config.stealth, sourceFingerprint ? MB0002_SOURCE_COVERAGE : {}));
      }
      if (this.closing || !context.browser()?.isConnected()) throw new BrowserClosedError('Browser closed during launch');
      if (runtime.expectedVersion && context.browser()?.version() !== runtime.expectedVersion) throw new BrowserConfigError('Unexpected Chromium version');
      await verifyBuildIdentity(context, runtime);
      if (this.closing || !context.browser()?.isConnected()) throw new BrowserClosedError('Browser closed during identity check');
      const cdpEndpoint = await readCdpEndpoint(profile.path);
      const instance = new BrowserInstance(context, executablePath, profile.path, !profile.temporary, profile.temporary, config.environment, config.stealth, async id => {
        try { await free(); } finally { this.instances.delete(id); }
      }, runtime, config.networkNamespace, cdpEndpoint, config.timeoutMs);
      if (config.policy) {
        instance.attachPolicy(config.policy, event => this.onPolicyBlocked?.({ ...event, instanceId: instance.id }));
      }
      this.instances.set(instance.id, instance);
      return instance;
    } catch (error) {
      try {
        await context?.close();
        if (profile?.temporary) await rm(profile.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } finally { await free(); }
      if (error instanceof BrowserConfigError || error instanceof BrowserClosedError || error instanceof BrowserProfileInUseError) throw error;
      throw new BrowserLaunchError(`Could not launch Chromium: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  list(): BrowserInfo[] { return [...this.instances.values()].map(instance => instance.info()); }
  async sample(): Promise<BrowserInfo[]> { return Promise.all([...this.instances.values()].map(instance => instance.sample())); }
  get activeCount(): number { return this.instances.size + this.pending.size; }
  get idle(): boolean { return !this.pending.size && !this.instances.size; }
  get(id: string): BrowserInstance | undefined { return this.instances.get(id); }
  async stop(id: string): Promise<boolean> {
    const instance = this.instances.get(id);
    if (!instance) return false;
    await instance.close();
    return true;
  }
  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.pending);
    await Promise.all([...this.instances.values()].map(instance => instance.close()));
  }
}
