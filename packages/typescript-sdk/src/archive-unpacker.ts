import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

export interface ArchiveUnpackOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxFileBytes?: number;
  maxArchiveBytes?: number;
  maxUncompressedBytes?: number;
}

export interface ArchiveUnpackResult {
  format: 'tar' | 'tar.gz' | 'tar.zst';
  files: number;
  directories: number;
  bytes: number;
}

export class ArchiveUnpackError extends Error {
  readonly name = 'ArchiveUnpackError';
}

const DEFAULTS = {
  maxEntries: 20_000,
  maxBytes: 512 * 1024 * 1024,
  maxFileBytes: 128 * 1024 * 1024,
  maxArchiveBytes: 256 * 1024 * 1024,
  maxUncompressedBytes: 512 * 1024 * 1024
};

function archiveError(message: string): never { throw new ArchiveUnpackError(message); }

function normalizeArchivePath(raw: string): string {
  const value = raw.replace(/\\/g, '/');
  if (!value || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    archiveError('Archive path is absolute or invalid: ' + raw);
  }
  const parts = value.split('/').filter(part => part !== '' && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) archiveError('Archive path escapes its root: ' + raw);
  return parts.join('/');
}

function octal(buffer: Buffer, offset: number, length: number): number {
  if (buffer[offset] === 0x80 || buffer[offset] === 0x81 || buffer[offset] === 0x82 || buffer[offset] === 0x83) {
    let value = 0;
    for (let index = offset + 1; index < offset + length; index++) value = value * 256 + buffer[index];
    return value;
  }
  const text = buffer.subarray(offset, offset + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) archiveError('Invalid tar numeric field');
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) archiveError('Tar numeric field is out of range');
  return value;
}

function stringField(buffer: Buffer, offset: number, length: number): string {
  const end = buffer.indexOf(0, offset);
  const slice = buffer.subarray(offset, end >= 0 && end < offset + length ? end : offset + length);
  return slice.toString('utf8');
}

function parsePax(content: Buffer): Record<string, string> {
  const values: Record<string, string> = {};
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space < 0) archiveError('Invalid PAX record');
    const length = Number.parseInt(content.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > content.length) archiveError('Invalid PAX record length');
    const record = content.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals <= 0) archiveError('Invalid PAX key/value');
    values[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return values;
}

function headerChecksum(buffer: Buffer, offset: number): boolean {
  const expected = octal(buffer, offset + 148, 8);
  let actual = 0;
  for (let index = 0; index < 512; index++) {
    actual += index >= 148 && index < 156 ? 0x20 : buffer[offset + index];
  }
  return expected === actual;
}

