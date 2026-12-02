import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAiReadAdapter } from '../src/control/ai-read.mjs';
import { AI_READ_COMMANDS, AI_READ_LIMITS as L } from '../src/control/ai-read-contract.mjs';
import { ControlError, errorBody } from '../src/control/protocol.mjs';
import { validate } from '../src/control/registry.mjs';
import { ModelRuntime } from '../src/runtime.mjs';
import { SessionStore } from '../src/store.mjs';
import { ACCOUNT, MODEL, QUESTION, SECRET, answer, createReadFixture, createOfflineReadFixture, digestStore, mockRuntime, panelConnection } from './control-ai-read-fixture.mjs';

const wire = (method, result) => assert.equal(validate(AI_READ_COMMANDS.find(entry => entry.method === method).wireResult,
  { instanceId: 'a'.repeat(24), ...result }), null);
const reject = (code, reason) => error => {
  assert.ok(error instanceof ControlError);
  assert.equal(error.code, code);
  assert.equal(error.details?.reason, reason);
  assert.ok(!JSON.stringify(errorBody(error)).includes(SECRET));
  return true;
};
const noSecret = value => assert.ok(!JSON.stringify(value).includes(SECRET));

test('AI read registry candidates are strict instance reads with no retained result', () => {
  assert.deepEqual(AI_READ_COMMANDS.map(entry => entry.name), ['connections.list', 'models.defaults', 'session.list', 'session.show', 'session.search', 'models.list', 'accounts.status']);
  for (const entry of AI_READ_COMMANDS) {
    assert.equal(entry.scope, 'instance');
    assert.equal(entry.effect, 'none');
    assert.equal(entry.replay, false);
    assert.equal(entry.idempotent, true);
    assert.equal(entry.wireResult.additionalProperties, false);
    assert.equal(entry.cliResult, entry.wireResult);
  }
});

test('session list pages in stable tie order and uses the panel card preview', async t => {
  const seed = directory => {
    const store = new SessionStore(directory);
    try {
      const rows = ['같은 시간 A', '같은 시간 B', '같은 시간 C'].map(title => store.create(MODEL, title));
      for (const row of rows) store.append(row.id, answer('**답변** [링크](https://example.invalid/HIDDEN)'));
      store.db.prepare('UPDATE sessions SET updated_at=100').run();
      return { expected: store.ordered().map(row => row.id), previews: Object.fromEntries(store.list().map(row => [row.id, row.preview])) };
    } finally { store.close(); }
  };
  const f = createReadFixture(t, { seed });
  await f.app.listen(0);
  const first = await f.run('session.list', { limit: 2 });
  const rest = await f.run('session.list', { limit: 2, after: first.next });
  const ascending = await f.run('session.list', { order: 'asc' });
  [first, rest, ascending].forEach(result => wire('session.list', result));
  assert.deepEqual([...first.items, ...rest.items].map(item => item.id), f.expected);
  assert.deepEqual(ascending.items.map(item => item.id), f.expected.toReversed());
  assert.equal(first.truncated, true);
  assert.equal(rest.truncated, false);
  assert.equal(rest.next, null);
  for (const item of ascending.items) assert.equal(item.preview, f.previews[item.id]);
  noSecret(ascending);
  assert.equal(f.calls.createAgent, 0);
});

test('session show projects panel-visible text, transcript indexes and revision, with no cold-session writes', async t => {
  const f = createReadFixture(t);
  await f.app.listen(0);
  const prior = digestStore(f.directory);
  const first = await f.run('session.show', { id: f.cold.id, limit: 2 });
  const rest = await f.run('session.show', { id: f.cold.id, revision: first.session.revision, after: first.next });
  const blank = await f.run('session.show', { id: f.empty.id });
  for (const result of [first, rest, blank]) { wire('session.show', result); noSecret(result); }
  assert.deepEqual(first.messages.map(entry => [entry.index, entry.text]), [[0, QUESTION], [1, '첫 문단 굵은 답변\n두 번째 문단 표시 링크\n  들여쓰기\n    보존']]);
  assert.equal(first.messages[0].attachmentCount, 2);
  assert.equal(first.live.held, 'restart');
  assert.equal(first.live.pendingCount, 1);
  assert.equal(first.live.partial, null);
  assert.ok(first.truncated);
  assert.deepEqual(rest.messages.map(entry => [entry.index, entry.state]), [[4, 'recorded'], [5, 'errored']]);
  assert.equal(rest.next, null);
  assert.deepEqual(blank.messages, []);
  assert.equal(blank.truncated, false);
  assert.equal(f.calls.createAgent, 0);
  assert.equal(f.calls.prompt, 0);
  assert.equal(f.calls.snapshot, 0);
  assert.deepEqual(digestStore(f.directory), prior);
});

