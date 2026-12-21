import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export interface SnapshotInfo {
  id: string;
  instanceId: string;
  createdAt: string;
  files: number;
  bytes: number;
  path: string;
  format?: 'tar.zst' | 'directory';
  backend?: 'data-directory' | 'overlay2' | 'btrfs';
}

const instancePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const snapshotPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

function safeName(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) throw new Error('Invalid ' + label);
  return value;
}

async function copyTree(source: string, destination: string, counters: { files: number; bytes: number }): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error('Snapshot data contains a symbolic link: ' + source);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const name of (await readdir(source)).sort()) await copyTree(join(source, name), join(destination, name), counters);
    return;
  }
  if (!info.isFile()) throw new Error('Snapshot data contains a non-regular file: ' + source);
  try {
    await copyFile(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EXDEV') throw error;
    await writeFile(destination, await readFile(source), { mode: info.mode & 0o777 });
  }
  counters.files += 1;
  counters.bytes += info.size;
}

function tarHeader(name: string, size: number, type: string, mode: number): Buffer {
  if (Buffer.byteLength(name) > 100) throw new Error('Snapshot path is too long for the tar header');
  const buffer = Buffer.alloc(512);
  buffer.write(name, 0, 100);
  buffer.write((mode & 0o755).toString(8).padStart(7, '0') + '\0', 100);
  buffer.write('0000000\0', 108);
  buffer.write('0000000\0', 116);
  buffer.write(size.toString(8).padStart(11, '0') + '\0', 124);
  buffer.write('00000000000\0', 136);
  buffer.fill(0x20, 148, 156);
  buffer.write(type, 156);
  buffer.write('ustar\0', 257);
  buffer.write('00', 263);
  let sum = 0;
  for (const byte of buffer) sum += byte;
  buffer.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return buffer;
}

async function tarDirectory(directory: string): Promise<{ archive: Buffer; files: number; bytes: number }> {
  const pieces: Buffer[] = [];
  const counters = { files: 0, bytes: 0 };
  const walk = async (source: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(source)).sort()) {
      const full = join(source, name);
      const relativePath = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) throw new Error('Snapshot data contains a symbolic link: ' + full);
      if (info.isDirectory()) {
        pieces.push(tarHeader(relativePath + '/', 0, '5', 0o755));
        await walk(full, relativePath);
        continue;
      }
      if (!info.isFile()) throw new Error('Snapshot data contains a non-regular file: ' + full);
      const data = await readFile(full);
      pieces.push(tarHeader(relativePath, data.length, '0', info.mode), data, Buffer.alloc((512 - data.length % 512) % 512));
      counters.files += 1;
      counters.bytes += data.length;
    }
  };
  await walk(directory, '');
  pieces.push(Buffer.alloc(1024));
  return { archive: Buffer.concat(pieces), ...counters };
}

function validTarPath(name: string): string {
  const value = name.replace(/\\/g, '/');
  if (!value || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw new Error('Unsafe tar path');
  const parts = value.split('/').filter(part => part !== '' && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) throw new Error('Unsafe tar path');
  return parts.join('/');
}

function tarSize(buffer: Buffer, offset: number): number {
  const text = buffer.subarray(offset, offset + 12).toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('Invalid tar size');
  return Number.parseInt(text, 8);
}

async function extractTar(archive: Buffer, destination: string): Promise<void> {
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const expected = Number.parseInt(header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    let actual = 0;
    for (let index = 0; index < 512; index++) actual += index >= 148 && index < 156 ? 0x20 : header[index];
    if (expected !== actual) throw new Error('Invalid snapshot tar checksum');
    const name = validTarPath(header.subarray(0, 100).toString('utf8').replace(/\0.*$/, ''));
    const type = String.fromCharCode(header[156]);
    const size = tarSize(archive, offset + 124);
    const contentStart = offset + 512;
    if (contentStart + size > archive.length) throw new Error('Truncated snapshot tar');
    const content = archive.subarray(contentStart, contentStart + size);
    offset = contentStart + ((size + 511) & ~511);
    const target = join(destination, name);
    if (type === '5') {
      await mkdir(target, { recursive: true, mode: 0o755 });
      continue;
    }
    if (type !== '0' && type !== '\0') throw new Error('Unsupported snapshot tar entry');
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, content, { mode: 0o644 });
  }
}

