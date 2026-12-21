import { createHash } from 'node:crypto';
import type { Page } from 'playwright';
import { redactSecrets, sanitizeText } from './security/content-guard.js';

export interface PageReadOptions {
  maxChars?: number;
  includeLinks?: boolean;
}

export interface PageReadResult {
  url: string;
  title: string;
  author?: string;
  description?: string;
  lang?: string;
  canonical?: string;
  publishedAt?: string;
  markdown: string;
  textLength: number;
  truncated: boolean;
  links: Array<{ text: string; href: string }>;
  linksTruncated: boolean;
  redactedCount?: number;
}

export interface PageTable {
  index: number;
  caption?: string;
  headers: string[];
  rows: string[][];
  rowCount: number;
  truncated: boolean;
}

export interface PageExtractTableOptions {
  selector?: string;
  maxTables?: number;
  maxRows?: number;
  maxColumns?: number;
}

export interface PageExtractTableResult {
  url: string;
  title: string;
  tables: PageTable[];
}

export interface PageSelection {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}

export interface PageCaptureOptions extends PageReadOptions {
  includeScreenshot?: boolean;
  externalTaskId?: string;
  externalNodeId?: string;
}

export interface PageCaptureResult {
  snapshotId: string;
  url: string;
  title: string;
  capturedAt: string;
  contentHash: string;
  markdown: string;
  textLength: number;
  truncated: boolean;
  selection: PageSelection | null;
  screenshot?: string;
  screenshotMime?: 'image/png';
  externalTaskId?: string;
  externalNodeId?: string;
  redactedCount?: number;
}

