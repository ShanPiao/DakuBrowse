import type { Page } from 'playwright';

export interface HumanizeConfigInput {
  enabled?: boolean;
  mouse?: { minSteps?: number; maxSteps?: number };
  keyboard?: { minDelayMs?: number; maxDelayMs?: number; typoRate?: number };
  scroll?: { style?: 'inertia' | 'smooth' };
}

export interface NormalizedHumanizeConfig {
  enabled: boolean;
  mouse: { minSteps: number; maxSteps: number };
  keyboard: { minDelayMs: number; maxDelayMs: number; typoRate: number };
  scroll: { style: 'inertia' | 'smooth' };
}

export class HumanizeConfigError extends Error {
  readonly name = 'HumanizeConfigError';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(input: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(input).filter(key => !allowed.includes(key));
  if (unknown.length) throw new HumanizeConfigError(`Unknown ${label} fields: ${unknown.join(', ')}`);
}

function intInRange(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new HumanizeConfigError(`${label} must be an integer ${min}..${max}`);
  }
  return value as number;
}

export function normalizeHumanizeConfig(input: unknown): NormalizedHumanizeConfig {
  const defaults: NormalizedHumanizeConfig = {
    enabled: false,
    mouse: { minSteps: 12, maxSteps: 40 },
    keyboard: { minDelayMs: 35, maxDelayMs: 160, typoRate: 0.02 },
    scroll: { style: 'inertia' }
  };
  if (input === undefined) return defaults;
  if (!isRecord(input)) throw new HumanizeConfigError('stealth.humanize must be an object');
  rejectUnknown(input, ['enabled', 'mouse', 'keyboard', 'scroll'], 'stealth.humanize');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new HumanizeConfigError('stealth.humanize.enabled must be a boolean');
  }
  const mouse = { ...defaults.mouse };
  if (input.mouse !== undefined) {
    if (!isRecord(input.mouse)) throw new HumanizeConfigError('stealth.humanize.mouse must be an object');
    rejectUnknown(input.mouse, ['minSteps', 'maxSteps'], 'stealth.humanize.mouse');
    if (input.mouse.minSteps !== undefined) mouse.minSteps = intInRange(input.mouse.minSteps, 'stealth.humanize.mouse.minSteps', 2, 200);
    if (input.mouse.maxSteps !== undefined) mouse.maxSteps = intInRange(input.mouse.maxSteps, 'stealth.humanize.mouse.maxSteps', 2, 500);
    if (mouse.maxSteps < mouse.minSteps) throw new HumanizeConfigError('stealth.humanize.mouse.maxSteps must be >= minSteps');
  }
  const keyboard = { ...defaults.keyboard };
  if (input.keyboard !== undefined) {
    if (!isRecord(input.keyboard)) throw new HumanizeConfigError('stealth.humanize.keyboard must be an object');
    rejectUnknown(input.keyboard, ['minDelayMs', 'maxDelayMs', 'typoRate'], 'stealth.humanize.keyboard');
    if (input.keyboard.minDelayMs !== undefined) keyboard.minDelayMs = intInRange(input.keyboard.minDelayMs, 'stealth.humanize.keyboard.minDelayMs', 0, 2000);
    if (input.keyboard.maxDelayMs !== undefined) keyboard.maxDelayMs = intInRange(input.keyboard.maxDelayMs, 'stealth.humanize.keyboard.maxDelayMs', 0, 5000);
    if (keyboard.maxDelayMs < keyboard.minDelayMs) throw new HumanizeConfigError('stealth.humanize.keyboard.maxDelayMs must be >= minDelayMs');
    if (input.keyboard.typoRate !== undefined) {
      if (typeof input.keyboard.typoRate !== 'number' || !Number.isFinite(input.keyboard.typoRate) || input.keyboard.typoRate < 0 || input.keyboard.typoRate > 0.2) {
        throw new HumanizeConfigError('stealth.humanize.keyboard.typoRate must be 0..0.2');
      }
      keyboard.typoRate = input.keyboard.typoRate;
    }
  }
  const scroll = { ...defaults.scroll };
  if (input.scroll !== undefined) {
    if (!isRecord(input.scroll)) throw new HumanizeConfigError('stealth.humanize.scroll must be an object');
    rejectUnknown(input.scroll, ['style'], 'stealth.humanize.scroll');
    if (input.scroll.style !== undefined) {
      if (!['inertia', 'smooth'].includes(input.scroll.style as string)) throw new HumanizeConfigError('stealth.humanize.scroll.style must be inertia or smooth');
      scroll.style = input.scroll.style as 'inertia' | 'smooth';
    }
  }
  return { enabled: input.enabled ?? true, mouse, keyboard, scroll };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const positions = new WeakMap<Page, { x: number; y: number }>();

