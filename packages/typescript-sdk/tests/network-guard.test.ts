import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeHttpUrl, isBlockedAddress } from '../src/network-guard.js';

test('network guard blocks loopback, private and metadata addresses', async () => {
  const previous = process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK;
  delete process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK;
  try {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fc00::1', '::ffff:127.0.0.1']) {
      assert.equal(isBlockedAddress(address), true, address);
    }
    assert.equal(isBlockedAddress('8.8.8.8'), false);
    assert.equal(isBlockedAddress('2001:4860:4860::8888'), false);
    for (const url of ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/']) {
      await assert.rejects(assertSafeHttpUrl(url), /non-public|Invalid|HTTP/);
    }
    assert.equal((await assertSafeHttpUrl('https://8.8.8.8/')).href, 'https://8.8.8.8/');
  } finally {
    if (previous === undefined) delete process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK;
    else process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK = previous;
  }
});