/** Read the main document as clean Markdown while dropping navigation and ad noise. */
export async function pageRead(page: Page, options: PageReadOptions = {}): Promise<PageReadResult> {
  const maxChars = Math.max(1000, Math.min(options.maxChars ?? 64_000, 256_000));
  const result = await page.evaluate(({ maxChars, includeLinks }) => {
    const clean = (value: string) => value
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
      .replace(/[\u{E0000}-\u{E007F}]/gu, '')
      .replace(/<!--[\s\S]*?-->/g, '');
    const normalize = (value: string) => clean(value).replace(/\s+/g, ' ').trim();
    const root = document.querySelector('article, main, [role="main"]') ?? document.body;
    if (!root) return { url: location.href, title: document.title, markdown: '', textLength: 0, truncated: false, links: [], linksTruncated: false };
    const noise = new Set(['script', 'style', 'noscript', 'template', 'nav', 'header', 'footer', 'aside', 'form', 'iframe', 'svg', 'canvas', 'button']);
    const isNoise = (element: Element) => {
      const tag = element.tagName.toLowerCase();
      if (noise.has(tag)) return true;
      const role = element.getAttribute('role');
      if (role && ['navigation', 'banner', 'contentinfo', 'complementary'].includes(role)) return true;
      const className = String(element.className || '').toLowerCase();
      const id = (element.id || '').toLowerCase();
      return /(^|[-_ ])(ad|ads|advert|advertisement)($|[-_ ])/.test(className) || /(^|[-_ ])(ad|ads|advert)($|[-_ ])/.test(id);
    };
    const isHidden = (element: Element): boolean => {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.contentVisibility === 'hidden') return true;
      if (element.getAttribute('aria-hidden') === 'true') return true;
      if (parseFloat(style.opacity) < 0.05 || parseFloat(style.fontSize) < 1) return true;
      if (/inset\(\s*50%/.test(style.clipPath || '')) return true;
      const rect = element.getBoundingClientRect();
      if ((rect.width === 0 || rect.height === 0) && style.overflow === 'hidden') return true;
      if (rect.right < -1000 || rect.bottom < -1000) return true;
      const alpha = /rgba\([^)]*,\s*([0-9.]+)\)$/.exec(style.color);
      if (alpha && Number(alpha[1]) === 0) return true;
      return style.color === style.backgroundColor && style.backgroundColor !== 'rgba(0, 0, 0, 0)';
    };
    const hiddenTree = (element: Element): boolean => {
      for (let current: Element | null = element; current; current = current.parentElement) {
        if (isHidden(current)) return true;
        if (current === root) break;
      }
      return false;
    };
    const inline = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) return normalize(node.textContent ?? '');
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const element = node as HTMLElement;
      const tag = element.tagName.toLowerCase();
      if (tag === 'br') return '\n';
      const children = () => Array.from(element.childNodes).map(inline).join('');
      if (tag === 'a') {
        const anchorText = normalize(element.innerText || element.getAttribute('aria-label') || '').trim();
        const href = element.getAttribute('href') ?? '';
        try {
          const url = new URL(href, location.href);
          if (['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) && !url.username && !url.password) {
            return anchorText ? `[${anchorText}](${url.href})` : url.href;
          }
        } catch { /* fall through to text */ }
        return anchorText;
      }
      if (tag === 'strong' || tag === 'b') return `**${children().trim()}**`;
      if (tag === 'em' || tag === 'i') return `*${children().trim()}*`;
      if (tag === 'code') return `\`${clean(element.textContent ?? '')}\``;
      if (tag === 'img') return element.getAttribute('alt') ?? '';
      return children();
    };
    const blocks: string[] = [];
    const visit = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = normalize(node.textContent ?? '');
        if (value) blocks.push(value);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const element = node as HTMLElement;
      if (hiddenTree(element) || isNoise(element)) return;
      const tag = element.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const value = normalize(inline(element));
        if (value) blocks.push(`${'#'.repeat(Number(tag[1]))} ${value}`);
        return;
      }
      if (tag === 'p') {
        const value = normalize(inline(element));
        if (value) blocks.push(value);
        return;
      }
      if (tag === 'li') {
        const value = normalize(inline(element));
        if (value) blocks.push(`- ${value}`);
        return;
      }
      if (tag === 'blockquote') {
        const value = normalize(inline(element));
        if (value) blocks.push(value.split('\n').map(line => `> ${line}`).join('\n'));
        return;
      }
      if (tag === 'pre') {
        const value = clean(element.textContent ?? '').replace(/\n+$/, '');
        if (value) blocks.push(`\`\`\`\n${value}\n\`\`\``);
        return;
      }
      if (tag === 'table') {
        const rows = Array.from(element.querySelectorAll('tr')).filter(row => !hiddenTree(row)).slice(0, 80).map(row =>
          Array.from(row.querySelectorAll('th,td')).filter(cell => !hiddenTree(cell))
            .map(cell => normalize((cell as HTMLElement).innerText)).join(' | '));
        if (rows.length) blocks.push(rows.join('\n'));
        return;
      }
      if (tag === 'ul' || tag === 'ol') {
        for (const child of Array.from(element.children)) visit(child);
        return;
      }
      for (const child of Array.from(element.childNodes)) visit(child);
    };
    visit(root);
    const fullMarkdown = blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();

    const meta = (name: string) => normalize(
      document.querySelector<HTMLMetaElement>(`meta[name="${name}"], meta[property="${name}"]`)?.content ?? '');
    let author = meta('author') || meta('article:author') || undefined;
    let description = meta('description') || meta('og:description') || undefined;
    let publishedAt = meta('article:published_time') || meta('datePublished') || undefined;
    for (const script of Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="application/ld+json"]'))) {
      try {
        const parsed = JSON.parse(script.textContent || 'null') as Record<string, unknown> | Array<Record<string, unknown>>;
        const values = Array.isArray(parsed) ? parsed : [parsed];
        for (const value of values) {
          if (!value || typeof value !== 'object') continue;
          const rawAuthor = value.author;
          if (!author && typeof rawAuthor === 'string') author = rawAuthor;
          if (!author && rawAuthor && typeof rawAuthor === 'object' && typeof (rawAuthor as { name?: unknown }).name === 'string') {
            author = (rawAuthor as { name: string }).name;
          }
          if (!description && typeof value.description === 'string') description = value.description;
          if (!publishedAt && typeof value.datePublished === 'string') publishedAt = value.datePublished;
        }
      } catch { /* ignore malformed metadata */ }
    }

    const links: Array<{ text: string; href: string }> = [];
    let linksTruncated = false;
    if (includeLinks !== false) {
      for (const anchor of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
        if (hiddenTree(anchor)) continue;
        try {
          const url = new URL(anchor.getAttribute('href') ?? '', location.href);
          if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) || url.username || url.password) continue;
          const anchorText = normalize(anchor.innerText || anchor.getAttribute('aria-label') || '');
          if (!anchorText) continue;
          if (links.length >= 300) { linksTruncated = true; break; }
          links.push({ text: anchorText, href: url.href });
        } catch { /* skip malformed link */ }
      }
    }
    const truncated = fullMarkdown.length > maxChars;
    return {
      url: location.href,
      title: clean(document.title) || normalize((document.querySelector('h1') as HTMLElement | null)?.innerText ?? ''),
      ...(author ? { author: clean(author) } : {}), ...(description ? { description: clean(description) } : {}),
      ...(document.documentElement.lang ? { lang: document.documentElement.lang } : {}),
      ...(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href
        ? { canonical: document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!.href } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      markdown: fullMarkdown.slice(0, maxChars),
      textLength: fullMarkdown.length,
      truncated,
      links,
      linksTruncated
    };
  }, { maxChars, includeLinks: options.includeLinks !== false });
  const markdownRedaction = redactSecrets(sanitizeText(result.markdown));
  const titleRedaction = redactSecrets(sanitizeText(result.title));
  const links = result.links.map(link => {
    const redaction = redactSecrets(sanitizeText(link.text));
    return { link: { ...link, text: redaction.text }, redactedCount: redaction.redactedCount };
  });
  return {
    ...result,
    title: titleRedaction.text,
    markdown: markdownRedaction.text,
    textLength: markdownRedaction.text.length,
    links: links.map(item => item.link),
    redactedCount: markdownRedaction.redactedCount + titleRedaction.redactedCount +
      links.reduce((sum, item) => sum + item.redactedCount, 0)
  };
}

