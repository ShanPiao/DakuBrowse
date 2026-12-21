import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { readJsonBody } from '../src/service/http-utils.js';

function requestWith(body: Buffer, contentType = 'application/json'): IncomingMessage {
  let resumed = false;
  return {
    headers: { 'content-type': contentType },
    resume() { resumed = true; },
    get resumed() { return resumed; },
    async *iterator() { yield body; }
  } as unknown as IncomingMessage;
}

test('control-plane JSON accepts more than the old 8 KiB limit', async () => {
  const body = JSON.stringify({ value: 'x'.repeat(9_000) });
  const parsed = await readJsonBody(requestWith(Buffer.from(body)));
  assert.equal((parsed.value as string).length, 9_000);
});

test('control-plane JSON is bounded at 64 KiB and resumes a rejected request', async () => {
  const request = requestWith(Buffer.from(JSON.stringify({ value: 'x'.repeat(70_000) })));
  await assert.rejects(readJsonBody(request), /too large/);
  assert.equal((request as unknown as { resumed: boolean }).resumed, true);
});

test('a route can opt into a larger explicit JSON body limit', async () => {
  const body = JSON.stringify({ value: 'x'.repeat(70_000) });
  const parsed = await readJsonBody(requestWith(Buffer.from(body)), 256 * 1024);
  assert.equal((parsed.value as string).length, 70_000);
});
