import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { bundlePolicy } from './bundle-policy.js';
import { SignedBundleManager } from './signed-bundle.js';

export const standardVersion = '159.0.8154.6';
const customRevision = '98a2592026af8d673b9fa83b626ac68bdf4ae78a';
const customPatch = 'MB-0001';
const customLabel = `MyBrowser 0.1.0 (local-dev, ${customPatch}) upstream ${customRevision}`;

export interface LaunchRuntime {
  executablePath: string;
  source: 'playwright-standard' | 'external-chromium' | 'mybrowser-custom';
  integrity: 'verified' | 'unchecked';
  expectedVersion?: string;
  bundleVersion?: string;
  upstreamRevision?: string;
  patchVersion?: string;
  buildRecord?: string;
  release?: () => Promise<void>;
}

export async function configuredBundles(expectedPolicy?: string | null): Promise<SignedBundleManager | null> {
  const policy = await bundlePolicy();
  if (expectedPolicy !== undefined && expectedPolicy !== (policy?.digest ?? null)) {
    throw new Error('Bundle policy changed. Restart the manager.');
  }
  return policy && new SignedBundleManager(policy.root, policy.trust);
}

export async function resolveRuntime(path?: string, expectedPolicy?: string | null): Promise<LaunchRuntime> {
  const bundles = await configuredBundles(expectedPolicy);
  if (bundles) {
    if (path !== undefined) throw new Error('Explicit paths cannot override a configured signed bundle');
    const { manifest, integrity, executablePath, release } = await bundles.acquire();
    const base = { executablePath, integrity, release, bundleVersion: manifest.version };
    const p = manifest.provenance;
    if (p.source === 'external') return { ...base, source: 'external-chromium' };
    return { ...base, source: 'mybrowser-custom', expectedVersion: standardVersion,
      upstreamRevision: p.upstreamRevision, patchVersion: p.patchVersion,
      buildRecord: join(dirname(executablePath), p.buildRecord) };
  }
  const standard = resolve(chromium.executablePath());
  const executablePath = resolve(path ?? standard);
  return executablePath === standard
    ? { executablePath, source: 'playwright-standard', integrity: 'unchecked', expectedVersion: standardVersion }
    : { executablePath, source: 'external-chromium', integrity: 'unchecked' };
}

// A signed declaration alone cannot distinguish a renamed stock installation.
export async function verifyBuildIdentity(context: BrowserContext, runtime: LaunchRuntime): Promise<void> {
  if (runtime.source !== 'mybrowser-custom') return;
  const page = await context.newPage();
  try {
    // chrome://version can be slow on the first WSL launch while the
    // signed payload is being materialized by the OS page cache.
    await page.goto('chrome://version/', { timeout: 30000 });
    const label = await page.locator('#mybrowser-build').innerText({ timeout: 15000 });
    const revision = await page.locator('#inner tr:nth-child(2) td.version').innerText({ timeout: 15000 });
    const actual = await page.locator('#executable_path').innerText({ timeout: 15000 });
    const patchIdentity = runtime.patchVersion === customPatch ||
        (runtime.patchVersion?.includes('MB-0002') ?? false);
    if (label !== customLabel || runtime.upstreamRevision !== customRevision || !patchIdentity ||
        revision.trim().match(/^[0-9a-f]{40}/)?.[0] !== customRevision ||
        await realpath(actual.trim()) !== await realpath(runtime.executablePath)) {
      throw new Error('Chromium build identity does not match the signed build record');
    }
  } finally { await page.close(); }
}