/** Extract visible HTML tables and ARIA grid/table structures into JSON rows. */
export async function pageExtractTable(page: Page, options: PageExtractTableOptions = {}): Promise<PageExtractTableResult> {
  const maxTables = Math.max(1, Math.min(options.maxTables ?? 10, 50));
  const maxRows = Math.max(1, Math.min(options.maxRows ?? 500, 5000));
  const maxColumns = Math.max(1, Math.min(options.maxColumns ?? 50, 200));
  const result = await page.evaluate(({ selector, maxTables, maxRows, maxColumns }) => {
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
    const nodes = (selector ? Array.from(document.querySelectorAll(selector)) : Array.from(document.querySelectorAll('table, [role="grid"], [role="table"]')));
    const tables = [];
    for (const [index, root] of nodes.slice(0, maxTables).entries()) {
      const rowNodes = Array.from(root.querySelectorAll('tr, [role="row"]'));
      const rows: string[][] = [];
      let headers: string[] = [];
      let headerTaken = false;
      let truncated = false;
      for (const row of rowNodes) {
        const cells = Array.from(row.querySelectorAll('th, td, [role="columnheader"], [role="rowheader"], [role="gridcell"], [role="cell"]'));
        const values = cells.slice(0, maxColumns).map(cell => normalize((cell as HTMLElement).innerText));
        if (!values.length) continue;
        if (!headerTaken && cells.some(cell => cell.tagName === 'TH' || cell.getAttribute('role') === 'columnheader')) {
          headers = values; headerTaken = true; continue;
        }
        if (rows.length >= maxRows) { truncated = true; break; }
        rows.push(values);
      }
      if (!headers && rows.length && rows[0].length) {
        headers = rows[0];
        rows.shift();
      }
      const caption = normalize((root.querySelector('caption') as HTMLElement | null)?.innerText ?? '');
      tables.push({
        index, ...(caption ? { caption } : {}), headers, rows, rowCount: rows.length, truncated
      });
    }
    return { url: location.href, title: document.title, tables };
  }, { selector: options.selector ?? null, maxTables, maxRows, maxColumns });
  const cleanValue = (value: string) => redactSecrets(sanitizeText(value)).text;
  return {
    ...result,
    title: cleanValue(result.title),
    tables: result.tables.map(table => ({
      ...table,
      ...(table.caption ? { caption: cleanValue(table.caption) } : {}),
      headers: table.headers.map(cleanValue),
      rows: table.rows.map(row => row.map(cleanValue))
    }))
  };
}

/** Build a fixed evidence snapshot with content hash, optional selection and keyframe. */
export async function pageCapture(page: Page, options: PageCaptureOptions = {}): Promise<PageCaptureResult> {
  const read = await pageRead(page, options);
  const capturedAt = new Date().toISOString();
  const selection = await page.evaluate((): PageSelection | null => {
    const selected = window.getSelection();
    if (!selected || selected.rangeCount === 0) return null;
    const text = selected.toString().trim();
    if (!text) return null;
    const rect = selected.getRangeAt(0).getBoundingClientRect();
    return {
      text: text.slice(0, 2000),
      x: Math.round(rect.x * 100) / 100, y: Math.round(rect.y * 100) / 100,
      width: Math.round(rect.width * 100) / 100, height: Math.round(rect.height * 100) / 100,
      scrollX: window.scrollX, scrollY: window.scrollY
    };
  });
  const contentHash = createHash('sha256').update(read.markdown).digest('hex');
  const snapshotId = 'snap_' + createHash('sha256').update(`${read.url}\n${capturedAt}\n${contentHash}`).digest('hex').slice(0, 24);
  const screenshot = options.includeScreenshot === false ? undefined : (await page.screenshot({ type: 'png' })).toString('base64');
  const safeSelection = selection
    ? { ...selection, text: redactSecrets(sanitizeText(selection.text)).text }
    : null;
  return {
    snapshotId, ...read, capturedAt, contentHash, selection: safeSelection,
    ...(screenshot ? { screenshot, screenshotMime: 'image/png' as const } : {}),
    ...(options.externalTaskId ? { externalTaskId: options.externalTaskId } : {}),
    ...(options.externalNodeId ? { externalNodeId: options.externalNodeId } : {})
  };
}
