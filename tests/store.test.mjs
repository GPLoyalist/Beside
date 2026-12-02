import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../src/store.mjs';

test('restart restores Unicode history and marks an unfinished run interrupted', () => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-conversation-'));
  let store = new SessionStore(directory);
  const session = store.create({ provider: 'local', id: 'test-model' });
  store.append(session.id, { role: 'user', content: '페이지를 읽어줘', timestamp: 1 });
  store.append(session.id, { role: 'assistant', content: [{ type: 'text', text: '읽는 중…' }], timestamp: 2 });
  store.update(session.id, { status: 'running', title: '페이지 읽기' });
  store.close();
  store = new SessionStore(directory);
  assert.equal(store.get(session.id).status, 'interrupted');
  assert.equal(store.get(session.id).title, '페이지 읽기');
  assert.equal(store.messages(session.id).length, 2);
  assert.equal(store.messages(session.id)[0].content, '페이지를 읽어줘');
  assert.equal(store.list().length, 1);
  assert.throws(() => store.messages('../../outside'));
  store.close();
});

test('an incomplete final record is surfaced instead of silently losing conversation data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-conversation-'));
  const store = new SessionStore(directory);
  const session = store.create({ provider: 'local', id: 'test-model' });
  store.append(session.id, { role: 'user', content: 'saved' });
  appendFileSync(store.transcriptPath(session.id), '{"role":');
  assert.throws(() => store.messages(session.id), /Incomplete transcript/);
  store.close();
});

test('recent cards use bounded visible text and exclude thought/tool payloads', () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-preview-')));
  const session = store.create({provider:'local',id:'fixture'});
  store.append(session.id, {role:'user',content:'처음 질문'});
  store.append(session.id, {role:'assistant',content:[{type:'thinking',thinking:'HIDDEN_THOUGHT'}, {type:'text',text:'실제 답변 '.repeat(100)}]});
  store.append(session.id, {role:'toolResult',content:'PRIVATE_TOOL_ARGUMENTS'});
  assert.equal(store.list()[0].preview.length, 320);
  assert.ok(store.list()[0].preview.startsWith('실제 답변'));
  store.append(session.id, {role:'assistant',errorMessage:'RAW_PROVIDER_ERROR',content:'RAW_PROVIDER_ERROR'});
  assert.ok(!store.list()[0].preview.includes('RAW_'));
  store.append(session.id, {role:'assistant',content:'갱신된 답변'});
  assert.equal(store.list()[0].preview, '갱신된 답변');
  store.append(session.id, {role:'toolResult',content:'x'.repeat(100000)});
  assert.equal(store.list()[0].preview, '');
  store.close();
});

test('recent cards show answer text without Markdown syntax', () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-preview-markdown-')));
  const session = store.create({provider:'local',id:'fixture'});
  store.append(session.id, {role:'assistant',content:'### 연결 방식 비교\n**필요한 방식**을 고르세요.\n\n| 항목 | 구독 |\n| --- | --- |\n| 모델 | `계정` |\n\n- [검사용 문서](https://example.test/doc)\n```js\nrun();\n```'});
  assert.equal(store.list()[0].preview, '연결 방식 비교 필요한 방식을 고르세요. 항목 구독 모델 계정 검사용 문서 run();');
  store.close();
});