function safeChild(parent: string, child: string): string {
  const parentPath = resolve(parent);
  const childPath = resolve(child);
  const relation = relative(parentPath, childPath);
  if (!relation || relation.startsWith('..') || relation.startsWith('/')) throw new Error('Snapshot path escapes its root');
  return childPath;
}

/** Cold snapshots. New snapshots are tar.zst; legacy directory snapshots remain restorable. */
export class SnapshotManager {
  constructor(private readonly root: string) {}

  private instanceDirectory(instanceId: string): string {
    return safeChild(this.root, join(this.root, safeName(instanceId, instancePattern, 'instance ID')));
  }

  async create(instanceId: string, dataDirectory: string, backend: SnapshotInfo['backend'] = 'data-directory'): Promise<SnapshotInfo> {
    const dataInfo = await lstat(dataDirectory);
    if (!dataInfo.isDirectory() || dataInfo.isSymbolicLink()) throw new Error('Snapshot source must be a plain directory');
    const id = Date.now().toString(36) + '-' + randomUUID().slice(0, 8);
    const directory = this.instanceDirectory(instanceId);
    const snapshotDirectory = join(directory, id);
    const temporary = join(directory, '.' + id + '.tmp');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const { archive, files, bytes } = await tarDirectory(dataDirectory);
      const compressed = zstdCompressSync(archive);
      await mkdir(temporary, { mode: 0o700 });
      await writeFile(join(temporary, 'data.tar.zst'), compressed, { mode: 0o600 });
      const info: SnapshotInfo = {
        id, instanceId, createdAt: new Date().toISOString(), files, bytes, path: snapshotDirectory, format: 'tar.zst', backend
      };
      await writeFile(join(temporary, 'meta.json'), JSON.stringify(info, null, 2), { mode: 0o600 });
      await rename(temporary, snapshotDirectory);
      return info;
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  async list(instanceId: string): Promise<SnapshotInfo[]> {
    const directory = this.instanceDirectory(instanceId);
    let names: string[];
    try { names = await readdir(directory); } catch { return []; }
    const result: SnapshotInfo[] = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;
      try {
        const info = JSON.parse(await readFile(join(directory, name, 'meta.json'), 'utf8')) as SnapshotInfo;
        if (info.id === name && info.instanceId === instanceId) result.push(info);
      } catch { /* Ignore incomplete snapshot directories. */ }
    }
    return result.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async restore(instanceId: string, snapshotId: string, dataDirectory: string): Promise<void> {
    const snapshot = join(this.instanceDirectory(instanceId), safeName(snapshotId, snapshotPattern, 'snapshot ID'));
    const archiveFile = join(snapshot, 'data.tar.zst');
    const snapshotData = join(snapshot, 'data');
    let hasArchive = false;
    try { hasArchive = (await lstat(archiveFile)).isFile(); } catch { /* legacy directory snapshot */ }
    await mkdir(dirname(dataDirectory), { recursive: true, mode: 0o700 });
    const temporary = dataDirectory + '.restore-' + randomUUID().slice(0, 8);
    try {
      if (hasArchive) {
        const archive = zstdDecompressSync(await readFile(archiveFile));
        await mkdir(temporary, { mode: 0o700 });
        await extractTar(archive, temporary);
      } else {
        const info = await lstat(snapshotData);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Snapshot data is missing');
        const counters = { files: 0, bytes: 0 };
        await copyTree(snapshotData, temporary, counters);
      }
      await rm(dataDirectory, { recursive: true, force: true });
      await rename(temporary, dataDirectory);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  async delete(instanceId: string, snapshotId: string): Promise<void> {
    await rm(join(this.instanceDirectory(instanceId), safeName(snapshotId, snapshotPattern, 'snapshot ID')), { recursive: true, force: true });
  }
}
