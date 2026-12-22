import type { BrowserContext, Page, Route, Request } from 'playwright';

export interface BrowserPolicy {
  allowedDomains?: string[];
  blockedDomains?: string[];
  blockCrossOriginPost?: boolean;
  allowFileUpload?: boolean;
  allowDownloads?: boolean;
  requireHumanFor?: Array<'password_input' | 'file_upload' | 'sensitive_submit'>;
}

export interface PolicyBlockedEvent {
  rule: string;
  target: string;
  method?: string;
}

export class PolicyBlockedError extends Error {
  readonly statusCode = 403;
  readonly rule: string;
  readonly target: string;
  constructor(rule: string, target: string) {
    super(`POLICY_BLOCKED: ${rule}`);
    this.name = 'PolicyBlockedError';
    this.rule = rule;
    this.target = target;
  }
}

function normalizePattern(value: string): string {
  const raw = value.trim().toLowerCase().replace(/\.$/, '');
  if (!raw) throw new Error('Policy domain cannot be empty');
  const wildcard = raw.startsWith('*.');
  const candidate = wildcard ? raw.slice(2) : raw;
  let host: string;
  try { host = new URL(`http://${candidate}`).hostname.replace(/\.$/, ''); }
  catch { throw new Error(`Invalid policy domain: ${value}`); }
  if (!host || /[/:?#@\s]/.test(host)) throw new Error(`Invalid policy domain: ${value}`);
  return wildcard ? `*.${host}` : host;
}

export function normalizeBrowserPolicy(input: unknown): BrowserPolicy | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('policy must be an object');
  const value = input as Record<string, unknown>;
  const unknown = Object.keys(value).filter(key => ![
    'allowedDomains', 'blockedDomains', 'blockCrossOriginPost', 'allowFileUpload', 'allowDownloads', 'requireHumanFor'
  ].includes(key));
  if (unknown.length) throw new Error(`Unknown policy fields: ${unknown.join(', ')}`);
  const domainList = (name: string): string[] | undefined => {
    const list = value[name];
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) throw new Error(`policy.${name} must be a string array`);
    return [...new Set((list as string[]).map(normalizePattern))];
  };
  for (const key of ['blockCrossOriginPost', 'allowFileUpload', 'allowDownloads']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error(`policy.${key} must be a boolean`);
  }
  let requireHumanFor: BrowserPolicy['requireHumanFor'];
  if (value.requireHumanFor !== undefined) {
    const allowed = new Set(['password_input', 'file_upload', 'sensitive_submit']);
    if (!Array.isArray(value.requireHumanFor) ||
        value.requireHumanFor.some(item => typeof item !== 'string' || !allowed.has(item))) {
      throw new Error('policy.requireHumanFor must contain password_input, file_upload or sensitive_submit');
    }
    requireHumanFor = [...new Set(value.requireHumanFor as Array<'password_input' | 'file_upload' | 'sensitive_submit'>)];
  }
  return {
    ...(domainList('allowedDomains') ? { allowedDomains: domainList('allowedDomains') } : {}),
    ...(domainList('blockedDomains') ? { blockedDomains: domainList('blockedDomains') } : {}),
    ...(value.blockCrossOriginPost !== undefined ? { blockCrossOriginPost: value.blockCrossOriginPost as boolean } : {}),
    ...(value.allowFileUpload !== undefined ? { allowFileUpload: value.allowFileUpload as boolean } : {}),
    ...(value.allowDownloads !== undefined ? { allowDownloads: value.allowDownloads as boolean } : {}),
    ...(requireHumanFor ? { requireHumanFor } : {})
  };
}

export function domainMatches(host: string, pattern: string): boolean {
  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return normalizedHost === suffix || normalizedHost.endsWith('.' + suffix);
  }
  return normalizedHost === pattern;
}

export function navigationPolicy(url: URL, policy: BrowserPolicy): { allowed: boolean; rule?: string } {
  if (!['http:', 'https:'].includes(url.protocol)) return { allowed: false, rule: 'protocol_not_allowed' };
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if ((policy.blockedDomains ?? []).some(pattern => domainMatches(host, pattern))) {
    return { allowed: false, rule: 'domain_blocked' };
  }
  if (policy.allowedDomains && !policy.allowedDomains.some(pattern => domainMatches(host, pattern))) {
    return { allowed: false, rule: 'domain_not_allowed' };
  }
  return { allowed: true };
}

function safeUrl(value: string): URL | undefined {
  try { return new URL(value); } catch { return undefined; }
}

