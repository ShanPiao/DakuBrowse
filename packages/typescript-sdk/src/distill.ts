import type { Page } from 'playwright';
import { redactSecrets, sanitizeText } from './security/content-guard.js';

export interface DistilledNode {
  refId: string;
  role: string;
  name?: string;
  value?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DistilledState {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  nodes: DistilledNode[];
  bodyText: string;
  links: Array<{ text: string; href: string }>;
  bodyTextTruncated: boolean;
  linksTruncated: boolean;
  screenshot?: string;
  screenshotMime?: 'image/png';
}

export interface DistillOptions {
  maxNodes?: number;
  includeScreenshot?: boolean;
}

const interactiveRoles = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'switch',
  'tab', 'searchbox', 'treeitem'
]);

function quadBounds(quad: number[]): { x: number; y: number; width: number; height: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
}

/** Build a compact AX-tree node table and, optionally, a Set-of-Mark screenshot. */
export async function distillPage(page: Page, options: DistillOptions = {}): Promise<DistilledState> {
  const maxNodes = Math.max(1, Math.min(options.maxNodes ?? 250, 1000));
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight }));
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Accessibility.enable').catch(() => undefined);
    await session.send('DOM.enable').catch(() => undefined);
    const tree = await session.send('Accessibility.getFullAXTree') as { nodes?: Array<Record<string, any>> };
    const nodes: DistilledNode[] = [];
    let index = 0;
    for (const item of tree.nodes ?? []) {
      if (nodes.length >= maxNodes) break;
      if (item.ignored) continue;
      const role = String(item.role?.value ?? '');
      if (!interactiveRoles.has(role)) continue;
      const name = typeof item.name?.value === 'string' ? item.name.value : undefined;
      const value = typeof item.value?.value === 'string' ? item.value.value : undefined;
      if (!name && !value) continue;
      const backendNodeId = typeof item.backendDOMNodeId === 'number' ? item.backendDOMNodeId : undefined;
      if (!backendNodeId) continue;
      try {
        const model = await session.send('DOM.getBoxModel', { backendNodeId }) as { model?: { border?: number[]; content?: number[] } };
        const quad = model.model?.border ?? model.model?.content;
        if (!quad || quad.length < 8) continue;
        const bounds = quadBounds(quad);
        const x = bounds.x - scroll.x, y = bounds.y - scroll.y;
        if (bounds.width <= 0 || bounds.height <= 0) continue;
        if (x + bounds.width < 0 || y + bounds.height < 0 || x > scroll.width || y > scroll.height) continue;
        nodes.push({
          refId: 'e' + index++,
          role,
          ...(name ? { name } : {}),
          ...(value ? { value } : {}),
          x: Math.round(x * 100) / 100,
          y: Math.round(y * 100) / 100,
          width: Math.round(bounds.width * 100) / 100,
          height: Math.round(bounds.height * 100) / 100
        });
      } catch { /* element has no layout box */ }
    }
    const content = await page.evaluate(() => {
      const clean = (value: string) => value
        .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
        .replace(/[\u{E0000}-\u{E007F}]/gu, '')
        .replace(/<!--[\s\S]*?-->/g, '');
      const isHidden = (element: Element): boolean => {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
            style.contentVisibility === 'hidden' || element.getAttribute('aria-hidden') === 'true') return true;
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
          if (current === document.body) break;
        }
        return false;
      };
      const chunks: string[] = [];
      const walk = (node: Node): void => {
        if (node.nodeType === Node.TEXT_NODE) {
          const value = clean(node.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (value) chunks.push(value);
          return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const element = node as HTMLElement;
        if (hiddenTree(element)) return;
        const tag = element.tagName.toLowerCase();
        if (['script', 'style', 'noscript', 'template'].includes(tag)) return;
        const block = ['p', 'div', 'section', 'article', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre'].includes(tag);
        if (block) chunks.push('\n');
        for (const child of Array.from(element.childNodes)) walk(child);
        if (block) chunks.push('\n');
      };
      walk(document.body ?? document.documentElement);
      const body = chunks.join('').replace(/\n{3,}/g, '\n\n').trim();
      const links: Array<{ text: string; href: string }> = [];
      let linksTruncated = false;
      let budget = 64000;
      for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
        if (hiddenTree(anchor)) continue;
        let url: URL;
        try { url = new URL(anchor.href); } catch { continue; }
        if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) || url.username || url.password) continue;
        const text = (clean(anchor.innerText.trim() || anchor.getAttribute('aria-label') ||
          anchor.querySelector('img')?.alt || anchor.title || '')).trim();
        budget -= text.length + url.href.length;
        if (links.length >= 300 || budget < 0) { linksTruncated = true; break; }
        links.push({ text, href: url.href });
      }
      return { bodyText: body.slice(0, 32000), bodyTextTruncated: body.length > 32000, links, linksTruncated };
    });
    const state: DistilledState = {
      ...content,
      url: page.url(),
      title: await page.title(),
      viewport: { width: scroll.width, height: scroll.height },
      nodes
    };
    state.title = redactSecrets(sanitizeText(state.title)).text;
    state.bodyText = redactSecrets(sanitizeText(state.bodyText)).text;
    state.links = state.links.map(link => ({ ...link, text: redactSecrets(sanitizeText(link.text)).text }));
    state.nodes = state.nodes.map(node => ({
      ...node,
      ...(node.name ? { name: redactSecrets(sanitizeText(node.name)).text } : {}),
      ...(node.value ? { value: redactSecrets(sanitizeText(node.value)).text } : {})
    }));
    if (options.includeScreenshot !== false) {
      const raw = await page.screenshot({ type: 'png' });
      const overlay = await page.context().newPage();
      try {
        await overlay.setViewportSize({ width: scroll.width, height: scroll.height });
        const dataUrl = 'data:image/png;base64,' + raw.toString('base64');
        const marks = nodes.map(node => {
          const label = escapeHtml(node.refId);
          return `<div class="mark" style="left:${node.x}px;top:${node.y}px;width:${node.width}px;height:${node.height}px"><span>${label}</span></div>`;
        }).join('');
        await overlay.setContent(`<!doctype html><style>html,body{margin:0;padding:0;overflow:hidden;background:#000}img{position:absolute;left:0;top:0;width:100%;height:100%}.mark{position:absolute;box-sizing:border-box;border:2px solid #ff1744;background:rgba(255,23,68,.08);font:bold 12px/16px monospace;color:#fff}.mark span{position:absolute;left:-2px;top:-18px;background:#ff1744;padding:1px 4px;border-radius:3px}</style><img src="${dataUrl}">${marks}`);
        state.screenshot = (await overlay.screenshot({ type: 'png' })).toString('base64');
        state.screenshotMime = 'image/png';
      } finally { await overlay.close(); }
    }
    return state;
  } finally { await session.detach().catch(() => undefined); }
}
