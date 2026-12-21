import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserStore, sanitizeStoredData } from '../legacy/electron/src/main/storage';

test('stored browser state is sanitized and capped', () => {
  const data = sanitizeStoredData({
    bookmarks: [{ url: 'https://example.com/', title: 'Example', createdAt: 1 }, { url: 'file:///secret', title: 'Secret', createdAt: 2 }],
    history: [{ url: 'https://example.com/', title: 'Example', visitedAt: 3 }],
    lastUrls: ['https://example.com/', 'file:///secret']
  });
  assert.equal(data.bookmarks.length, 1);
  assert.equal(data.history.length, 1);
  assert.deepEqual(data.lastUrls, ['https://example.com/']);
});

test('queued writes preserve the latest full snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-test-'));
  const path = join(directory, 'data.json');
  try {
    const store = new BrowserStore(path);
    const first = store.write({ bookmarks: [], history: [], lastUrls: ['https://one.example/'] });
    const second = store.write({ bookmarks: [], history: [], lastUrls: ['https://two.example/'] });
    await Promise.all([first, second]);
    assert.deepEqual((await store.read()).lastUrls, ['https://two.example/']);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).lastUrls, ['https://two.example/']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('corrupt data is preserved before starting with an empty state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-corrupt-test-'));
  const path = join(directory, 'data.json');
  try {
    await import('node:fs/promises').then(fs => fs.writeFile(path, '{broken', 'utf8'));
    const store = new BrowserStore(path);
    assert.deepEqual(await store.read(), { bookmarks: [], history: [], lastUrls: [] });
    assert(store.recoveredFrom);
    assert.equal(await readFile(store.recoveredFrom, 'utf8'), '{broken');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