test('session show rejects absent IDs, stale revisions and stale continuation across edits', async t => {
  const f = createReadFixture(t);
  const second = createReadFixture(t);
  await f.app.listen(0);
  await second.app.listen(0);
  await assert.rejects(second.run('session.show', { id: f.cold.id }), reject('refused', 'session_not_found'));
  await assert.rejects(f.run('session.show', { id: f.edited.id, revision: 0 }), reject('stale_reference', 'stale_revision'));
  const edited = await f.run('session.show', { id: f.edited.id, revision: 1 });
  assert.equal(edited.session.revision, 1);
  assert.equal(edited.messages[0].text, '수정된 질문');
  assert.equal(f.calls.createAgent + second.calls.createAgent, 0);
  await assert.rejects(f.run('session.show', { id: f.edited.id, revision: 1, after: 1 }), reject('invalid_params'));
});

test('session show observes a panel-started run without dispatching or modifying it', { timeout: 5000 }, async t => {
  const f = createReadFixture(t);
  const panel = panelConnection(t, await f.app.listen(0), f.live.id);
  const snapshot = await panel.snapshot;
  assert.equal(snapshot.partial, null);
  const entered = panel.wait(packet => packet.event?.type === 'tool_progress');
  panel.send({ type: 'prompt', text: '합성 실행 질문' });
  await entered;
  const prior = digestStore(f.directory);
  const during = await f.run('session.show', { id: f.live.id });
  wire('session.show', during);
  assert.equal(during.session.status, 'running');
  assert.equal(during.messages.length, 1);
  assert.equal(during.live.partial.text, '진행 중인 답변');
  assert.equal(during.live.toolRunning, true);
  assert.equal(during.live.activeModel.id, MODEL.id);
  noSecret(during);
  assert.deepEqual(digestStore(f.directory), prior);
  assert.equal(f.calls.createAgent, 1);
  assert.equal(f.calls.prompt, 1);

  const ended = panel.wait(packet => packet.event?.type === 'run_end');
  f.finish();
  await ended;
  const after = await f.run('session.show', { id: f.live.id });
  assert.equal(after.session.status, 'idle');
  assert.equal(after.live.partial, null);
  assert.equal(after.live.activeModel, null);
  assert.equal(after.messages.at(-1).text, '완료한 답변');
});

test('session search matches GUI search for Korean composition, branches, compaction and Markdown', async t => {
  const f = createReadFixture(t);
  const { origin, token } = await f.app.listen(0);
  const prior = digestStore(f.directory);
  for (const query of ['  ' + '한글자료'.normalize('NFD') + '  ', '굵은 답변 두 번째 문단 표시 링크', '요약 뒤의 질문', '수정된 질문', '합성 대화']) {
    const result = await f.run('session.search', { query });
    const gui = await (await fetch(`${origin}/api/search?${new URLSearchParams({ q: query })}`, { headers: { Authorization: `Bearer ${token}` } })).json();
    wire('session.search', result);
    noSecret(result);
    assert.equal(result.next, gui.next);
    assert.deepEqual(result.items.map(item => [item.id, item.count, item.matches.map(({ truncated, ...match }) => match)]),
      gui.items.map(item => [item.id, item.count, item.matches]));
    if (query.includes('굵은')) assert.deepEqual(new Set(result.items.map(item => item.id)), new Set([f.cold.id, f.branch.id]));
  }
  for (const query of [`${SECRET}_TOOL`, `${SECRET}_SUMMARY`, `${SECRET}_THINKING`, `${SECRET}_ENCRYPTED`, 'ARCHIVED_EDIT_ONLY', 'HIDDEN_LINK_TARGET']) {
    assert.deepEqual((await f.run('session.search', { query })).items, []);
  }
  assert.equal(f.calls.createAgent, 0);
  assert.equal(f.calls.snapshot, 0);
  assert.deepEqual(digestStore(f.directory), prior);
});