test('an edit rewrites the transcript once per revision, archives the old one and survives restart', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readdirSync, readFileSync, statSync, writeFileSync } = await import('node:fs');
  const directory = mkdtempSync(join(tmpdir(), 'beside-rewrite-'));
  // A store created before revisions existed opens and keeps its conversations.
  const legacy = new DatabaseSync(join(directory, 'sessions.sqlite'));
  legacy.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO sessions VALUES ('0123abcd-0000-4000-8000-0123456789ab', '예전 대화', '{"provider":"test","id":"m"}', 'idle', 1, 1);`);
  legacy.close();
  let store = new SessionStore(directory);
  const id = '0123abcd-0000-4000-8000-0123456789ab';
  assert.equal(store.get(id).revision, 0);
  assert.equal(store.create({ provider: 'test', id: 'm' }).revision, 0);
  const records = [{ role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }] },
    { role: 'user', content: '둘째 질문' }, { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }] }];
  for (const record of records) store.append(id, record);
  const before = readFileSync(store.transcriptPath(id), 'utf8');
  const originalPath = store.transcriptPath(id);
  assert.throws(() => store.rewrite(id, { revision: 1, keep: 2, message: { role: 'user', content: 'x' } }), error => error.code === 'stale_revision');
  assert.throws(() => store.rewrite(id, { revision: 0, keep: 9, message: { role: 'user', content: 'x' } }), /position/);
  const edited = { role: 'user', content: [{ type: 'text', text: '고친 둘째 질문' }], timestamp: 5 };
  assert.equal(store.rewrite(id, { revision: 0, keep: 2, message: edited }).revision, 1);
  assert.deepEqual(store.messages(id), [...records.slice(0, 2), edited]);
  assert.equal(readFileSync(originalPath, 'utf8'), before);
  assert.throws(() => store.rewrite(id, { revision: 0, keep: 0, message: edited }), error => error.code === 'stale_revision');
  // The replaced transcript is kept byte for byte, privately.
  const history = join(directory, id + '.history'), archived = readdirSync(history);
  assert.equal(archived.length, 1); assert.match(archived[0], /^000000-\d+-[a-f0-9]{8}\.jsonl$/);
  assert.equal(readFileSync(join(history, archived[0]), 'utf8'), before);
  assert.equal(statSync(history).mode & 0o777, 0o700); assert.equal(statSync(join(history, archived[0])).mode & 0o777, 0o600);
  assert.ok(!readdirSync(directory).some(name => name.endsWith('.next')));
  store.close();
  store = new SessionStore(directory);
  assert.equal(store.get(id).revision, 1); assert.equal(store.messages(id).at(-1).content[0].text, '고친 둘째 질문');
  // An incomplete record is never silently dropped by a rewrite.
  appendFileSync(store.transcriptPath(id), '{"role":"assistant"');
  assert.throws(() => store.rewrite(id, { revision: 1, keep: 0, message: edited }), /Incomplete/);
  store.close();
});

test('a failed revision commit leaves the active transcript and revision together', () => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-edit-commit-'));
  let store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'fixture' });
  store.append(id, { role: 'user', content: 'ORIGINAL' });
  store.db.exec("CREATE TRIGGER reject_revision BEFORE UPDATE OF revision ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic database failure'); END");
  assert.throws(() => store.rewrite(id, { revision: 0, keep: 0, message: { role: 'user', content: 'REPLACED' } }), /synthetic database failure/);
  assert.equal(store.messages(id)[0].content, 'ORIGINAL');
  assert.equal(store.get(id).revision, 0);
  store.close(); store = new SessionStore(directory);
  assert.equal(store.messages(id)[0].content, 'ORIGINAL');
  assert.equal(store.get(id).revision, 0);
  store.db.exec('DROP TRIGGER reject_revision');
  store.rewrite(id, { revision: 0, keep: 0, message: { role: 'user', content: 'RETRY' } });
  assert.equal(store.messages(id)[0].content, 'RETRY');
  assert.equal(store.get(id).revision, 1);
  store.close();
});

test('atomic context records leave the old transcript intact when publication fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-summary-commit-'));
  let store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'fixture' });
  const original = { role: 'user', content: 'ORIGINAL' };
  store.append(id, original);
  const originalPath = store.transcriptPath(id);
  const record = { role: 'compaction', summary: 'SUMMARY', firstKept: 2 };
  store.db.exec("CREATE TRIGGER reject_context BEFORE UPDATE OF transcript ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic commit failure'); END");
  assert.throws(() => store.append(id, record, { atomic: true }), /synthetic commit failure/);
  assert.equal(store.transcriptPath(id), originalPath); assert.deepEqual(store.messages(id), [original]);
  store.close(); store = new SessionStore(directory);
  assert.deepEqual(store.messages(id), [original]);
  store.db.exec('DROP TRIGGER reject_context');
  store.append(id, record, { atomic: true });
  assert.notEqual(store.transcriptPath(id), originalPath);
  assert.deepEqual(store.messages(id), [original, record]); assert.equal(store.get(id).revision, 0);
  store.close();
});

test('a branch copies the active history up to its answer, the files it names, and nothing after', async () => {
  const { readdirSync, readFileSync, statSync, existsSync } = await import('node:fs');
  const directory = mkdtempSync(join(tmpdir(), 'beside-branch-store-'));
  let store = new SessionStore(directory);
  const source = store.create({ provider: 'test', id: 'm' });
  const early = { id: 'a'.repeat(32), kind: 'text', name: 'early.md', mimeType: 'text/markdown', chars: 5 };
  const late = { id: 'b'.repeat(32), kind: 'image', name: 'late.png', mimeType: 'image/png' };
  const records = [{ role: 'user', content: '첫 질문', files: [early] }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: 'LATER_QUESTION', files: [late] }, { role: 'assistant', content: [{ type: 'text', text: 'LATER_ANSWER' }], stopReason: 'stop' }];
  for (const record of records) store.append(source.id, record);
  store.saveFiles(source.id, [{ ...early, text: 'EARLY' }, { ...late, bytes: Buffer.from('89504e47', 'hex') }]);
  // Branch the edited history, not the stale original file.
  store.rewrite(source.id, { revision: 0, keep: 0, message: { role: 'user', content: '고친 첫 질문', files: [early] } });
  store.append(source.id, records[1]); store.append(source.id, records[2]); store.append(source.id, records[3]);
  const before = readFileSync(store.transcriptPath(source.id), 'utf8');
  assert.throws(() => store.branch(source.id, { revision: 0, index: 1 }), error => error.code === 'stale_revision');
  assert.throws(() => store.branch(source.id, { revision: 1, index: 4 }), /position/);
  const branch = store.branch(source.id, { revision: 1, index: 1 });
  assert.deepEqual(branch.parent, { id: source.id, revision: 1, index: 1 });
  assert.deepEqual([branch.title, branch.model, branch.revision], [source.title, source.model, 0]);
  const copied = store.messages(branch.id);
  assert.deepEqual(copied.slice(0, 2), [{ role: 'user', content: '고친 첫 질문', files: [early] }, records[1]]);
  assert.deepEqual([copied.length, copied[2].role, copied[2].parent], [3, 'branch', { id: source.id, title: source.title }]);
  assert.ok(!JSON.stringify(copied).includes('LATER_'));
  // Byte-for-byte prefix of the active generation.
  assert.ok(readFileSync(store.transcriptPath(branch.id), 'utf8').startsWith(before.split('\n').slice(0, 2).join('\n') + '\n'));
  assert.equal(store.readFile(branch.id, early).text, 'EARLY');
  assert.deepEqual(readdirSync(store.fileDirectory(branch.id)), [early.id + '.txt']);
  assert.equal(statSync(store.fileDirectory(branch.id)).mode & 0o777, 0o700);
  assert.equal(statSync(join(store.fileDirectory(branch.id), early.id + '.txt')).mode & 0o777, 0o600);
  // The source is untouched.
  assert.equal(readFileSync(store.transcriptPath(source.id), 'utf8'), before);
  assert.equal(store.get(source.id).parent, null);
  assert.ok(store.hasFile(source.id, early) && store.hasFile(source.id, late));
  // A failure before the conversation is published leaves nothing behind.
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => { if (sql.startsWith('INSERT INTO sessions') && sql.includes('parent')) throw new Error('disk full'); return prepare(sql); };
  const listed = store.list().length, files = readdirSync(directory).length;
  assert.throws(() => store.branch(source.id, { revision: 1, index: 1 }), /disk full/);
  store.db.prepare = prepare;
  assert.equal(store.list().length, listed); assert.equal(readdirSync(directory).length, files);
  store.close();
  // After a restart the branch, its relation and its files are all there.
  store = new SessionStore(directory);
  assert.deepEqual(store.get(branch.id).parent, { id: source.id, revision: 1, index: 1 });
  assert.equal(store.messages(branch.id).length, 3); assert.equal(store.readFile(branch.id, early).text, 'EARLY');
  assert.ok(!existsSync(join(store.fileDirectory(branch.id), late.id)));
  store.close();
});

test('a failed branch transcript fsync leaves no unpublished transcript and preserves its source', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const directory = mkdtempSync(join(tmpdir(), 'beside-branch-fsync-'));
  const store = new SessionStore(directory), source = store.create({ provider: 'test', id: 'm' });
  store.append(source.id, { role: 'assistant', content: 'original' });
  const before = fs.readdirSync(directory).sort(), original = fs.fsyncSync;
  try {
    fs.fsyncSync = () => { throw new Error('synthetic fsync failure'); }; syncBuiltinESMExports();
    assert.throws(() => store.branch(source.id, { revision: 0, index: 0 }), /synthetic fsync failure/);
  } finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  assert.deepEqual(fs.readdirSync(directory).sort(), before);
  assert.equal(store.list().length, 1); assert.equal(store.messages(source.id)[0].content, 'original');
  store.close();
});

test('a conversation keeps its reasoning level across restart, edits, compaction records and branches', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const directory = mkdtempSync(join(tmpdir(), 'beside-thinking-'));
  // A store from before the choice existed opens; its conversations have none.
  const legacy = new DatabaseSync(join(directory, 'sessions.sqlite'));
  legacy.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO sessions VALUES ('0123abcd-0000-4000-8000-0123456789ab', '예전 대화', '{"provider":"test","id":"m"}', 'idle', 1, 1);`);
  legacy.close();
  let store = new SessionStore(directory);
  assert.equal(store.get('0123abcd-0000-4000-8000-0123456789ab').thinkingLevel, null);
  assert.equal(store.create({ provider: 'test', id: 'm' }).thinkingLevel, null);
  assert.throws(() => store.create({ provider: 'test', id: 'm' }, '대화', { thinkingLevel: 'extreme' }), /Invalid reasoning level/);
  const session = store.create({ provider: 'test', id: 'm' }, '추론 대화', { thinkingLevel: 'high' });
  assert.equal(session.thinkingLevel, 'high');
  // A settings change is not activity: the list order and updated time stay.
  const before = store.list().map(item => item.id), updated = store.get(session.id).updatedAt;
  store.setThinkingLevel('0123abcd-0000-4000-8000-0123456789ab', 'low');
  assert.deepEqual(store.list().map(item => item.id), before);
  assert.equal(store.get(session.id).updatedAt, updated);
  assert.throws(() => store.setThinkingLevel(session.id, 'turbo'), /Invalid reasoning level/);
  assert.throws(() => store.setThinkingLevel('ffffffff-0000-4000-8000-0123456789ab', 'low'), /not found/);
  // The model stays pinned while the level changes.
  assert.deepEqual(store.setThinkingLevel(session.id, 'medium').model, { provider: 'test', id: 'm' });
  for (const record of [{ role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: '둘째 질문' }, { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' }]) store.append(session.id, record);
  store.rewrite(session.id, { revision: 0, keep: 2, message: { role: 'user', content: '고친 질문' } });
  store.append(session.id, { role: 'compaction', summary: '요약', firstKept: 2 }, { atomic: true });
  assert.equal(store.get(session.id).thinkingLevel, 'medium');
  // A branch takes the level with the model; each changes on its own afterwards.
  const branch = store.branch(session.id, { revision: 1, index: 1 });
  assert.deepEqual([branch.thinkingLevel, branch.model], ['medium', { provider: 'test', id: 'm' }]);
  store.setThinkingLevel(branch.id, 'xhigh');
  assert.equal(store.get(session.id).thinkingLevel, 'medium');
  // The new-conversation default is kept apart from every conversation's own level.
  assert.equal(store.thinkingDefault(), null);
  assert.throws(() => store.setThinkingDefault('turbo'), /Invalid reasoning level/);
  assert.equal(store.thinkingDefault(), null);
  assert.equal(store.setThinkingDefault('low'), 'low');
  assert.deepEqual([store.get(session.id).thinkingLevel, store.get(branch.id).thinkingLevel], ['medium', 'xhigh']);
  store.close();
  store = new SessionStore(directory);
  assert.deepEqual([store.get(session.id).thinkingLevel, store.get(branch.id).thinkingLevel, store.get('0123abcd-0000-4000-8000-0123456789ab').thinkingLevel],
    ['medium', 'xhigh', 'low']);
  assert.equal(store.thinkingDefault(), 'low');
  // A value that is not a level reads as none chosen.
  store.setPreference('thinking-default', 'turbo');
  assert.equal(store.thinkingDefault(), null);
  store.close();
});
