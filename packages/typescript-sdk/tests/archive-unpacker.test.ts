import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { ArchiveUnpackError, unpackArchive } from '../src/archive-unpacker.js';

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function header(name: string, size: number, type = '0', mode = 0o644, link = ''): Buffer {
  const buffer = Buffer.alloc(512);
  buffer.write(name.slice(0, 100), 0, 100);
  buffer.write(octal(mode, 8), 100);
  buffer.write(octal(0, 8), 108);
  buffer.write(octal(0, 8), 116);
  buffer.write(octal(size, 12), 124);
  buffer.write(octal(0, 12), 136);
  buffer.fill(0x20, 148, 156);
  buffer.write(type, 156);
  buffer.write(link.slice(0, 100), 157, 100);
  buffer.write('ustar\0', 257);
  buffer.write('00', 263);
  let sum = 0;
  for (const byte of buffer) sum += byte;
  buffer.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return buffer;
}

function entry(name: string, content: string, type = '0', link = ''): Buffer[] {
  const data = Buffer.from(content);
  const body = type === '5' ? Buffer.alloc(0) : data;
  return [header(name, body.length, type, type === '5' ? 0o755 : 0o644, link), body, Buffer.alloc((512 - body.length % 512) % 512)];
}

function archive(entries: Buffer[][]): Buffer {
  return Buffer.concat([...entries.flat(), Buffer.alloc(1024)]);
}

async function destination(): Promise<{ root: string; target: string }> {
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-archive-'));
  return { root, target: join(root, 'out') };
}

test('safe unpacker handles tar, tar.gz and tar.zst', async () => {
  const content = archive([
    entry('apps/demo/', '', '5'),
    entry('apps/demo/hello.txt', 'hello archive')
  ]);
  for (const [format, data] of [['tar', content], ['tar.gz', gzipSync(content)], ['tar.zst', zstdCompressSync(content)]] as const) {
    const { root, target } = await destination();
    try {
      const file = join(root, 'app.' + format);
      await writeFile(file, data);
      const result = await unpackArchive(file, target);
      assert.equal(result.format, format);
      assert.equal(result.files, 1);
      assert.equal(await readFile(join(target, 'apps/demo/hello.txt'), 'utf8'), 'hello archive');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('safe unpacker rejects traversal, absolute paths, symlinks and existing destinations', async () => {
  const cases = [
    entry('../escape.txt', 'escape'),
    entry('/absolute.txt', 'absolute'),
    entry('link', '', '2', '/etc/passwd'),
    [header('dup.txt', 1), Buffer.from('a'), Buffer.alloc(511), header('dup.txt', 1), Buffer.from('b'), Buffer.alloc(511)]
  ];
  for (const entries of cases) {
    const { root, target } = await destination();
    try {
      const file = join(root, 'unsafe.tar');
      await writeFile(file, archive([entries]));
      await assert.rejects(() => unpackArchive(file, target), ArchiveUnpackError);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  const { root, target } = await destination();
  try {
    const file = join(root, 'valid.tar');
    await writeFile(file, archive([entry('ok.txt', 'ok')]));
    await unpackArchive(file, target);
    await assert.rejects(() => unpackArchive(file, target), ArchiveUnpackError);
  } finally { await rm(root, { recursive: true, force: true }); }
});