test('search advances across an empty bounded scan and returns the exact last-read position', async t => {
  const seed = directory => {
    const store = new SessionStore(directory);
    try {
      const hit = store.create(MODEL, 'match needle');
      store.db.prepare('UPDATE sessions SET updated_at=1 WHERE id=?').run(hit.id);
      for (let index = 0; index < L.searchScan + 5; index++) store.create(MODEL, '다른 대화');
      return { hit };
    } finally { store.close(); }
  };
  const f = createReadFixture(t, { seed });
  await f.app.listen(0);
  const first = await f.run('session.search', { query: 'needle' });
  assert.deepEqual(first.items, []);
  assert.ok(first.next);
  assert.equal(first.truncated, true);
  let next = first.next;
  const hits = [];
  for (let page = 0; next && page <= L.searchScan + 5; page++) {
    const result = await f.run('session.search', { query: 'needle', after: next });
    assert.notEqual(result.next, next);
    next = result.next;
    hits.push(...result.items);
  }
  assert.equal(next, null);
  assert.deepEqual(hits.map(item => [item.id, item.count, item.titleMatch.match]), [[f.hit.id, 0, 'needle']]);
});

test('search detects a rewrite during its cooperative wait', async t => {
  const f = createReadFixture(t);
  await f.app.listen(0);
  const writer = new SessionStore(f.directory);
  t.after(() => writer.close());
  // Ascending order and a unique timestamp make the edited row the first one read.
  writer.db.prepare('UPDATE sessions SET updated_at=1 WHERE id=?').run(f.cold.id);
  const reading = f.run('session.search', { query: '한글자료', order: 'asc' });
  writer.rewrite(f.cold.id, { revision: 0, keep: 0, message: { role: 'user', content: '이미 바뀐 합성 대화' } });
  await assert.rejects(reading, reject('stale_reference', 'stale_revision'));
});

test('show caps escaped JSON bytes and keeps loss and continuation explicit', async t => {
  const body = '\u0001'.repeat(L.text - 1) + '😀suffix';
  const seed = directory => {
    const store = new SessionStore(directory);
    try {
      const huge = store.create(MODEL, '긴 대화');
      for (let i = 0; i < 8; i++) store.append(huge.id, { role: 'user', content: body });
      return { huge };
    } finally { store.close(); }
  };
  const f = createReadFixture(t, { seed });
  await f.app.listen(0);
  const indexes = [];
  let after;
  do {
    const page = await f.run('session.show', { id: f.huge.id, revision: 0, ...(after === undefined ? {} : { after }) });
    assert.ok(page.messages.length > 0 && page.messages.length < 8);
    assert.ok(page.truncated);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= L.responseBytes);
    for (const item of page.messages) {
      assert.ok(item.text.isWellFormed() && item.textTruncated);
      assert.equal(item.text, body.slice(0, L.text - 1));
      indexes.push(item.index);
    }
    after = page.next;
  } while (after !== null && indexes.length < 8);
  assert.deepEqual(indexes, Array.from({ length: 8 }, (_, i) => i));
  assert.equal(after, null);
});

