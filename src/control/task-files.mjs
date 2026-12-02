import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { FileError } from '../attachments.mjs';
import { FILE_LIMITS, checkFile, fileKind, fileName } from '../panel/file-types.mjs';

// Internal only: authenticated task callers supply explicitly selected paths.
// No parsing/staging here; FileStaging remains authoritative for actual content.
export async function readTaskFiles(paths, { signal, deadline = Infinity } = {}) {
  const boundary = () => {
    if (signal?.aborted) throw new FileError('file_cancelled');
    if (Date.now() >= deadline) throw new FileError('file_timeout');
  };
  if (typeof deadline !== 'number' || Number.isNaN(deadline)) throw new FileError('file_unavailable');
  boundary();
  if (!Array.isArray(paths)) throw new FileError('file_unavailable');
  if (paths.length > FILE_LIMITS.files) throw new FileError('too_many');
  if (!paths.every(path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))) throw new FileError('file_unavailable');
  const result = [];
  let total = 0;
  for (const path of paths) {
    boundary();
    let handle;
    try {
      handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      boundary();
      const before = await handle.stat({ bigint: true });
      boundary();
      if (before.isDirectory()) throw new FileError('folder');
      if (!before.isFile()) throw new FileError('file_unavailable');
      const name = fileName(path);
      const checked = checkFile({ name, size: Number(before.size) });
      if (checked.error) throw new FileError(checked.error);
      const type = fileKind(name);
      if (total + Number(before.size) > FILE_LIMITS.totalBytes) throw new FileError('total_too_large');
      // One extra byte detects growth without an unbounded readFile or EOF wait.
      const buffer = Buffer.alloc(type.limit + 1);
      let length = 0;
      while (length < buffer.length) {
        boundary();
        const { bytesRead } = await handle.read(buffer, length, Math.min(65536, buffer.length - length), length);
        boundary();
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      boundary();
      if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key]) || BigInt(length) !== before.size) throw new FileError('file_changed');
      const actual = checkFile({ name, size: length });
      if (actual.error) throw new FileError(actual.error);
      total += length;
      if (total > FILE_LIMITS.totalBytes) throw new FileError('total_too_large');
      result.push({ name: checked.name, declaredType: checked.mimeType, bytes: Buffer.from(buffer.subarray(0, length)) });
    } catch (error) {
      if (error instanceof FileError) throw error;
      throw new FileError('file_unavailable');
    } finally {
      if (handle) {
        try { await handle.close(); } catch { throw new FileError('file_unavailable'); }
      }
    }
    boundary();
  }
  boundary();
  return result;
}