async function extractTar(tar: Buffer, destination: string, options: Required<ArchiveUnpackOptions>): Promise<{ files: number; directories: number; bytes: number }> {
  const temp = destination + '.unpack-' + randomUUID().slice(0, 8);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await mkdir(temp, { mode: 0o700 });
  let files = 0, directories = 0, bytes = 0;
  let offset = 0;
  let globalPax: Record<string, string> = {};
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  const seen = new Map<string, 'file' | 'directory'>();
  try {
    while (offset + 512 <= tar.length) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every(byte => byte === 0)) break;
      if (!headerChecksum(tar, offset)) archiveError('Invalid tar header checksum');
      const name = stringField(tar, offset, 100);
      const prefix = stringField(tar, offset + 345, 155);
      const size = pax.size !== undefined ? Number(pax.size) : octal(tar, offset + 124, 12);
      const mode = octal(tar, offset + 100, 8) & 0o755;
      const type = String.fromCharCode(tar[offset + 156]);
      const contentStart = offset + 512;
      if (!Number.isSafeInteger(size) || size < 0 || contentStart + size > tar.length) archiveError('Truncated tar entry');
      const content = tar.subarray(contentStart, contentStart + size);
      offset = contentStart + ((size + 511) & ~511);

      if (type === 'g') { globalPax = { ...globalPax, ...parsePax(content) }; continue; }
      if (type === 'x') { pax = { ...pax, ...parsePax(content) }; continue; }
      if (type === 'L') { longName = content.toString('utf8').replace(/\0.*$/, ''); continue; }
      if (type === 'K') { longLink = content.toString('utf8').replace(/\0.*$/, ''); continue; }

      const metadata = { ...globalPax, ...pax };
      const link = metadata.linkpath ?? longLink;
      const rawPath = metadata.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
      pax = {};
      longName = undefined;
      longLink = undefined;
      const path = normalizeArchivePath(rawPath);
      if (files + directories + 1 > options.maxEntries) archiveError('Archive exceeds the entry limit');
      if (type === '5') {
        if (seen.has(path) && seen.get(path) !== 'directory') archiveError('Archive path conflict: ' + path);
        seen.set(path, 'directory');
        await mkdir(join(temp, path), { recursive: true, mode: 0o755 });
        directories += 1;
        continue;
      }
      if (type !== '0' && type !== '\0') archiveError('Unsupported tar entry type: ' + JSON.stringify(type));
      if (link) archiveError('Links are not allowed in safe archives');
      if (size > options.maxFileBytes) archiveError('Archive file exceeds the file size limit');
      bytes += size;
      if (bytes > options.maxBytes) archiveError('Archive exceeds the total size limit');
      if (seen.has(path)) archiveError('Duplicate archive path: ' + path);
      const parts = path.split('/');
      for (let index = 1; index < parts.length; index++) {
        if (seen.get(parts.slice(0, index).join('/')) === 'file') archiveError('Archive path has a file parent: ' + path);
      }
      seen.set(path, 'file');
      await mkdir(dirname(join(temp, path)), { recursive: true, mode: 0o755 });
      await writeFile(join(temp, path), content, { mode: mode || 0o644 });
      files += 1;
    }
    await rename(temp, destination);
    return { files, directories, bytes };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

export async function unpackSharedAppArchive(
  root: string, id: string, version: string, archivePath: string, options: ArchiveUnpackOptions = {}
): Promise<ArchiveUnpackResult> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) archiveError('Invalid shared app id');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/.test(version)) archiveError('Invalid shared app version');
  const base = resolve(root);
  const destination = join(base, id, version);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  return await unpackArchive(archivePath, destination, options);
}

export async function unpackArchive(archivePath: string, destination: string, options: ArchiveUnpackOptions = {}): Promise<ArchiveUnpackResult> {
  const settings: Required<ArchiveUnpackOptions> = { ...DEFAULTS, ...options };
  if (!isAbsolute(destination)) archiveError('Destination must be absolute');
  if (!isAbsolute(archivePath)) archiveError('Archive path must be absolute');
  try {
    const targetInfo = await lstat(destination);
    if (targetInfo) archiveError('Destination already exists');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const archiveInfo = await lstat(archivePath);
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) archiveError('Archive must be a regular file');
  if (archiveInfo.size > settings.maxArchiveBytes) archiveError('Archive exceeds the compressed size limit');
  const compressed = await readFile(archivePath);
  let tar = compressed;
  let format: ArchiveUnpackResult['format'] = 'tar';
  if (compressed.length >= 2 && compressed[0] === 0x1f && compressed[1] === 0x8b) {
    tar = gunzipSync(compressed, { maxOutputLength: settings.maxUncompressedBytes });
    format = 'tar.gz';
  } else if (compressed.length >= 4 && compressed[0] === 0x28 && compressed[1] === 0xb5 && compressed[2] === 0x2f && compressed[3] === 0xfd) {
    tar = zstdDecompressSync(compressed, { maxOutputLength: settings.maxUncompressedBytes });
    format = 'tar.zst';
  }
  if (tar.length > settings.maxUncompressedBytes) archiveError('Archive exceeds the uncompressed size limit');
  const result = await extractTar(tar, resolve(destination), settings);
  return { format, ...result };
}