test('read limits and encoding distinguish a large file, invalid UTF-8 and invalid JSON', async t => {
  const f = createOfflineReadFixture(t);
  const skipped = async reason => {
    const result = await f.run('session.search', { query: 'x' });
    assert.deepEqual(result.skipped, [{ id: f.empty.id, reason }]);
    assert.equal(result.partial, true);
    assert.equal(result.truncated, true);
    wire('session.search', result);
  };
  const path = join(f.directory, `${f.empty.id}.jsonl`);
  appendFileSync(path, Buffer.from([0xff, 10]));
  await assert.rejects(f.run('session.show', { id: f.empty.id }), reject('refused', 'invalid_encoding'));
  await skipped('invalid_encoding');
  await assert.rejects(f.run('session.list'), reject('refused', 'invalid_encoding'));
  truncateSync(path, 0);
  appendFileSync(path, '{malformed}\n');
  await assert.rejects(f.run('session.show', { id: f.empty.id }), reject('refused', 'invalid_transcript'));
  await skipped('invalid_transcript');
  truncateSync(path, L.transcriptBytes + 1);
  await assert.rejects(f.run('session.show', { id: f.empty.id }), reject('refused', 'read_limit'));
  await skipped('read_limit');
  assert.ok((await f.run('session.list')).items.some(item => item.id === f.empty.id));
});

test('empty stores return empty pages and an active transcript cannot silently disappear or become a link', async t => {
  const blank = createOfflineReadFixture(t, { seed: () => {} });
  assert.deepEqual(await blank.run('session.list'), { items: [], next: null, truncated: false });
  assert.deepEqual(await blank.run('session.search', { query: '없는 자료' }), { items: [], skipped: [], partial: false, next: null, truncated: false });

  const f = createOfflineReadFixture(t);
  const writer = new SessionStore(f.directory);
  let path;
  try { path = writer.transcriptPath(f.edited.id); } finally { writer.close(); }
  renameSync(path, path + '.fixture');
  await assert.rejects(f.run('session.show', { id: f.edited.id }), reject('refused', 'invalid_transcript'));
  symlinkSync(path + '.fixture', path);
  await assert.rejects(f.run('session.show', { id: f.edited.id }), reject('refused', 'invalid_transcript'));
  const result = await f.run('session.search', { query: '수정된' });
  assert.deepEqual(result.skipped, [{ id: f.edited.id, reason: 'invalid_transcript' }]);
  assert.equal(result.partial, true);
  wire('session.search', result);
});

test('strict parameters reject paths, profile overrides, bad IDs and bad continuation without echo', async t => {
  const f = createReadFixture(t);
  await f.app.listen(0);
  for (const [method, params] of [
    ['session.show', { id: `../${SECRET}` }], ['session.show', { id: `${f.cold.id}\n` }],
    ['session.show', { id: f.cold.id, after: 0 }], ['session.show', { id: f.cold.id, revision: -1 }],
    ['session.list', { path: `/private/${SECRET}` }], ['session.list', { limit: 31 }], ['session.list', { after: `9999999999999999:${ACCOUNT}` }],
    ['session.search', { query: '가'.repeat(201) }], ['session.search', { query: '   ' }], ['session.search', { query: '\ud800' }],
    ['session.search', { query: '자료', profile: ACCOUNT }], ['models.list', { offset: -1 }], ['accounts.status', { [SECRET]: true }],
  ]) await assert.rejects(f.run(method, params), reject('invalid_params'));
  const nfd = '가'.repeat(200).normalize('NFD');
  assert.ok((await f.run('session.search', { query: '   ' + nfd + ' ' })).items.length === 0);
});

