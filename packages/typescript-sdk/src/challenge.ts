import type { Page } from 'playwright';
import { humanClick, humanClickElementBox } from './humanize.js';
import { guardedFetch } from './network-guard.js';

export type ChallengeProvider = 'turnstile' | 'recaptcha' | 'hcaptcha' | 'datadome' | 'perimeterx' | 'akamai' | 'aws-waf' | 'unknown';
export type ChallengeKind = 'checkbox' | 'invisible' | 'interstitial' | 'image' | 'unknown';

export interface ChallengeInfo {
  provider: ChallengeProvider;
  kind: ChallengeKind;
  url: string;
  siteKey?: string;
  tokenField: string;
}

export interface ChallengeSolverInput {
  type?: 'none' | 'http';
  url?: string;
  key?: string;
  timeoutMs?: number;
}

export interface ChallengeConfigInput {
  mode?: 'off' | 'detect' | 'auto';
  timeoutMs?: number;
  pollMs?: number;
  manualFallback?: boolean;
  solver?: ChallengeSolverInput;
}

export interface NormalizedChallengeConfig {
  mode: 'off' | 'detect' | 'auto';
  timeoutMs: number;
  pollMs: number;
  manualFallback: boolean;
  solver: { type: 'none' | 'http'; url?: string; key?: string; timeoutMs: number };
}

export interface ChallengeResult {
  detected: boolean;
  solved: boolean;
  provider?: ChallengeProvider;
  kind?: ChallengeKind;
  method: 'none' | 'wait' | 'click' | 'solver' | 'manual';
  elapsedMs: number;
  reason?: string;
}

