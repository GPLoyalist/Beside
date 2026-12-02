import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readTaskFiles } from '../src/control/task-files.mjs';
import { FileError } from '../src/attachments.mjs';
import { FILE_LIMITS } from '../src/panel/file-types.mjs';

const root = await fs.mkdtemp(new URL('../.local/worker-ai-task-m2-files-read-', import.meta.url).pathname);
const path = name => `${root}/${name}`;
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof FileError);
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assert.equal(error.cause, undefined);
  assert.ok(!JSON.stringify(error).includes(root));
  return true;
});

test('explicit spaced names, multiple files and empty list preserve originals', async () => {
  await fs.writeFile(path('hello world.txt'), 'hello');
  await fs.writeFile(path('second.md'), '# second');
  const files = await readTaskFiles([path('hello world.txt'), path('second.md')]);
  assert.deepEqual(files.map(f => [f.name, f.declaredType, f.bytes.toString()]), [
    ['hello world.txt', 'text/plain', 'hello'], ['second.md', 'text/markdown', '# second'],
  ]);
  assert.deepEqual(Object.keys(files[0]), ['name', 'declaredType', 'bytes']);
  assert.equal(await fs.readFile(path('hello world.txt'), 'utf8'), 'hello');
  assert.deepEqual(await readTaskFiles([]), []);
});

test('missing, directory, FIFO and final symlink are rejected without waiting', async () => {
  await fs.mkdir(path('directory.txt'));
  await fs.symlink(path('hello world.txt'), path('link.txt'));
  const fifo = spawnSync('/usr/bin/mkfifo', [path('pipe.txt')]);
  assert.equal(fifo.status, 0, fifo.stderr?.toString());
  await rejects(readTaskFiles([path('missing.txt')]), 'file_unavailable');
  await rejects(readTaskFiles([path('directory.txt')]), 'folder');
  await rejects(readTaskFiles([path('pipe.txt')]), 'file_unavailable');
  await rejects(readTaskFiles([path('link.txt')]), 'file_unavailable');
});

test('path shape and existing count, type, empty and size limits', async () => {
  for (const value of [null, ['relative.txt'], ['https://example.com/a.txt'], ['/a\0.txt'], [3]]) await rejects(readTaskFiles(value), 'file_unavailable');
  await rejects(readTaskFiles(Array(FILE_LIMITS.files + 1).fill(path('missing.txt'))), 'too_many');
  await fs.writeFile(path('file.exe'), 'x');
  await fs.writeFile(path('empty.txt'), '');
  await fs.writeFile(path('large.txt'), Buffer.alloc(FILE_LIMITS.text + 1));
  await rejects(readTaskFiles([path('file.exe')]), 'unsupported');
  await rejects(readTaskFiles([path('empty.txt')]), 'empty');
  await rejects(readTaskFiles([path('large.txt')]), 'too_large');
});

test('existing PDF/image size and total budget, leaving content validation to staging', async () => {
  await fs.writeFile(path('one.pdf'), Buffer.alloc(FILE_LIMITS.pdf));
  await fs.writeFile(path('two.png'), Buffer.alloc(FILE_LIMITS.image));
  await fs.writeFile(path('third.txt'), 'x');
  const result = await readTaskFiles([path('one.pdf'), path('two.png')]);
  assert.equal(result.reduce((n, f) => n + f.bytes.length, 0), FILE_LIMITS.totalBytes);
  await rejects(readTaskFiles([path('one.pdf'), path('two.png'), path('third.txt')]), 'total_too_large');
});

test('pre-cancel and deadline reject with fixed errors before open', async () => {
  const spy = mock.method(fs, 'open', () => { throw new Error('must not open'); });
  try {
    await rejects(readTaskFiles([path('hello world.txt')], { signal: AbortSignal.abort() }), 'file_cancelled');
    await rejects(readTaskFiles([], { deadline: Date.now() - 1 }), 'file_timeout');
    assert.equal(spy.mock.callCount(), 0);
  } finally { spy.mock.restore(); }
});

// Deterministic same-fd async boundaries, with no production injection API.
async function simulated({ onRead = () => {}, changed = false, readError = false }, run) {
  let closes = 0, reads = 0, stats = 0;
  const initial = { dev: 1n, ino: 2n, size: 1n, mtimeNs: 3n, ctimeNs: 4n, isDirectory: () => false, isFile: () => true };
  const spy = mock.method(fs, 'open', async (_path, flags) => {
    assert.equal(flags, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return {
      stat: async () => ({ ...initial, mtimeNs: changed && stats++ ? 9n : 3n }),
      read: async buffer => { reads++; onRead(); if (readError) throw new Error('SECRET /private/path'); buffer[0] = 120; return { bytesRead: reads === 1 ? 1 : 0 }; },
      close: async () => { closes++; },
    };
  });
  try { await run(); } finally { spy.mock.restore(); assert.equal(closes, 1); }
  return reads;
}

test('mid-read cancellation closes once without another read', async () => {
  const controller = new AbortController();
  const reads = await simulated({ onRead: () => controller.abort() }, () => rejects(readTaskFiles(['/selected.txt'], { signal: controller.signal }), 'file_cancelled'));
  assert.equal(reads, 1);
});

test('deadline at async read boundary closes once', async () => {
  const clock = mock.method(Date, 'now', () => 1);
  try {
    await simulated({ onRead: () => clock.mock.mockImplementation(() => 3) }, () => rejects(readTaskFiles(['/selected.txt'], { deadline: 2 }), 'file_timeout'));
  } finally { clock.mock.restore(); }
});

test('same-fd modification and raw I/O errors reject without paths or cause', async () => {
  await simulated({ changed: true }, () => rejects(readTaskFiles(['/selected.txt']), 'file_changed'));
  await simulated({ readError: true }, () => rejects(readTaskFiles(['/selected.txt']), 'file_unavailable'));
});