test('models and accounts read catalog and memory state only, including stale or unloaded subscription models', async t => {
  const f = createReadFixture(t);
  await f.app.listen(0);
  const prior = digestStore(f.directory);
  const first = await f.run('models.list', { limit: 2 });
  const rest = await f.run('models.list', { offset: first.nextOffset });
  assert.deepEqual([...first.items, ...rest.items].map(model => [model.id, model.available]),
    [[MODEL.id, true], ['missing-key', false], ['cached', true], [ACCOUNT, true]]);
  assert.equal(first.chatgptCatalog, 'cached');
  assert.ok(first.truncated);
  assert.equal(rest.nextOffset, null);
  wire('models.list', first);
  noSecret(first);
  noSecret(rest);

  const snapshot = await f.run('accounts.status');
  wire('accounts.status', snapshot);
  assert.deepEqual(snapshot, { source: 'memory', freshness: 'unverified', state: 'connected', activeProfileId: ACCOUNT,
    profiles: [{ id: ACCOUNT, displayName: '합성 계정', state: 'connected' }] });
  f.auth.profiles[0].state = f.auth.state = 'reauth_required';
  const stale = await f.run('models.list');
  assert.equal(stale.chatgptCatalog, 'stale');
  assert.equal(stale.items.find(model => model.provider === 'beside-chatgpt').available, false);
  assert.equal((await f.run('accounts.status')).state, 'reauth_required');
  f.runtime.chatgpt.catalogs.clear();
  assert.equal((await f.run('models.list')).chatgptCatalog, 'unloaded');
  f.auth.activeProfileId = null;
  assert.equal((await f.run('models.list')).chatgptCatalog, 'no_active_profile');
  assert.equal(f.calls.init, 1);
  assert.equal(f.calls.createAgent + f.calls.prompt, 0);
  assert.deepEqual(digestStore(f.directory), prior);
});

test('the real runtime builtin catalog projects every page without credentials or fetch', async t => {
  const mock = mockRuntime();
  mock.runtime = new ModelRuntime();
  const f = createReadFixture(t, { mock });
  await f.app.listen(0);
  let offset = 0, count = 0;
  do {
    const page = await f.run('models.list', { offset });
    wire('models.list', page);
    assert.equal(page.chatgptCatalog, 'unavailable');
    assert.ok(page.items.every(row => !row.available));
    count += page.items.length;
    offset = page.nextOffset;
    if (offset === null) assert.equal(count, page.total);
    else assert.equal(offset, count);
  } while (offset !== null);
  assert.ok(count > 100);
  assert.equal((await f.run('accounts.status')).state, 'storage_unavailable');
});

test('startup, shutdown and unexpected source errors have fixed bounded codes', async t => {
  const f = createReadFixture(t);
  await assert.rejects(f.run('models.list'), reject('service_starting'));
  assert.equal(f.calls.catalog + f.calls.snapshot, 0);
  await f.app.listen(0);
  f.runtime.catalog = () => { throw new ControlError('refused', SECRET, { payload: SECRET }); };
  await assert.rejects(f.run('models.list'), reject('internal_error'));
  const closing = f.close();
  await assert.rejects(f.run('accounts.status'), reject('app_stopping'));
  await closing;
  await assert.rejects(f.run('session.list'), reject('app_stopping'));

  const bad = createReadFixture(t);
  bad.runtime.init = async () => { throw new Error(SECRET); };
  await assert.rejects(bad.app.listen(0));
  await assert.rejects(bad.run('session.list'), reject('refused', 'conversation_failed'));
  const missing = createAiReadAdapter(() => ({ state: 'failed', code: SECRET }));
  await assert.rejects(missing('session.list'), reject('refused', 'conversation_failed'));
});

test('abort and absolute deadline are checked before reads and abort interrupts a scan', async t => {
  const f = createReadFixture(t);
  await f.app.listen(0);
  await assert.rejects(f.run('models.list', {}, { signal: AbortSignal.abort(SECRET) }), reject('cancelled'));
  await assert.rejects(f.run('models.list', {}, { deadline: Date.now() - 1 }), reject('wait_timeout'));
  assert.equal(f.calls.catalog, 0);
  const stopped = new AbortController();
  const reading = f.run('session.search', { query: '한글자료' }, { signal: stopped.signal });
  stopped.abort(new Error(SECRET));
  await assert.rejects(reading, reject('cancelled'));
  const stopping = f.run('session.search', { query: '한글자료' });
  void f.close();
  await assert.rejects(stopping, reject('app_stopping'));
  assert.equal(f.calls.createAgent, 0);
});