export class ChallengeConfigError extends Error {
  readonly name = 'ChallengeConfigError';
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const tokenSelectors: Record<ChallengeProvider, string> = {
  turnstile: 'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]',
  recaptcha: 'textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"]',
  hcaptcha: 'textarea[name="h-captcha-response"], input[name="h-captcha-response"]',
  datadome: 'input[name="dd-captcha"], #dd-captcha-token',
  perimeterx: 'input[name="_pxcaptcha"], input[name="px-captcha"], #px-captcha-token',
  akamai: 'input[name="akamai-token"], #akamai-token',
  'aws-waf': 'input[name="aws-waf-token"]',
  unknown: 'input[name*="captcha"], input[name*="token"], textarea[name*="captcha"], textarea[name*="token"]'
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(input: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(input).filter(key => !allowed.includes(key));
  if (unknown.length) throw new ChallengeConfigError(`Unknown ${label} fields: ${unknown.join(', ')}`);
}

export function normalizeChallengeConfig(input: unknown): NormalizedChallengeConfig {
  const defaults: NormalizedChallengeConfig = {
    mode: 'off', timeoutMs: 120_000, pollMs: 800, manualFallback: true,
    solver: { type: 'none', timeoutMs: 60_000 }
  };
  if (input === undefined) return defaults;
  if (!isRecord(input)) throw new ChallengeConfigError('stealth.challenge must be an object');
  rejectUnknown(input, ['mode', 'timeoutMs', 'pollMs', 'manualFallback', 'solver'], 'stealth.challenge');
  const mode = input.mode ?? 'auto';
  if (!['off', 'detect', 'auto'].includes(mode as string)) throw new ChallengeConfigError('stealth.challenge.mode must be off, detect or auto');
  const timeoutMs = input.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 600_000) {
    throw new ChallengeConfigError('stealth.challenge.timeoutMs must be 1000..600000');
  }
  const pollMs = input.pollMs ?? 800;
  if (!Number.isInteger(pollMs) || (pollMs as number) < 100 || (pollMs as number) > 10_000) {
    throw new ChallengeConfigError('stealth.challenge.pollMs must be 100..10000');
  }
  if (input.manualFallback !== undefined && typeof input.manualFallback !== 'boolean') {
    throw new ChallengeConfigError('stealth.challenge.manualFallback must be a boolean');
  }
  let solver: NormalizedChallengeConfig['solver'] = { type: 'none', timeoutMs: 60_000 };
  if (input.solver !== undefined) {
    if (!isRecord(input.solver)) throw new ChallengeConfigError('stealth.challenge.solver must be an object');
    rejectUnknown(input.solver, ['type', 'url', 'key', 'timeoutMs'], 'stealth.challenge.solver');
    const type = input.solver.type ?? 'none';
    if (!['none', 'http'].includes(type as string)) throw new ChallengeConfigError('stealth.challenge.solver.type must be none or http');
    const url = input.solver.url ?? process.env.MYBROWSER_SOLVER_URL;
    const key = input.solver.key ?? process.env.MYBROWSER_SOLVER_KEY;
    const solverTimeout = input.solver.timeoutMs ?? 60_000;
    if (!Number.isInteger(solverTimeout) || (solverTimeout as number) < 1000 || (solverTimeout as number) > 600_000) {
      throw new ChallengeConfigError('stealth.challenge.solver.timeoutMs must be 1000..600000');
    }
    if (type === 'http') {
      if (typeof url !== 'string') throw new ChallengeConfigError('stealth.challenge.solver.url is required for an http solver');
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new ChallengeConfigError('stealth.challenge.solver.url must be a valid HTTP(S) URL'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new ChallengeConfigError('stealth.challenge.solver.url must use http or https');
      if (parsed.username || parsed.password) throw new ChallengeConfigError('stealth.challenge.solver.url must not contain credentials');
      if (key !== undefined && (typeof key !== 'string' || !key)) throw new ChallengeConfigError('stealth.challenge.solver.key must be a nonempty string');
      solver = { type: 'http', url, ...(key ? { key } : {}), timeoutMs: solverTimeout as number };
    }
  }
  return {
    mode: mode as NormalizedChallengeConfig['mode'],
    timeoutMs: timeoutMs as number,
    pollMs: pollMs as number,
    manualFallback: input.manualFallback ?? true,
    solver
  };
}

interface ChallengeDom {
  title: string;
  text: string;
  siteKey: string | null;
  turnstile: boolean;
  turnstileInvisible: boolean;
  turnstileToken: string;
  recaptcha: boolean;
  recaptchaInvisible: boolean;
  recaptchaToken: string;
  hcaptcha: boolean;
  hcaptchaInvisible: boolean;
  hcaptchaToken: string;
  datadome: boolean;
  perimeterx: boolean;
  akamai: boolean;
  aws: boolean;
  awsToken: string;
}

const detectScript = `(() => {
  const text = ((document.body && document.body.innerText) || '').slice(0, 20000).toLowerCase();
  const title = document.title.toLowerCase();
  const visible = (element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0;
  };
  const exists = (selectors) => selectors.some((selector) =>
    Array.from(document.querySelectorAll(selector)).some(visible));
  const attr = (selectors, name) => {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      const value = element && element.getAttribute(name);
      if (value) return value;
    }
    return null;
  };
  const value = (selector) => {
    const element = document.querySelector(selector);
    return (element && element.value && element.value.trim()) || '';
  };
  return {
    title, text,
    siteKey: attr(['[data-sitekey]'], 'data-sitekey'),
    turnstile: exists(['.cf-turnstile', 'iframe[src*="challenges.cloudflare.com"]']),
    turnstileInvisible: attr(['.cf-turnstile', '[data-sitekey]'], 'data-size') === 'invisible',
    turnstileToken: value('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'),
    recaptcha: exists(['.g-recaptcha', 'iframe[src*="google.com/recaptcha"]', 'iframe[src*="recaptcha"]', 'textarea[name="g-recaptcha-response"]']),
    recaptchaInvisible: attr(['.g-recaptcha'], 'data-size') === 'invisible',
    recaptchaToken: value('textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"]'),
    hcaptcha: exists(['.h-captcha', 'iframe[src*="hcaptcha.com"]', 'textarea[name="h-captcha-response"]']),
    hcaptchaInvisible: attr(['.h-captcha'], 'data-size') === 'invisible',
    hcaptchaToken: value('textarea[name="h-captcha-response"], input[name="h-captcha-response"]'),
    datadome: exists(['#datadome-captcha', '.datadome', 'iframe[src*="captcha-delivery.com"]']),
    perimeterx: exists(['#px-captcha', 'iframe[src*="perimeterx"]', 'iframe[src*="px-cdn.net"]']),
    akamai: exists(['#sec-if-cpt-container', 'iframe[src*="akamai"]']),
    aws: exists(['input[name="aws-waf-token"]', '#captcha-container', 'iframe[src*="awswaf"]', 'script[src*="awswaf"]']),
    awsToken: value('input[name="aws-waf-token"]')
  };
})()`;

export async function detectChallenge(page: Page): Promise<ChallengeInfo | null> {
  const dom = await page.evaluate<ChallengeDom>(detectScript);

  const url = page.url();
  const widgets: { provider: ChallengeProvider; present: boolean; invisible: boolean }[] = [
    { provider: 'turnstile', present: dom.turnstile, invisible: dom.turnstileInvisible },
    { provider: 'recaptcha', present: dom.recaptcha, invisible: dom.recaptchaInvisible },
    { provider: 'hcaptcha', present: dom.hcaptcha, invisible: dom.hcaptchaInvisible },
    { provider: 'datadome', present: dom.datadome, invisible: false },
    { provider: 'perimeterx', present: dom.perimeterx, invisible: false },
    { provider: 'akamai', present: dom.akamai, invisible: false },
    { provider: 'aws-waf', present: dom.aws, invisible: false }
  ];
  const active = widgets.find(widget => widget.present);
  if (active) {
    const kind: ChallengeKind = active.invisible
      ? 'invisible'
      : ['datadome', 'perimeterx', 'akamai'].includes(active.provider) ? 'image' : 'checkbox';
    return {
      provider: active.provider,
      kind,
      url,
      tokenField: tokenSelectors[active.provider],
      ...(dom.siteKey ? { siteKey: dom.siteKey } : {})
    };
  }

  const titleAndText = `${dom.title} ${dom.text}`;
  const interstitial = /just a moment|checking your browser|verify you are human|verifying you are human|attention required|access denied|human verification|complete the security check|人机验证|安全验证|验证您是真人|请完成验证/;
  if (!interstitial.test(titleAndText)) return null;
  let provider: ChallengeProvider = 'unknown';
  if (/cloudflare|just a moment|checking your browser/.test(titleAndText)) provider = 'turnstile';
  else if (/datadome|captcha-delivery/.test(titleAndText)) provider = 'datadome';
  else if (/perimeterx|px-captcha/.test(titleAndText)) provider = 'perimeterx';
  else if (/akamai/.test(titleAndText)) provider = 'akamai';
  else if (/aws waf|awswaf/.test(titleAndText)) provider = 'aws-waf';
  else if (/hcaptcha/.test(titleAndText)) provider = 'hcaptcha';
  else if (/recaptcha/.test(titleAndText)) provider = 'recaptcha';
  return {
    provider,
    kind: 'interstitial',
    url,
    tokenField: tokenSelectors[provider],
    ...(dom.siteKey ? { siteKey: dom.siteKey } : {})
  };
}

async function tokenValue(page: Page, provider: ChallengeProvider): Promise<string> {
  try {
    return await page.evaluate(selector => {
      const element = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
      return element?.value?.trim() ?? '';
    }, tokenSelectors[provider]);
  } catch { return ''; }
}

async function waitForPass(page: Page, provider: ChallengeProvider, timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tokenValue(page, provider)) return true;
    let current: ChallengeInfo | null | undefined;
    try { current = await detectChallenge(page); } catch { current = undefined; }
    if (current === null) return true;
    if (current && current.provider !== provider) return true;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  return false;
}

async function clickChallenge(page: Page, info: ChallengeInfo): Promise<boolean> {
  const attempts: (() => Promise<boolean>)[] = [];
  if (info.provider === 'turnstile') {
    attempts.push(async () => humanClickElementBox(page, 'iframe[src*="challenges.cloudflare.com"]', 30, 30));
    attempts.push(async () => { await humanClick(page, '.cf-turnstile button'); return true; });
    attempts.push(async () => { await humanClick(page, '.cf-turnstile input[type="checkbox"]'); return true; });
    attempts.push(async () => { await humanClick(page, '.cf-turnstile'); return true; });
  } else if (info.provider === 'recaptcha') {
    attempts.push(async () => humanClickElementBox(page, 'iframe[title*="reCAPTCHA"], iframe[src*="recaptcha"]', 30, 30));
    attempts.push(async () => { await humanClick(page, '.g-recaptcha'); return true; });
  } else if (info.provider === 'hcaptcha') {
    attempts.push(async () => humanClickElementBox(page, 'iframe[src*="hcaptcha.com"]', 28, 28));
    attempts.push(async () => { await humanClick(page, '.h-captcha'); return true; });
  } else if (info.provider === 'aws-waf') {
    attempts.push(async () => humanClickElementBox(page, '#captcha-container iframe, iframe[src*="awswaf"]', 40, 40));
    attempts.push(async () => { await humanClick(page, '#captcha-container button, #captcha-container'); return true; });
  }
  for (const attempt of attempts) {
    try { if (await attempt()) return true; } catch { /* try the next selector */ }
  }
  return false;
}

async function requestSolverToken(
  solver: NormalizedChallengeConfig['solver'],
  info: ChallengeInfo
): Promise<string | null> {
  if (!solver.url) return null;
  const response = await guardedFetch(solver.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(solver.key ? { Authorization: `Bearer ${solver.key}` } : {})
    },
    body: JSON.stringify({ provider: info.provider, siteKey: info.siteKey ?? '', pageUrl: info.url, kind: info.kind }),
    signal: AbortSignal.timeout(solver.timeoutMs)
  });
  if (!response.ok) return null;
  const data = await response.json() as { token?: unknown };
  return typeof data.token === 'string' && data.token.trim() ? data.token : null;
}

