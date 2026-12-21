import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveInput, validatedHttpUrl } from '../legacy/electron/src/shared/navigation';

test('address input distinguishes URLs, local hosts and searches', () => {
  assert.equal(resolveInput(' example.com/path '), 'https://example.com/path');
  assert.equal(resolveInput('localhost:3000/a'), 'http://localhost:3000/a');
  assert.equal(resolveInput('how to cook rice'), 'https://www.google.com/search?q=how%20to%20cook%20rice');
  assert.equal(resolveInput(''), '');
});

test('unsafe protocols and embedded credentials are refused', () => {
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'https://user:pass@example.com']) {
    assert.throws(() => validatedHttpUrl(url));
  }
});