function blocked(route: Route, policy: BrowserPolicy, event: PolicyBlockedEvent, emit: (event: PolicyBlockedEvent) => void): Promise<void> {
  void policy;
  emit(event);
  return route.abort('blockedbyclient');
}

/**
 * Attach the policy at the browser-context boundary. Navigation and subresource
 * requests are checked together, so a 302 or fetch cannot escape a domain rule
 * that the /navigate route alone would miss.
 */
export function attachBrowserPolicy(
  context: BrowserContext,
  policy: BrowserPolicy,
  onBlocked: (event: PolicyBlockedEvent) => void = () => undefined
): void {
  const guardPage = (page: Page) => {
    if (policy.allowFileUpload !== true) {
      page.on('filechooser', chooser => {
        onBlocked({ rule: 'file_upload_not_allowed', target: page.url(), method: 'filechooser' });
        void chooser.setFiles([]).catch(() => undefined);
      });
    }
  };
  context.on('page', guardPage);
  for (const page of context.pages()) guardPage(page);
  void context.route('**/*', async route => {
    const request = route.request();
    const url = safeUrl(request.url());
    if (!url || !['http:', 'https:'].includes(url.protocol)) {
      if (request.isNavigationRequest()) {
        await blocked(route, policy, { rule: 'protocol_not_allowed', target: request.url(), method: request.method() }, onBlocked);
      } else {
        await route.continue();
      }
      return;
    }
    if (request.isNavigationRequest()) {
      const decision = navigationPolicy(url, policy);
      if (!decision.allowed) {
        await blocked(route, policy, { rule: decision.rule ?? 'navigation_blocked', target: url.href, method: request.method() }, onBlocked);
        return;
      }
    } else if (policy.blockCrossOriginPost && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) {
      const frame = request.frame();
      const source = safeUrl(frame.url());
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      const sourceHost = source && ['http:', 'https:'].includes(source.protocol) ? source.hostname.toLowerCase().replace(/\.$/, '') : '';
      const sameOrigin = Boolean(sourceHost && sourceHost === host);
      const allowed = (policy.allowedDomains ?? []).some(pattern => domainMatches(host, pattern));
      if (!sameOrigin && !allowed) {
        await blocked(route, policy, { rule: 'cross_origin_post_blocked', target: url.href, method: request.method() }, onBlocked);
        return;
      }
    }
    if (!request.isNavigationRequest()) {
      const decision = navigationPolicy(url, policy);
      if (!decision.allowed) {
        await blocked(route, policy, { rule: decision.rule ?? 'domain_blocked', target: url.href, method: request.method() }, onBlocked);
        return;
      }
    }
    await route.continue();
  }).catch(() => undefined);
}

export function checkNavigationPolicy(target: string, policy: BrowserPolicy): void {
  const url = safeUrl(target);
  if (!url) throw new PolicyBlockedError('invalid_navigation_target', target);
  const decision = navigationPolicy(url, policy);
  if (!decision.allowed) throw new PolicyBlockedError(decision.rule ?? 'navigation_blocked', url.href);
}

/** Chromium may continue redirect hops internally without invoking context.route.
 * Check document requests before transmission. Keep the page guard alive
 * across timeouts. Only attribute blocks on the current goto's redirect chain. */
export async function guardDocument(
  page: Page, policy: BrowserPolicy, report?: (event: PolicyBlockedEvent) => void
) {
  const session = await page.context().newCDPSession(page);
  const close = () => session.detach().catch(() => undefined);
  let active: { target: string; last?: string; denied?: PolicyBlockedError } | undefined;
  const withoutHash = (url: string) => url.split('#', 1)[0];
  try {
    const { frameTree } = await session.send('Page.getFrameTree');
    session.on('Fetch.requestPaused', event => {
      const { requestId, request, frameId } = event;
      const chain = active && frameId === frameTree.frame.id &&
        (active.last ? event.redirectedRequestId === active.last :
          !event.redirectedRequestId && withoutHash(request.url) === active.target) ? active : undefined;
      if (chain) chain.last = requestId;
      const url = safeUrl(request.url);
      const decision = url && navigationPolicy(url, policy);
      if (decision?.allowed) {
        void session.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
        return;
      }
      const rule = decision?.rule ?? 'invalid_navigation_target';
      if (chain) chain.denied = new PolicyBlockedError(rule, request.url);
      void session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
      report?.({ rule, target: request.url, method: request.method });
    });
    await session.send('Fetch.enable', { patterns: [{resourceType: 'Document', requestStage: 'Request'}] });
    return {
      begin(target: string) { active = {target: withoutHash(target)}; },
      end() { active = undefined; },
      failure: () => active?.denied
    };
  } catch (error) {
    await close();
    throw error;
  }
}
