import { execFile } from 'node:child_process';
import { assertSafeHttpUrl } from './network-guard.js';

export interface GeoIpOptions {
  /** Overrides MYBROWSER_GEOIP_URL; useful for a self-hosted lookup service. */
  endpoint?: string;
  /** HTTP(S) egress proxy used for the probe. */
  proxy?: string;
  /** Linux network namespace in which curl performs the probe. */
  netns?: string;
  timeoutMs?: number;
}

export interface GeoIpResult {
  ip?: string;
  country: string;
  city?: string;
  timezone: string;
  locale: string;
  source: string;
}

const localeByCountry: Record<string, string> = {
  US: 'en-US', CA: 'en-CA', GB: 'en-GB', AU: 'en-AU', NZ: 'en-NZ',
  IE: 'en-IE', SG: 'en-SG', IN: 'en-IN', DE: 'de-DE', AT: 'de-AT', CH: 'de-CH',
  FR: 'fr-FR', BE: 'fr-BE', ES: 'es-ES', IT: 'it-IT', PT: 'pt-PT', NL: 'nl-NL',
  SE: 'sv-SE', NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI', PL: 'pl-PL', CZ: 'cs-CZ',
  JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK',
  BR: 'pt-BR', MX: 'es-MX', AR: 'es-AR', CL: 'es-CL', RU: 'ru-RU', TR: 'tr-TR',
  IL: 'he-IL', SA: 'ar-SA', AE: 'ar-AE', ID: 'id-ID', MY: 'ms-MY', TH: 'th-TH',
  VN: 'vi-VN', PH: 'en-PH', ZA: 'en-ZA', EG: 'ar-EG', NG: 'en-NG', KE: 'en-KE'
};

export function localeForCountry(country: string): string {
  return localeByCountry[country.toUpperCase()] ?? 'en-US';
}

function parseGeo(raw: Record<string, unknown>, source: string): GeoIpResult {
  const country = String(raw.country_code ?? raw.countryCode ?? raw.country ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('GeoIP response did not include a two-letter country code');
  const timezone = String(raw.timezone ?? raw.timezone_id ?? raw.timeZone ?? '').trim();
  if (!timezone) throw new Error('GeoIP response did not include a timezone');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); }
  catch { throw new Error('GeoIP response returned an invalid timezone'); }
  const city = raw.city === undefined ? undefined : String(raw.city);
  const ip = raw.ip ?? raw.query;
  return {
    ...(typeof ip === 'string' ? { ip } : {}),
    country, ...(city ? { city } : {}), timezone, locale: localeForCountry(country), source
  };
}

function curlJson(url: string, options: { proxy?: string; netns?: string; timeoutMs: number }): Promise<Record<string, unknown>> {
  const curlArgs = ['-fsSL', '--max-time', String(Math.max(1, Math.ceil(options.timeoutMs / 1000))),
    '-H', 'Accept: application/json', ...(options.proxy ? ['-x', options.proxy] : []), url];
  const file = options.netns ? 'ip' : 'curl';
  const args = options.netns ? ['netns', 'exec', options.netns, 'curl', ...curlArgs] : curlArgs;
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: options.timeoutMs + 2000, maxBuffer: 512 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`GeoIP probe failed: ${(stderr || error.message).trim().slice(0, 500)}`)); return; }
      try {
        const value = JSON.parse(stdout) as unknown;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GeoIP response must be an object');
        resolve(value as Record<string, unknown>);
      } catch (parseError) { reject(parseError instanceof Error ? parseError : new Error(String(parseError))); }
    });
  });
}

/**
 * Resolve the exit country/timezone/locale. Proxied and netns probes use curl
 * with an argument array (no shell); direct probes use the guarded fetch path.
 */
export async function lookupGeoIp(options: GeoIpOptions = {}): Promise<GeoIpResult> {
  const source = options.endpoint ?? process.env.MYBROWSER_GEOIP_URL ?? 'https://ipapi.co/json/';
  const url = await assertSafeHttpUrl(source);
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 8000, 30_000));
  let raw: Record<string, unknown>;
  if (options.proxy || options.netns) {
    raw = await curlJson(url.href, { ...(options.proxy ? { proxy: options.proxy } : {}),
      ...(options.netns ? { netns: options.netns } : {}), timeoutMs });
  } else {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`GeoIP probe failed: HTTP ${response.status}`);
    const parsed = await response.json() as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('GeoIP response must be an object');
    raw = parsed as Record<string, unknown>;
  }
  return parseGeo(raw, source);
}
