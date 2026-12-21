import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNetnsTransparentProxy } from '../src/service/netns.js';

test('netns transparent proxy accepts loopback and standard IPv4 host:port', () => {
  assert.equal(parseNetnsTransparentProxy(undefined), undefined);
  assert.equal(parseNetnsTransparentProxy(''), undefined);
  assert.equal(parseNetnsTransparentProxy('127.0.0.1:8080'), '127.0.0.1:8080');
  assert.equal(parseNetnsTransparentProxy('localhost:1'), 'localhost:1');
  assert.equal(parseNetnsTransparentProxy('10.20.30.40:65535'), '10.20.30.40:65535');
  assert.equal(parseNetnsTransparentProxy('[::1]:3128'), '[::1]:3128');
});

test('netns transparent proxy rejects malformed and shell-injection values', () => {
  for (const value of [
    '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:abc', '127.0.0.1:80;id',
    'localhost:80\n', 'localhost:80 && id', 'evil.test:80', '[::1]:80;id', '10.0.0.1'
  ]) {
    assert.throws(() => parseNetnsTransparentProxy(value), undefined, value);
  }
});
