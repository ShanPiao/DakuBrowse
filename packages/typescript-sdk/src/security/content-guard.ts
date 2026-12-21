import { randomBytes } from 'node:crypto';

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const UNICODE_TAGS = /[\u{E0000}-\u{E007F}]/gu;

export interface SecretRedaction {
  text: string;
  redactedCount: number;
}

/** Remove invisible instruction carriers while leaving visible prose deterministic. */
export function sanitizeText(value: string): string {
  return value
    .replace(INVISIBLE, '')
    .replace(UNICODE_TAGS, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

function countAndReplace(text: string, pattern: RegExp, replacement: string): SecretRedaction {
  let count = 0;
  const next = text.replace(pattern, () => {
    count++;
    return replacement;
  });
  return { text: next, redactedCount: count };
}

/** Redact credentials before any page text can cross into a model or log. */
export function redactSecrets(value: string, extraSecrets: string[] = []): SecretRedaction {
  let text = value;
  let count = 0;
  const apply = (pattern: RegExp, replacement: string) => {
    const result = countAndReplace(text, pattern, replacement);
    text = result.text;
    count += result.redactedCount;
  };
  for (const secret of extraSecrets) {
    if (typeof secret !== 'string' || secret.length < 8) continue;
    apply(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '[REDACTED:runtime-secret]');
  }
  apply(/Bearer\s+[0-9a-f]{64}/gi, 'Bearer [REDACTED:manager-token]');
  apply(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:sk]');
  apply(/\bghp_[A-Za-z0-9]{30,}\b/g, '[REDACTED:github-token]');
  apply(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]');
  apply(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google-key]');
  apply(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]');
  apply(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    '[REDACTED:private-key]');
  return { text, redactedCount: count };
}

/** A fresh nonce per model-facing response; never put this in contentHash input. */
export function frameUntrustedContent(value: string, meta: { kind?: string; url?: string } = {}): string {
  const nonce = randomBytes(8).toString('hex');
  const safe = sanitizeText(value)
    .replace(/<\/untrusted_page_data(?:\s+nonce="[^"]*")?\s*>/gi, '&lt;/untrusted_page_data&gt;')
    .split(nonce).join('[nonce-redacted]');
  const attributes = [
    `nonce="${nonce}"`,
    ...(meta.kind ? [`kind="${meta.kind.replace(/[^A-Za-z0-9_.-]/g, '')}"`] : []),
    ...(meta.url ? [`url="${meta.url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`] : [])
  ].join(' ');
  return `<untrusted_page_data ${attributes}>${safe}</untrusted_page_data nonce="${nonce}">`;
}
