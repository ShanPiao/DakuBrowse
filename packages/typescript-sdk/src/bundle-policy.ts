import { createHash, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

/** Match Python's manager.py. Only the digest crosses the service boundary. */
export async function bundlePolicy() {
  const { MYBROWSER_BUNDLE_ROOT: root, MYBROWSER_BUNDLE_KEY: key, MYBROWSER_BUNDLE_PURPOSE: purpose } = process.env;
  if ([root, key, purpose].every(value => value === undefined)) return null;
  if (!root || !key || !isAbsolute(root) || !isAbsolute(key) || (purpose !== 'development' && purpose !== 'release')) {
    throw new Error('Set absolute MYBROWSER_BUNDLE_ROOT and MYBROWSER_BUNDLE_KEY paths and MYBROWSER_BUNDLE_PURPOSE (development or release)');
  }
  const publicKeyPem = (await readFile(key, 'utf8')).replace(/\r\n/g, '\n').trim();
  if (!publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----') || createPublicKey(publicKeyPem).asymmetricKeyType !== 'ed25519') {
    throw new Error('An Ed25519 public key is required');
  }
  const directory = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  const digest = createHash('sha256').update(['mybrowser-bundle-v1', purpose, directory, publicKeyPem].join('\0')).digest('hex');
  return { digest, root, trust: { publicKeyPem, purpose } as const };
}
