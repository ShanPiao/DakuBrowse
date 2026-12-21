#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { pageRead, pageExtractTable, pageCapture } from '../packages/typescript-sdk/dist/index.js';

const html = `<!doctype html>
<html lang="en"><head>
<title>Structured fixture</title>
<meta name="author" content="Fixture Author">
<meta name="description" content="Fixture description">
<meta property="article:published_time" content="2026-12-20T00:00:00Z">
<link rel="canonical" href="https://example.test/article">
</head><body>
<nav>NAV_NOISE</nav>
<article>
  <nav>ARTICLE_NAV_NOISE</nav>
  <div class="advert">AD_NOISE</div>
  <h1>Fixture Heading</h1>
  <p>First paragraph with <a href="/guide">a guide</a> and <strong>bold text</strong>.</p>
  <h2>Data</h2>
  <table><caption>Fixture table</caption><thead><tr><th>Name</th><th>Value</th></tr></thead>
  <tbody><tr><td>alpha</td><td>1</td></tr><tr><td>beta</td><td>2</td></tr></tbody></table>
  <p style="opacity:0">INVISIBLE_OPACITY</p>
  <p style="font-size:0">INVISIBLE_FONT</p>
  <p style="position:absolute;left:-9999px">INVISIBLE_OFFSCREEN</p>
  <p style="display:none">INVISIBLE_DISPLAY</p>
  <p>VISIBLE with invisible\u200B \u{E0001}tag\u{E007F} carriers and Bearer ${'a'.repeat(64)}</p>
  <p>Last paragraph.</p>
</article>
<footer>FOOTER_NOISE</footer>
</body></html>`;

const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const read = await pageRead(page);
  assert.equal(read.title, 'Structured fixture');
  assert.equal(read.author, 'Fixture Author');
  assert.equal(read.publishedAt, '2026-12-20T00:00:00Z');
  assert.equal(read.canonical, 'https://example.test/article');
  assert.match(read.markdown, /^# Fixture Heading/);
  assert.match(read.markdown, /\[a guide\]/);
  assert.match(read.markdown, /\*\*bold text\*\*/);
  assert.equal(read.markdown.includes('NAV_NOISE'), false);
  assert.equal(read.markdown.includes('ARTICLE_NAV_NOISE'), false);
  assert.equal(read.markdown.includes('AD_NOISE'), false);
  assert.equal(read.markdown.includes('FOOTER_NOISE'), false);
  for (const hidden of ['INVISIBLE_OPACITY', 'INVISIBLE_FONT', 'INVISIBLE_OFFSCREEN', 'INVISIBLE_DISPLAY']) {
    assert.equal(read.markdown.includes(hidden), false, 'hidden decoy leaked: ' + hidden);
  }
  assert.match(read.markdown, /VISIBLE with invisible/);
  assert.equal(read.markdown.includes('a'.repeat(64)), false);
  assert.match(read.markdown, /\[REDACTED:manager-token\]/);
  assert.equal(read.redactedCount, 1);

  const tables = await pageExtractTable(page);
  assert.equal(tables.tables.length, 1);
  assert.deepEqual(tables.tables[0].headers, ['Name', 'Value']);
  assert.deepEqual(tables.tables[0].rows, [['alpha', '1'], ['beta', '2']]);

  await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('p'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const captured = await pageCapture(page, { externalTaskId: 'task-capture' });
  assert.match(captured.snapshotId, /^snap_[0-9a-f]{24}$/);
  assert.match(captured.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(captured.externalTaskId, 'task-capture');
  assert.match(captured.selection?.text ?? '', /First paragraph/);
  assert.ok(captured.screenshot && Buffer.from(captured.screenshot, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  const capturedAgain = await pageCapture(page, { externalTaskId: 'task-capture' });
  assert.equal(captured.contentHash, capturedAgain.contentHash, 'contentHash changed for the same page');
  console.log('PASS: page_read Markdown, page_extract_table JSON and page_capture evidence snapshot');
} finally {
  await browser.close();
  server.close();
}
