const SEARCH_URL = 'https://www.google.com/search?q=';

export function resolveInput(raw: string): string {
  const input = raw.trim();
  if (!input) return '';
  if (/^https?:\/\//i.test(input)) return validatedHttpUrl(input);
  if (/^(localhost|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(?:\/|$)/i.test(input)) {
    return validatedHttpUrl(`http://${input}`);
  }
  if (/^[^\s/]+\.[^\s/]+(?::\d+)?(?:\/.*)?$/u.test(input)) {
    return validatedHttpUrl(`https://${input}`);
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(input)) throw new Error('Only HTTP and HTTPS pages are supported');
  return `${SEARCH_URL}${encodeURIComponent(input)}`;
}

export function validatedHttpUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid web address'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS pages are supported');
  if (!url.hostname || url.username || url.password) throw new Error('Invalid web address');
  return url.href;
}