function seedSearchFailures(kinds) {
  return directory => {
    const store = new SessionStore(directory);
    try {
      const seeded = kinds.map((kind, index) => {
        const row = store.create(MODEL, `합성 행 ${index}`), path = store.transcriptPath(row.id);
        if (kind === 'oversize') writeFileSync(path, JSON.stringify({ role: 'toolResult', content: SECRET + 'x'.repeat(9 * 1024 * 1024) }) + '\n');
        else if (kind === 'lines') writeFileSync(path, JSON.stringify({ role: 'toolResult', content: SECRET }) + '\n' + '{}\n'.repeat(L.transcriptLines));
        else if (kind === 'invalid_transcript') writeFileSync(path, `{invalid:${SECRET}\n`);
        else if (kind === 'invalid_encoding') writeFileSync(path, Buffer.concat([Buffer.from(SECRET), Buffer.from([0xff, 10])]));
        else store.append(row.id, { role: 'user', content: 'needle 한글자료 a+b', private: SECRET });
        store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(index + 1, row.id);
        return { ...store.get(row.id), kind, reason: ['oversize', 'lines'].includes(kind) ? 'read_limit' : kind };
      });
      return { seeded };
    } finally { store.close(); }
  };
}

const searchCursor = row => `${row.updatedAt}:${row.id}`;
const boundedSearch = result => {
  wire('session.search', result);
  assert.ok(result.items.length <= L.sessions && result.skipped.length <= L.searchScan);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) + 128 <= L.responseBytes);
  assert.equal(result.partial, result.skipped.length > 0);
  if (result.partial || result.next) assert.equal(result.truncated, true);
  noSecret(result);
};

test('search skip: oversized, excessive-line, malformed and UTF-8 failures at first, middle and last positions', async t => {
  for (const kind of ['oversize', 'lines', 'invalid_transcript', 'invalid_encoding']) await t.test(kind, async t => {
    const f = createOfflineReadFixture(t, { seed: seedSearchFailures([kind, 'hit', kind, 'hit', kind]) });
    const before = digestStore(f.directory);
    // Freeze the clock only to isolate the result-count continuation from the
    // independently tested wall-clock budget, even on a loaded test host.
    t.mock.method(Date, 'now', () => 1000);
    for (const order of ['asc', 'desc']) {
      const ordered = order === 'asc' ? f.seeded : f.seeded.toReversed();
      const found = [], skipped = [];
      let after;
      for (let index = 0; index < 3; index++) {
        const result = await f.run('session.search', { query: 'needle', order, limit: 1, ...(after ? { after } : {}) });
        boundedSearch(result);
        found.push(...result.items.map(item => item.id));
        skipped.push(...result.skipped);
        assert.equal(result.next, index < 2 ? searchCursor(ordered[index * 2 + 1]) : null);
        assert.equal(result.items.length, index < 2 ? 1 : 0);
        assert.equal(result.partial, true);
        after = result.next;
      }
      assert.deepEqual(found, ordered.filter(row => row.kind === 'hit').map(row => row.id));
      assert.deepEqual(skipped, ordered.filter(row => row.kind !== 'hit').map(({ id, reason }) => ({ id, reason })));
    }
    await assert.rejects(f.run('session.show', { id: f.seeded[0].id }), reject('refused', f.seeded[0].reason));
    assert.deepEqual(digestStore(f.directory), before);
    assert.deepEqual(f.calls, { init: 0, close: 0, catalog: 0, snapshot: 0, canDispatch: 0, createAgent: 0, prompt: 0 });
  });
});

test('search skip: all skipped pages advance by the scan bound without missing or repeating IDs', async t => {
  const kinds = Array.from({ length: L.searchScan + 7 }, (_, i) => i === 0 ? 'oversize' : i % 2 ? 'invalid_encoding' : 'invalid_transcript');
  const f = createOfflineReadFixture(t, { seed: seedSearchFailures(kinds) });
  const before = digestStore(f.directory);
  t.mock.method(Date, 'now', () => 1000);
  const first = await f.run('session.search', { query: 'needle', order: 'asc' });
  boundedSearch(first);
  assert.equal(first.skipped.length, L.searchScan);
  assert.deepEqual(first.items, []);
  assert.equal(first.next, searchCursor(f.seeded[L.searchScan - 1]));
  const last = await f.run('session.search', { query: 'needle', order: 'asc', after: first.next });
  boundedSearch(last);
  assert.deepEqual(last.items, []);
  assert.equal(last.next, null);
  assert.equal(last.partial, true);
  assert.equal(last.truncated, true);
  assert.deepEqual([...first.skipped, ...last.skipped], f.seeded.map(({ id, reason }) => ({ id, reason })));
  assert.deepEqual(digestStore(f.directory), before);
});

