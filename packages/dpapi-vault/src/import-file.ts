import type { Stats } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { maxVaultBytes } from './windows-dpapi.js';

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.isFile() && b.isFile();
}

export async function withAppleCsv<T>(
  path: string,
  removeAfterImport: boolean,
  importFile: (contents: Buffer) => Promise<T>,
): Promise<T> {
  const pathStat = await lstat(path).catch(() => { throw new Error('Apple Passwords CSV could not be opened'); });
  if (!pathStat.isFile() || (removeAfterImport && pathStat.nlink !== 1)) {
    throw new Error('Apple Passwords CSV must be a regular file');
  }
  const file = await open(path, removeAfterImport ? 'r+' : 'r')
    .catch(() => { throw new Error('Apple Passwords CSV could not be opened'); });
  try {
    const original = await file.stat();
    if (!sameFile(pathStat, original) || (removeAfterImport && original.nlink !== 1) ||
        original.size === 0 || original.size > maxVaultBytes) {
      throw new Error('Apple Passwords CSV could not be opened');
    }
    const contents = Buffer.alloc(original.size);
    let result: T;
    try {
      const { bytesRead } = await file.read(contents, { position: 0, length: contents.length });
      const current = await file.stat();
      if (bytesRead !== contents.length || current.size !== original.size || current.mtimeMs !== original.mtimeMs) {
        throw new Error('Apple Passwords CSV changed during import');
      }
      result = await importFile(contents);
    } finally {
      contents.fill(0);
    }
    if (removeAfterImport) {
      try {
        const current = await lstat(path);
        if (!sameFile(original, current) || current.size !== original.size ||
            current.mtimeMs !== original.mtimeMs || current.nlink !== 1) {
          throw new Error();
        }
        const zeros = Buffer.alloc(Math.min(64 * 1024, current.size));
        let position = 0;
        while (position < current.size) {
          const { bytesWritten } = await file.write(zeros, 0, Math.min(zeros.length, current.size - position), position);
          if (bytesWritten === 0) {
            throw new Error();
          }
          position += bytesWritten;
        }
        await file.sync();
        if (!sameFile(current, await lstat(path))) {
          throw new Error();
        }
        await unlink(path);
      } catch {
        throw new Error('Encrypted credentials were stored; the source CSV could not be removed');
      }
    }
    return result;
  } finally {
    await file.close();
  }
}