/** Move the mouse along a curved path with human-like timing. */
export async function humanMouseMove(page: Page, x: number, y: number): Promise<void> {
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
  const from = positions.get(page) ?? {
    x: rand(0.15, 0.85) * viewport.width,
    y: rand(0.15, 0.85) * viewport.height
  };
  const distance = Math.hypot(x - from.x, y - from.y);
  if (distance < 2) { positions.set(page, { x, y }); return; }
  const steps = Math.max(8, Math.min(48, Math.round(distance / 18) + Math.floor(rand(0, 8))));
  const control1 = {
    x: from.x + (x - from.x) * rand(0.15, 0.35) + rand(-40, 40),
    y: from.y + (y - from.y) * rand(0.1, 0.3) + rand(-40, 40)
  };
  const control2 = {
    x: from.x + (x - from.x) * rand(0.65, 0.85) + rand(-40, 40),
    y: from.y + (y - from.y) * rand(0.7, 0.9) + rand(-40, 40)
  };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const px = mt ** 3 * from.x + 3 * mt ** 2 * t * control1.x + 3 * mt * t ** 2 * control2.x + t ** 3 * x;
    const py = mt ** 3 * from.y + 3 * mt ** 2 * t * control1.y + 3 * mt * t ** 2 * control2.y + t ** 3 * y;
    await page.mouse.move(px, py);
    await sleep(rand(3, 12));
  }
  positions.set(page, { x, y });
}

/** Move to the element, hover, then press and release with natural delays. */
export async function humanClick(page: Page, selector: string): Promise<void> {
  const locator = page.locator(selector).first();
  await locator.waitFor({ state: 'visible', timeout: 10_000 });
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Element is not visible: ${selector}`);
  const x = box.x + box.width * rand(0.3, 0.7);
  const y = box.y + box.height * rand(0.3, 0.7);
  await humanMouseMove(page, x, y);
  await sleep(rand(40, 160));
  await page.mouse.down();
  await sleep(rand(60, 160));
  await page.mouse.up();
}

/** Click the point measured relative to an element, e.g. a challenge iframe. */
export async function humanClickElementBox(page: Page, selector: string, offsetX: number, offsetY: number): Promise<boolean> {
  const handle = await page.$(selector);
  if (!handle) return false;
  const box = await handle.boundingBox();
  if (!box) return false;
  const x = Math.min(box.x + box.width - 2, Math.max(box.x + 2, box.x + offsetX));
  const y = Math.min(box.y + box.height - 2, Math.max(box.y + 2, box.y + offsetY));
  await humanMouseMove(page, x, y);
  await sleep(rand(40, 160));
  await page.mouse.down();
  await sleep(rand(60, 160));
  await page.mouse.up();
  return true;
}

/** Focus the field and type with per-key delays, occasional typos and backspace. */
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
  const locator = page.locator(selector).first();
  await locator.waitFor({ state: 'visible', timeout: 10_000 });
  await humanClick(page, selector);
  await locator.focus();
  for (const ch of text) {
    if (ch !== ' ' && Math.random() < 0.02) {
      const wrong = 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]!;
      await page.keyboard.type(wrong);
      await sleep(rand(40, 120));
      await page.keyboard.press('Backspace');
      await sleep(rand(40, 120));
    }
    await page.keyboard.type(ch);
    await sleep(rand(35, 160));
  }
}

/** Scroll in several wheel events with short pauses. */
export async function humanScroll(page: Page, deltaY: number): Promise<void> {
  let remaining = deltaY;
  const direction = Math.sign(deltaY) || 1;
  while (Math.abs(remaining) > 0) {
    const step = Math.min(Math.abs(remaining), rand(80, 220));
    await page.mouse.wheel(0, step * direction);
    remaining -= step * direction;
    await sleep(rand(30, 90));
  }
}