test('search skip: partial is page-local and a later healthy page retains NFC literal matching and record indexes', async t => {
  const f = createOfflineReadFixture(t, { seed: seedSearchFailures(['invalid_transcript', 'hit', 'hit']) });
  const first = await f.run('session.search', { query: 'needle', order: 'asc', limit: 1 });
  boundedSearch(first);
  assert.equal(first.partial, true);
  const last = await f.run('session.search', { query: 'needle', order: 'asc', after: first.next });
  boundedSearch(last);
  assert.equal(last.partial, false);
  assert.equal(last.truncated, false);
  assert.equal(last.next, null);
  for (const query of ['  ' + '한글자료'.normalize('NFD') + '  ', 'a+b']) {
    const page = await f.run('session.search', { query, order: 'asc' });
    boundedSearch(page);
    assert.deepEqual(page.items.map(item => [item.id, item.count, item.matches.map(match => [match.index, match.role])]),
      f.seeded.slice(1).map(row => [row.id, 1, [[0, 'user']]]));
  }
});

test('search skip: output bytes include skipped entries and continuation retries only an unreported row', async t => {
  const f = createOfflineReadFixture(t, { seed: seedSearchFailures(Array.from({ length: 40 }, (_, i) => i % 2 ? 'hit' : 'invalid_transcript')) });
  const readSession = f.read.searchSession, padding = '\u0001'.repeat(L.preview);
  f.read.searchSession = (row, pattern, checkpoint) => {
    const hit = readSession(row, pattern, checkpoint);
    const excerpt = { before: padding, match: padding, after: padding };
    return { ...hit, preview: padding, titleMatch: excerpt,
      matches: [0, 1, 2].map(index => ({ index, role: 'user', key: 'synthetic', ...excerpt })) };
  };
  t.mock.method(Date, 'now', () => 1000);
  const found = [], skipped = [];
  let after, pages = 0;
  do {
    const result = await f.run('session.search', { query: 'needle', order: 'asc', ...(after ? { after } : {}) });
    boundedSearch(result);
    assert.ok(result.items.length > 0 && result.items.length < L.sessions);
    found.push(...result.items.map(item => item.id));
    skipped.push(...result.skipped.map(item => item.id));
    if (result.next) {
      const reported = new Set([...result.items, ...result.skipped].map(item => item.id));
      assert.equal(result.next, searchCursor(f.seeded.filter(row => reported.has(row.id)).at(-1)));
    }
    assert.notEqual(result.next, after);
    after = result.next;
    assert.ok(++pages <= 4);
  } while (after);
  assert.ok(pages > 1);
  assert.deepEqual(found, f.seeded.filter(row => row.kind === 'hit').map(row => row.id));
  assert.deepEqual(skipped, f.seeded.filter(row => row.kind !== 'hit').map(row => row.id));
});

test('search skip: elapsed scan budget stops after a skipped row and preserves its continuation', async t => {
  const f = createOfflineReadFixture(t, { seed: seedSearchFailures(['invalid_transcript', 'hit']) });
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const readSession = f.read.searchSession;
  f.read.searchSession = (...args) => { try { return readSession(...args); } finally { clock += L.searchBudget; } };
  const first = await f.run('session.search', { query: 'needle', order: 'asc' });
  boundedSearch(first);
  assert.equal(first.next, searchCursor(f.seeded[0]));
  assert.deepEqual(first.items, []);
  assert.deepEqual(first.skipped, [{ id: f.seeded[0].id, reason: 'invalid_transcript' }]);
  const last = await f.run('session.search', { query: 'needle', order: 'asc', after: first.next });
  boundedSearch(last);
  assert.equal(last.next, null);
  assert.equal(last.items[0].id, f.seeded[1].id);
  assert.equal(last.partial, false);
});

