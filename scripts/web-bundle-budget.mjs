#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = join('packages', 'web-console', 'dist');
const files = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile()) files.push(path);
  }
}
await walk(root);
let total = 0;
for (const file of files) {
  const bytes = await readFile(file);
  const gzip = gzipSync(bytes).byteLength;
  total += gzip;
  console.log(`${String(gzip).padStart(7)}  ${file.slice(root.length + 1)}`);
}
const limit = 150 * 1024;
console.log(`web-console dist gzip total: ${total} bytes (limit ${limit})`);
assert.ok(total <= limit, `web-console dist exceeds ${limit} bytes of gzip`);