async function injectToken(page: Page, provider: ChallengeProvider, token: string): Promise<number> {
  const script = `(() => {
    const selector = ${JSON.stringify(tokenSelectors[provider])};
    const token = ${JSON.stringify(token)};
    const elements = Array.from(document.querySelectorAll(selector));
    for (const input of elements) {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value');
      if (descriptor && descriptor.set) descriptor.set.call(input, token); else input.value = token;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const seen = new WeakSet();
    let called = 0;
    const visit = (object, depth) => {
      if (!object || typeof object !== 'object' || depth > 3 || seen.has(object)) return;
      seen.add(object);
      for (const key of Object.keys(object).slice(0, 200)) {
        let child;
        try { child = object[key]; } catch (e) { continue; }
        if (typeof child === 'function' && /callback/i.test(key) && called < 8) {
          called++;
          try { child(token); } catch (e) {}
        } else if (child && typeof child === 'object') {
          visit(child, depth + 1);
        }
      }
    };
    for (const rootName of ['___grecaptcha_cfg', '___hcaptcha_cfg', 'turnstile']) {
      try { visit(window[rootName], 0); } catch (e) {}
    }
    return elements.length;
  })()`;
  return page.evaluate<number>(script);
}

/** Detect and, when configured, wait for, click, or solve the current challenge. */
export async function handleChallenge(page: Page, config: NormalizedChallengeConfig): Promise<ChallengeResult> {
  const started = Date.now();
  const finish = (
    detected: boolean, solved: boolean, info: ChallengeInfo | null,
    method: ChallengeResult['method'], reason?: string
  ): ChallengeResult => ({
    detected, solved, ...(info ? { provider: info.provider, kind: info.kind } : {}),
    method, elapsedMs: Date.now() - started, ...(reason ? { reason } : {})
  });
  if (config.mode === 'off') return finish(false, false, null, 'none', 'disabled');
  const info = await detectChallenge(page);
  if (!info) return finish(false, false, null, 'none', 'no-challenge');
  if (await tokenValue(page, info.provider)) return finish(true, true, info, 'wait');
  if (config.mode === 'detect') return finish(true, false, info, 'none', 'detect-only');

  if (info.kind === 'invisible' || info.kind === 'interstitial') {
    if (await waitForPass(page, info.provider, config.timeoutMs, config.pollMs)) {
      return finish(true, true, info, 'wait');
    }
  }

  if (config.solver.type === 'http' && config.solver.url && info.siteKey) {
    try {
      const token = await requestSolverToken(config.solver, info);
      if (token) {
        await injectToken(page, info.provider, token);
        if (await waitForPass(page, info.provider, config.timeoutMs, config.pollMs)) {
          return finish(true, true, info, 'solver');
        }
      }
    } catch { /* fall through to click and manual handling */ }
  }

  if (info.kind === 'checkbox') {
    const clicked = await clickChallenge(page, info);
    if (clicked && await waitForPass(page, info.provider, config.timeoutMs, config.pollMs)) {
      return finish(true, true, info, 'click');
    }
  }

  if (config.manualFallback) return finish(true, false, info, 'manual', 'manual-required');
  return finish(true, false, info, 'none', 'unsolved');
}