test('search skip: cancel, deadline, lifecycle and skipped-row revision changes after yield still fail the whole read', async t => {
  for (const scenario of ['abort', 'deadline', 'starting', 'failed', 'stopping', 'closed', 'revision']) await t.test(scenario, async t => {
    const f = createOfflineReadFixture(t, { seed: seedSearchFailures(['invalid_transcript', 'hit']) });
    const stopped = new AbortController();
    let clock = 1000;
    t.mock.method(Date, 'now', () => clock);
    const reading = f.run('session.search', { query: 'needle', order: 'asc' }, { signal: stopped.signal, deadline: 2000 });
    let code, reason;
    if (scenario === 'abort') { stopped.abort(SECRET); code = 'cancelled'; }
    else if (scenario === 'deadline') { clock = 2000; code = 'wait_timeout'; }
    else if (scenario === 'revision') {
      const writer = new SessionStore(f.directory);
      try { writer.db.prepare('UPDATE sessions SET revision=revision+1 WHERE id=?').run(f.seeded[0].id); } finally { writer.close(); }
      code = 'stale_reference'; reason = 'stale_revision';
    } else {
      if (scenario === 'stopping' || scenario === 'closed') {
        const closing = f.close();
        if (scenario === 'closed') await closing;
      } else f.read.state = () => scenario;
      code = scenario === 'starting' ? 'service_starting' : scenario === 'failed' ? 'refused' : 'app_stopping';
      if (scenario === 'failed') reason = 'conversation_failed';
    }
    await assert.rejects(reading, reject(code, reason));
  });
});

test('search skip: only known source validation codes are recoverable, not projection or unrelated errors', async t => {
  const f = createOfflineReadFixture(t, { seed: seedSearchFailures(['hit']) });
  for (const error of [new Error(SECRET), Object.assign(new Error(SECRET), { code: 'EIO' }), new ControlError('refused', SECRET, { reason: 'read_limit' })]) {
    f.read.searchSession = () => { throw error; };
    await assert.rejects(f.run('session.search', { query: 'needle' }), reject('internal_error'));
  }
  f.read.searchSession = () => { throw Object.assign(new Error(SECRET), { code: 'stale_revision' }); };
  await assert.rejects(f.run('session.search', { query: 'needle' }), reject('stale_reference', 'stale_revision'));
  f.read.searchSession = () => ({ count: 1, matches: [{ index: 0, role: 'user', key: 'k', before: '', match: '\ud83d', after: '' }] });
  await assert.rejects(f.run('session.search', { query: 'needle' }), reject('refused', 'invalid_encoding'));
  f.read.rows = () => { throw Object.assign(new Error(SECRET), { code: 'read_limit' }); };
  await assert.rejects(f.run('session.search', { query: 'needle' }), reject('refused', 'read_limit'));
});

test('search skip: strict result requires bounded skips, fixed reasons and partial state', () => {
  const schema = AI_READ_COMMANDS.find(entry => entry.method === 'session.search').wireResult;
  const result = { instanceId: 'a'.repeat(24), items: [], skipped: [], partial: false, next: null, truncated: false };
  assert.equal(validate(schema, result), null);
  for (const field of ['skipped', 'partial']) {
    const copy = { ...result }; delete copy[field];
    assert.ok(validate(schema, copy));
  }
  for (const skipped of [[{ id: ACCOUNT, reason: 'EIO' }], [{ id: ACCOUNT, reason: 'read_limit', message: SECRET }],
    [{ id: '../' + SECRET, reason: 'read_limit' }], Array.from({ length: L.searchScan + 1 }, () => ({ id: ACCOUNT, reason: 'read_limit' }))]) {
    assert.ok(validate(schema, { ...result, skipped, partial: true }));
  }
});
