import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../src/store.mjs';
import { AgentSession, SessionError, branchPoint } from '../src/session.mjs';

// A lifecycle double isolates Beside's storage/state boundary. These tests do
// not claim pi/provider or Firefox end-to-end coverage.
function setup(run) {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-')));
  const { id } = store.create({ provider: 'test', id: 'lifecycle-only' });
  let listener;
  const agent = {
    subscribe(fn) { listener = fn; return () => {}; },
    prompt(text) { return run(text, event => listener(event), agent); },
    clearAllQueues() {}, abort() { agent.cancel?.(); },
  };
  const session = new AgentSession(store, id, () => agent);
  return { store, session, agent };
}

test('tool progress reconnects without arguments and clears after a failed run', async () => {
  let release;
  const { store, session } = setup(async (_text, emit) => {
    emit({ type: 'tool_execution_start', toolCallId: 'call-one', toolName: 'read_task_tab', args: { secret: 'PRIVATE_ARGUMENT' } });
    await new Promise(resolve => { release = resolve; });
    throw new Error('tool transport failed');
  });
  const packets = []; session.subscribe(packet => packets.push(packet));
  session.start('question'); await Promise.resolve();
  assert.deepEqual(session.snapshot().activeTool, { id: 'call-one', name: 'read_task_tab' });
  assert.ok(!JSON.stringify(packets).includes('PRIVATE_ARGUMENT'));
  release(); await session.active;
  assert.equal(session.snapshot().activeTool, null);
  assert.equal(store.get(session.id).status, 'errored');
  await session.close(); store.close();
});

test('run ownership rejects overlap; snapshot restores committed history and current partial without duplicate deltas', async () => {
  let release;
  const { store, session } = setup(async (text, emit) => {
    emit({ type: 'message_end', message: { role: 'user', content: text } });
    const message = { role: 'assistant', content: [{ type: 'text', text: '한' }] };
    emit({ type: 'message_update', message, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '한' } });
    await new Promise(resolve => { release = resolve; });
    emit({ type: 'message_end', message: { ...message, stopReason: 'stop' } });
  });
  const packets = [];
  session.subscribe(packet => packets.push(packet));
  session.start('질문');
  assert.throws(() => session.start('겹친 질문'));
  await Promise.resolve();
  const snapshot = session.snapshot();
  assert.equal(snapshot.messages.length, 1);
  assert.equal(snapshot.partial.content[0].text, '한');
  assert.equal(snapshot.session.status, 'running');
  release(); await session.active;
  assert.equal(store.messages(session.id).length, 2);
  assert.equal(store.get(session.id).status, 'idle');
  assert.equal(packets.at(-1).event.type, 'run_end');
  assert.ok(packets.every((packet, index) => packet.seq === index + 1));
  await session.close(); store.close();
});

test('stop waits for provider cancellation and preserves its partial final message', async () => {
  const { store, session } = setup(async (_text, emit, agent) => {
    await new Promise(resolve => { agent.cancel = resolve; });
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stopReason: 'aborted' } });
  });
  session.start('question'); await Promise.resolve();
  session.interrupt();
  assert.throws(() => session.start('too early'));
  await session.active;
  assert.equal(store.get(session.id).status, 'interrupted');
  assert.equal(store.messages(session.id)[0].content[0].text, 'partial');
  await session.close(); store.close();
});

test('stop before prompt starts does not dispatch a provider request', async () => {
  let called = false;
  const { store, session } = setup(async () => { called = true; });
  session.start('question'); session.interrupt(); await session.active;
  assert.equal(called, false);
  assert.equal(store.get(session.id).status, 'interrupted');
  await session.close(); store.close();
});

test('failed durable write does not report a successful run', async () => {
  const { store, session } = setup(async (_text, emit) => {
    emit({ type: 'message_end', message: { role: 'user', content: 'question' } });
  });
  store.append = () => { throw new Error('disk full'); };
  session.start('question'); await session.active;
  assert.equal(store.get(session.id).status, 'errored');
  await session.close(); store.close();
});

test('provider error details are not persisted or broadcast', async () => {
  const sensitive = 'FAKE_KEY_REFLECTED_BY_ERROR_RESPONSE';
  const { store, session } = setup(async (_text, emit) => {
    const message = { role: 'assistant', content: [], stopReason: 'error', errorMessage: sensitive,
      diagnostics: [{ error: { message: sensitive, stack: sensitive }, details: { body: sensitive } }] };
    emit({ type: 'message_start', message });
    assert.ok(!JSON.stringify(session.snapshot()).includes(sensitive));
    emit({ type: 'message_update', message, assistantMessageEvent: { type: 'error' } });
    assert.ok(!JSON.stringify(session.snapshot()).includes(sensitive));
    emit({ type: 'message_end', message });
  });
  const packets = [];
  session.subscribe(packet => packets.push(packet));
  session.start('question'); await session.active;
  assert.equal(store.get(session.id).status, 'errored');
  assert.ok(!JSON.stringify(store.messages(session.id)).includes(sensitive));
  assert.ok(!JSON.stringify(packets).includes(sensitive));
  assert.equal(store.messages(session.id)[0].stopReason, 'error');
  store.append(session.id, { role: 'assistant', content: [], errorMessage: sensitive, diagnostics: [{ details: sensitive }] });
  assert.ok(!JSON.stringify(session.snapshot()).includes(sensitive));
  await session.close(); store.close();
});

test('tabs attached with @ are spent by this conversation and travel as message metadata', async () => {
  const prompts = [];
  const { store, session, agent } = setup(async (message, emit) => {
    prompts.push(message);
    emit({ type: 'message_end', message: typeof message === 'string' ? { role: 'user', content: message } : message });
  });
  const turns = [];
  agent.beginBrowserTurn = async (context, attachments) => {
    turns.push({ context, attachments });
    return attachments ? [{ page: '1', name: 'Example', host: 'example.com', url: 'https://example.com/', available: true }] : null;
  };
  agent.endBrowserTurn = () => {};
  assert.throws(() => session.start('비교', 'window', ['a', 'b', 'c', 'd', 'e', 'f']), /five/);
  assert.throws(() => session.start('비교', 'window', ['../x']), /five/);
  assert.throws(() => session.start('비교', 'window', 'ref'), /five/);
  session.start('@Example 요약', 'window', ['ref-1']); await session.active;
  assert.deepEqual(turns[0], { context: 'window', attachments: { owner: session.id, tabs: ['ref-1'] } });
  assert.equal(prompts[0].content[0].text, '@Example 요약');
  assert.equal(store.messages(session.id)[0].attachments[0].url, 'https://example.com/');
  session.start('plain', 'window'); await session.active;
  assert.deepEqual(turns[1], { context: 'window', attachments: undefined });
  assert.equal(prompts[1], 'plain');
  await session.close(); store.close();
});

test('attached files are claimed at send, stored before the message, and kept staged when stopped first', async () => {
  const { FileStaging } = await import('../src/attachments.mjs');
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-files-')));
  const { id } = store.create({ provider: 'test', id: 'files' });
  const staging = new FileStaging(), prompts = [];
  let images = false, listener;
  const agent = { subscribe(fn) { listener = fn; return () => {}; }, clearAllQueues() {}, abort() {},
    acceptsImages: () => images,
    async prompt(message) { prompts.push(message); listener({ type: 'message_end', message }); } };
  const session = new AgentSession(store, id, () => agent, { files: staging });
  const stage = (name, bytes, context = 'window') => staging.stage({ owner: 'new', context, name, bytes: Buffer.from(bytes) });
  const notes = await stage('notes.txt', 'FILE_BODY'), photo = await stage('a.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  assert.throws(() => session.start('', 'window'), /Enter a message/);
  assert.throws(() => session.start('보기', 'window', undefined, [photo.id]), error => error.code === 'images_unsupported');
  assert.throws(() => session.start('x', 'other-window', undefined, [notes.id]), error => error.code === 'file_unavailable');
  assert.throws(() => session.start('x', 'window', undefined, 'not-a-list'), error => error.code === 'file_unavailable');
  // Stopped before the message is sent: nothing is stored and the file stays staged.
  session.start('요약', 'window', undefined, [notes.id]); session.interrupt(); await session.active;
  assert.equal(prompts.length, 0); assert.ok(staging.files.has(notes.id)); assert.equal(store.readFile(id, notes), null);
  images = true;
  session.start('', 'window', undefined, [notes.id, photo.id]); await session.active;
  assert.deepEqual(prompts[0].content, []);
  assert.deepEqual(prompts[0].files.map(file => [file.name, file.kind]), [['notes.txt', 'text'], ['a.png', 'image']]);
  assert.equal(store.readFile(id, notes).text, 'FILE_BODY');
  assert.ok(!staging.files.has(notes.id) && !staging.files.has(photo.id));
  assert.equal(store.get(id).title, '요약');
  assert.ok(!JSON.stringify(store.messages(id)).includes('FILE_BODY'));
  // The conversation now has history, so a new-conversation draft's file is not its to take.
  const late = await stage('late.txt', 'late');
  assert.throws(() => session.start('x', 'window', undefined, [late.id]), error => error.code === 'file_unavailable');
  await session.close(); store.close();
});

function editFixture(records = []) {
  const directory = mkdtempSync(join(tmpdir(), 'beside-session-edit-'));
  const store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'edit' });
  for (const record of records) store.append(id, record);
  let listener;
  const calls = [];
  const agent = {
    history: null, ready: true, images: true, hold: null,
    subscribe(fn) { listener = fn; return () => {}; }, clearAllQueues() {}, abort() { agent.cancel?.(); },
    acceptsImages: () => agent.images, canDispatch: () => agent.ready,
    replaceHistory(history) { agent.history = history; calls.push('replace'); },
    async continue() {
      calls.push('continue');
      if (agent.hold) await agent.hold;
      listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '새 답변' }], stopReason: 'stop' } });
    },
    async prompt(message) { listener({ type: 'message_end', message: typeof message === 'string' ? { role: 'user', content: message } : message }); },
  };
  const session = new AgentSession(store, id, () => agent);
  const packets = []; session.subscribe(packet => packets.push(packet));
  return { directory, store, id, agent, session, packets, calls };
}
const fileMeta = { id: 'a'.repeat(32), kind: 'text', name: 'notes.md', mimeType: 'text/markdown', size: 4, chars: 4 };
const conversation = [
  { role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
  { role: 'user', content: [{ type: 'text', text: '둘째 @Tab 질문' }], files: [fileMeta],
    attachments: [{ page: '1', name: 'Tab', host: 'a.example', url: 'https://a.example/', available: true }] },
  { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' },
  { role: 'user', content: '셋째 질문' }, { role: 'assistant', content: [{ type: 'text', text: '셋째 답변' }], stopReason: 'stop' },
];

test('editing a middle question continues from the history before it, with its files and without replaying tabs', async () => {
  const { directory, store, id, agent, session, packets, calls } = editFixture(conversation);
  store.saveFiles(id, [{ ...fileMeta, text: 'BODY' }]);
  session.edit({ revision: 0, index: 2, text: '고친 둘째 질문' }, 'window'); await session.active;
  assert.deepEqual(calls, ['replace', 'continue']);
  // The model's context ends at the edited question; the old answer and later turns are gone from it.
  assert.deepEqual(agent.history.map(message => message.role), ['user', 'assistant', 'user']);
  assert.ok(!JSON.stringify(agent.history).includes('둘째 답변') && !JSON.stringify(agent.history).includes('셋째'));
  const edited = agent.history[2];
  assert.deepEqual(edited.content, [{ type: 'text', text: '고친 둘째 질문' }]);
  assert.deepEqual(edited.files, [fileMeta]);
  assert.deepEqual(edited.attachments.map(tab => [tab.name, tab.available, tab.reason]), [['Tab', false, 'edited']]);
  assert.deepEqual(store.messages(id).map(message => message.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(store.messages(id)[3].content[0].text, '새 답변');
  assert.equal(store.get(id).revision, 1);
  const kinds = packets.map(packet => packet.event.type);
  assert.deepEqual(kinds.slice(0, 2), ['run_start', 'revised']);
  assert.equal(packets[1].event.session.revision, 1); assert.equal(packets[1].event.messages.length, 3);
  // The same request again is stale; nothing changes twice.
  assert.throws(() => session.edit({ revision: 0, index: 2, text: '또 고침' }, 'window'), error => error.code === 'stale_revision');
  assert.equal(store.messages(id).length, 4);
  // A restarted service reads the edited conversation and its revision.
  await session.close(); store.close();
  const reopened = new SessionStore(directory);
  assert.equal(reopened.get(id).revision, 1);
  assert.equal(reopened.messages(id)[2].content[0].text, '고친 둘째 질문');
  reopened.close();
});

test('a refused edit leaves the conversation as it was', async () => {
  const { store, id, agent, session } = editFixture(conversation);
  const unchanged = () => assert.deepEqual(store.messages(id), conversation) || assert.equal(store.get(id).revision, 0);
  const code = (args) => { try { session.edit(args, 'window'); return 'ok'; } catch (error) { return error.code || error.message; } };
  assert.equal(code({ revision: 0, index: 1, text: 'x' }), 'edit_unavailable');
  assert.equal(code({ revision: 0, index: 9, text: 'x' }), 'edit_unavailable');
  assert.equal(code({ revision: 0, index: -1, text: 'x' }), 'edit_unavailable');
  assert.equal(code({ revision: '0', index: 0, text: 'x' }), 'stale_revision');
  assert.equal(code({ revision: 3, index: 0, text: 'x' }), 'stale_revision');
  assert.match(code({ revision: 0, index: 0, text: '  ' }), /Enter a message/);
  // Its file content is gone: the edit would not carry it, so it is refused.
  assert.equal(code({ revision: 0, index: 2, text: 'x' }), 'file_unavailable');
  store.saveFiles(id, [{ ...fileMeta, kind: 'image', bytes: Buffer.from('89504e470d0a1a0a', 'hex') }]);
  const image = { ...fileMeta, kind: 'image', mimeType: 'image/png' };
  const withImage = editFixture([{ role: 'user', content: 'see', files: [image] }]);
  withImage.store.saveFiles(withImage.id, [{ ...image, bytes: Buffer.from('89504e470d0a1a0a', 'hex') }]);
  withImage.agent.images = false;
  assert.throws(() => withImage.session.edit({ revision: 0, index: 0, text: 'x' }, 'window'), error => error.code === 'images_unsupported');
  // A files-only question may lose its text.
  withImage.agent.images = true;
  withImage.session.edit({ revision: 0, index: 0, text: '' }, 'window'); await withImage.session.active;
  assert.deepEqual(withImage.store.messages(withImage.id)[0].content, []);
  agent.ready = false;
  assert.equal(code({ revision: 0, index: 0, text: 'x' }), 'model_not_ready');
  unchanged();
  agent.ready = true;
  // One edit at a time: a second one while the first runs is refused.
  let release; agent.hold = new Promise(resolve => { release = resolve; });
  session.edit({ revision: 0, index: 0, text: '하나' }, 'window');
  assert.equal(code({ revision: 1, index: 0, text: '둘' }), 'busy');
  assert.throws(() => session.start('겹친 질문', 'window'), /Wait/);
  release(); await session.active;
  assert.equal(store.messages(id).length, 2);
  await session.close(); store.close(); await withImage.session.close(); withImage.store.close();
});

test('stopping an edit before preparation leaves the original question intact', async () => {
  const { store, id, session, calls } = editFixture(conversation.slice(0, 2));
  session.edit({ revision: 0, index: 0, text: '고친 첫 질문' }, 'window'); session.interrupt(); await session.active;
  assert.deepEqual(calls, []);
  assert.deepEqual(store.messages(id), conversation.slice(0, 2));
  assert.equal(store.get(id).status, 'interrupted');
  await session.close(); store.close();
});

test('browser preparation failure or cancellation does not replace the edited history', async () => {
  for (const cancel of [false, true]) {
    const { store, id, agent, session, calls } = editFixture(conversation.slice(0, 2));
    let release;
    agent.beginBrowserTurn = async () => {
      if (cancel) await new Promise(resolve => { release = resolve; });
      else throw new Error('synthetic browser unavailable');
    };
    session.edit({ revision: 0, index: 0, text: 'REPLACED' }, 'window');
    if (cancel) { await new Promise(resolve => setImmediate(resolve)); session.interrupt(); release(); }
    await session.active;
    assert.deepEqual(store.messages(id), conversation.slice(0, 2));
    assert.equal(store.get(id).revision, 0);
    assert.deepEqual(calls, []);
    await session.close(); store.close();
  }
});

function compactFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'beside-session-compact-'));
  const store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'compact' });
  const long = (label) => label + ' ' + 'x'.repeat(2400);
  const records = [{ role: 'user', content: long('UNIQUE_FACT_ALPHA 첫 질문') }, { role: 'assistant', content: [{ type: 'text', text: long('첫 답변') }], stopReason: 'stop' },
    { role: 'user', content: long('둘째 질문') }, { role: 'assistant', content: [{ type: 'text', text: long('둘째 답변') }], stopReason: 'stop' },
    { role: 'user', content: '최근 질문' }, { role: 'assistant', content: [{ type: 'text', text: '최근 답변' }], stopReason: 'stop' }];
  for (const record of records) store.append(id, record);
  let listener, created = [];
  const agent = {
    ready: true, history: null, summarizeCalls: [], summarizeImpl: null,
    subscribe(fn) { listener = fn; return () => {}; }, clearAllQueues() {}, abort() {}, canDispatch: () => agent.ready,
    replaceHistory(history) { agent.history = history; },
    async summarize(input, options) { agent.summarizeCalls.push({ input, options }); return agent.summarizeImpl ? agent.summarizeImpl(input, options) : 'SUMMARY: UNIQUE_FACT_ALPHA'; },
    async continue() { listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '새 답변' }], stopReason: 'stop' } }); },
    async prompt(message) { listener({ type: 'message_end', message: typeof message === 'string' ? { role: 'user', content: message } : message }); },
  };
  const session = new AgentSession(store, id, options => { created.push(options); return agent; });
  const packets = []; session.subscribe(packet => packets.push(packet));
  return { directory, store, id, agent, session, packets, records, created };
}
const events = packets => packets.map(packet => packet.event.type);

test('compaction summarizes the earlier turns with the model and later requests send summary plus recent turns', async () => {
  const { directory, store, id, agent, session, packets, records } = compactFixture();
  session.compact({ revision: 0, instructions: ' 결정만 ' }); await session.active;
  assert.deepEqual(events(packets), ['compaction_start', 'compacted', 'compaction_end']);
  assert.equal(packets.at(-1).event.ok, true);
  const call = agent.summarizeCalls[0];
  assert.ok(JSON.stringify(call.input).includes('UNIQUE_FACT_ALPHA')); assert.equal(call.options.instructions, '결정만');
  // Every original record stays; one compaction record is appended after them.
  const stored = store.messages(id);
  assert.deepEqual(stored.slice(0, records.length), records);
  assert.equal(stored.length, records.length + 1);
  const record = stored.at(-1);
  assert.deepEqual([record.role, record.summary, record.firstKept, record.instructions], ['compaction', 'SUMMARY: UNIQUE_FACT_ALPHA', 4, '결정만']);
  assert.deepEqual(packets[1].event, { type: 'compacted', message: record, index: records.length });
  // What the model now gets: the summary with the unique fact, then only the latest turn.
  assert.equal(agent.history[0].compactionSummary, true);
  assert.match(agent.history[0].content[0].text, /SUMMARY: UNIQUE_FACT_ALPHA/);
  assert.deepEqual(agent.history.slice(1), records.slice(4));
  assert.ok(JSON.stringify(agent.history).length < JSON.stringify(records).length / 2);
  // Nothing new since the summary.
  assert.throws(() => session.compact({ revision: 0 }), error => error.code === 'already_compacted');
  // A restarted service builds the same context from the stored record.
  await session.close(); store.close();
  const reopened = new SessionStore(directory), seen = [];
  const again = new AgentSession(reopened, id, options => { seen.push(options.messages); return { ...agent, subscribe: () => () => {} }; });
  assert.equal(seen[0][0].compactionSummary, true); assert.deepEqual(seen[0].slice(1), records.slice(4));
  assert.equal(again.snapshot().messages.length, records.length + 1); assert.equal(again.snapshot().compacting, false);
  await again.close(); reopened.close();
});

test('a failed, cancelled or unsaved compaction keeps the previous context and transcript', async () => {
  for (const scenario of ['failed', 'empty', 'cancelled', 'unsaved']) {
    const { store, id, agent, session, packets, records } = compactFixture();
    if (scenario === 'failed') agent.summarizeImpl = async () => { throw Object.assign(new Error('provider said no'), { code: 'summarization_failed' }); };
    if (scenario === 'empty') agent.summarizeImpl = async () => '   ';
    if (scenario === 'cancelled') agent.summarizeImpl = (_input, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' }))));
    if (scenario === 'unsaved') store.append = () => { throw new Error('disk full'); };
    session.compact({ revision: 0 });
    if (scenario === 'cancelled') { await Promise.resolve(); session.interrupt(); }
    await session.active;
    assert.deepEqual(packets.at(-1).event, { type: 'compaction_end', ok: false, code: { failed: 'summary_failed', empty: 'summary_failed', cancelled: 'cancelled', unsaved: 'save_failed' }[scenario] }, scenario);
    assert.equal(agent.history, null, scenario);
    assert.deepEqual(store.messages(id), records, scenario);
    assert.ok(!events(packets).includes('compacted'), scenario);
    await session.close(); store.close();
  }
});

test('compaction is refused when short, busy, stale or without a ready model, and runs alone', async () => {
  const code = (session, args) => { try { session.compact(args); return 'ok'; } catch (error) { return error.code; } };
  const short = compactFixture();
  const shortStore = short.store, shortId = short.store.create({ provider: 'test', id: 'compact' }).id;
  shortStore.append(shortId, { role: 'user', content: '안녕' }); shortStore.append(shortId, { role: 'assistant', content: [{ type: 'text', text: '안녕하세요' }], stopReason: 'stop' });
  const tiny = new AgentSession(shortStore, shortId, () => short.agent);
  assert.equal(code(tiny, { revision: 0 }), 'too_short');
  const { agent, session, store, id } = compactFixture();
  assert.equal(code(session, { revision: 1 }), 'stale_revision');
  assert.equal(code(session, {}), 'stale_revision');
  assert.equal(code(session, { revision: 0, instructions: 'x'.repeat(2001) }), 'compact_invalid');
  agent.ready = false; assert.equal(code(session, { revision: 0 }), 'model_not_ready'); agent.ready = true;
  let release; agent.summarizeImpl = () => new Promise(resolve => { release = () => resolve('LATER'); });
  session.compact({ revision: 0 });
  assert.equal(session.snapshot().compacting, true);
  assert.equal(code(session, { revision: 0 }), 'busy');
  assert.throws(() => session.start('겹친 질문', 'window'), /Wait/);
  assert.throws(() => session.edit({ revision: 0, index: 0, text: 'x' }, 'window'), error => error.code === 'busy');
  await Promise.resolve(); await Promise.resolve(); release(); await session.active;
  assert.equal(store.messages(id).at(-1).summary, 'LATER');
  await session.close(); store.close(); await tiny.close(); await short.session.close(); shortStore.close();
});

test('editing a summarized question drops the compaction; editing after it keeps the summary in context', async () => {
  const { store, id, agent, session, records } = compactFixture();
  session.compact({ revision: 0 }); await session.active;
  // After the summary: the edit keeps it, so context is summary + kept turn + edited question.
  store.append(id, { role: 'user', content: '요약 뒤 질문' }); store.append(id, { role: 'assistant', content: [{ type: 'text', text: '답' }], stopReason: 'stop' });
  session.edit({ revision: 0, index: records.length + 1, text: '고친 요약 뒤 질문' }, 'window'); await session.active;
  assert.equal(agent.history[0].compactionSummary, true);
  assert.equal(agent.history.at(-1).content[0].text, '고친 요약 뒤 질문');
  assert.deepEqual(agent.history.slice(1, -1), records.slice(4));
  assert.ok(!agent.history.some(message => message.role === 'compaction'));
  // Before the summary's boundary: the compaction is part of the replaced history.
  session.edit({ revision: 1, index: 0, text: '고친 첫 질문' }, 'window'); await session.active;
  assert.ok(!store.messages(id).some(record => record.role === 'compaction'));
  assert.ok(!agent.history.some(message => message.compactionSummary));
  assert.equal(agent.history[0].content[0].text, '고친 첫 질문');
  await session.close(); store.close();
});

test('a summary that would increase context is not adopted', async () => {
  const { store, id, agent, session, packets, records } = compactFixture();
  agent.summarizeImpl = async () => 'Long summary. '.repeat(2000);
  session.compact({ revision: 0 }); await session.active;
  assert.deepEqual(packets.at(-1).event, { type: 'compaction_end', ok: false, code: 'no_reduction' });
  assert.deepEqual(store.messages(id), records); assert.equal(agent.history, null);
  await session.close(); store.close();
});

test('cancelling while preparing the summary does not call the model', async () => {
  const { store, id, agent, session, packets, records } = compactFixture();
  session.compact({ revision: 0 }); session.interrupt(); await session.active;
  assert.equal(agent.summarizeCalls.length, 0); assert.deepEqual(store.messages(id), records);
  assert.equal(packets.at(-1).event.code, 'cancelled');
  await session.close(); store.close();
});

function branchFixture(records) {
  const directory = mkdtempSync(join(tmpdir(), 'beside-session-branch-'));
  const store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'branch' });
  for (const record of records) store.append(id, record);
  const created = [];
  const makeAgent = () => {
    let listener;
    const agent = { history: null, ready: true, images: true,
      subscribe(fn) { listener = fn; return () => {}; }, clearAllQueues() {}, abort() {}, canDispatch: () => true, acceptsImages: () => true,
      replaceHistory(history) { agent.history = history; },
      async summarize() { return 'BRANCH_SUMMARY'; },
      async continue() { listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '고친 뒤 답변' }], stopReason: 'stop' } }); },
      async prompt(message) {
        listener({ type: 'message_end', message: typeof message === 'string' ? { role: 'user', content: message } : message });
        listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '후속 답변' }], stopReason: 'stop' } });
      } };
    return agent;
  };
  const open = sessionId => new AgentSession(store, sessionId, options => { const agent = makeAgent(); created.push({ sessionId, options, agent }); return agent; });
  return { directory, store, id, open, created };
}
const answer = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const branchConversation = [
  { role: 'user', content: '첫 질문 ' + 'x'.repeat(2400), files: [{ id: 'a'.repeat(32), kind: 'text', name: 'a.md', mimeType: 'text/markdown', chars: 4 }] }, answer('첫 답변 ' + 'x'.repeat(2400)),
  { role: 'user', content: '둘째 질문: 페이지' },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'read_current_page', arguments: {} }], stopReason: 'toolUse' },
  { role: 'toolResult', toolCallId: 'c', toolName: 'read_current_page', content: [{ type: 'text', text: 'PAGE_TEXT' }] },
  answer('둘째 답변'), { role: 'user', content: 'SOURCE_ONLY_QUESTION' }, answer('SOURCE_ONLY_ANSWER')];

test('only a finished answer starts a branch, once per request, and a branch is not branched again', async () => {
  const { store, id, open } = branchFixture(branchConversation);
  const session = open(id);
  const code = args => { try { return session.branch(args).id; } catch (error) { return error.code; } };
  assert.equal(branchPoint(branchConversation, 3), false); assert.equal(branchPoint(branchConversation, 2), false);
  assert.equal(branchPoint([answer('a'), { role: 'toolResult' }], 0), false); assert.equal(branchPoint(branchConversation, 5), true);
  for (const index of [0, 2, 3, 4, 8, -1, 'x']) assert.equal(code({ revision: 0, index, requestId: 'request-1' }), 'branch_unavailable', String(index));
  assert.equal(code({ revision: 1, index: 5, requestId: 'request-1' }), 'stale_revision');
  assert.equal(code({ revision: 0, index: 5 }), 'branch_unavailable');
  const branch = session.branch({ revision: 0, index: 5, requestId: 'request-1' });
  assert.equal(session.branch({ revision: 0, index: 5, requestId: 'request-1' }).id, branch.id);
  assert.equal(store.list().length, 2);
  const child = open(branch.id);
  assert.throws(() => child.branch({ revision: 0, index: 5, requestId: 'request-2' }), error => error.code === 'branch_unavailable');
  await session.close(); await child.close(); store.close();
});

test('a branch continues from its answer on its own; the source keeps its later turns and files', async () => {
  const { store, id, open, created } = branchFixture(branchConversation);
  store.saveFiles(id, [{ id: 'a'.repeat(32), kind: 'text', text: 'FILE_BODY' }]);
  const source = open(id);
  const branch = source.branch({ revision: 0, index: 5, requestId: 'request-1' });
  const child = open(branch.id);
  // The model context of the branch: the turns up to the answer, tool pair included; nothing later, no marker.
  const context = created.at(-1).options.messages;
  assert.deepEqual(context.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'toolResult', 'assistant']);
  assert.ok(!JSON.stringify(context).includes('SOURCE_ONLY'));
  assert.equal(created.at(-1).options.readFile(branchConversation[0].files[0]).text, 'FILE_BODY');
  // Follow-ups go to each conversation alone.
  child.start('BRANCH_QUESTION', 'window'); await child.active;
  source.start('SOURCE_FOLLOW_UP', 'window'); await source.active;
  const childRecords = store.messages(branch.id), sourceRecords = store.messages(id);
  assert.deepEqual(childRecords.slice(6).map(record => record.role === 'branch' ? 'branch' : record.content[0]?.text ?? record.content), ['branch', 'BRANCH_QUESTION', '후속 답변']);
  assert.ok(!JSON.stringify(sourceRecords).includes('BRANCH_QUESTION') && !JSON.stringify(childRecords).includes('SOURCE_FOLLOW_UP'));
  // Editing in the branch rewrites only the branch; the source revision and history stay.
  child.edit({ revision: 0, index: 0, text: '분기에서 고친 질문' }, 'window'); await child.active;
  assert.equal(store.get(branch.id).revision, 1); assert.equal(store.get(id).revision, 0);
  assert.equal(store.messages(id)[0].content.slice(0, 5), '첫 질문 ');
  // The branch still knows where it came from after the edit removed its marker.
  assert.ok(!store.messages(branch.id).some(record => record.role === 'branch'));
  assert.equal(store.get(branch.id).parent.id, id);
  await source.close(); await child.close(); store.close();
});

test('a branch keeps the compaction it inherits, with the same boundary, and compacts on its own', async () => {
  const records = [...branchConversation.slice(0, 2), { role: 'user', content: '둘째 질문 ' + 'y'.repeat(2400) }, answer('둘째 답변 ' + 'y'.repeat(2400)),
    { role: 'user', content: '셋째 질문' }, answer('셋째 답변')];
  const { store, id, open, created } = branchFixture(records);
  const compaction = { role: 'compaction', summary: 'INHERITED_SUMMARY', firstKept: 4, summarizedCount: 4, tokensBefore: 3000, tokensAfter: 200, timestamp: 1 };
  store.append(id, compaction); store.append(id, { role: 'user', content: '넷째 질문' }); store.append(id, answer('넷째 답변'));
  store.append(id, { role: 'user', content: 'SOURCE_ONLY_QUESTION' }); store.append(id, answer('SOURCE_ONLY_ANSWER'));
  const source = open(id);
  const branch = source.branch({ revision: 0, index: 8, requestId: 'request-1' });
  const child = open(branch.id), context = created.at(-1).options.messages;
  assert.equal(context[0].compactionSummary, true); assert.match(context[0].content[0].text, /INHERITED_SUMMARY/);
  assert.deepEqual(context.slice(1).map(message => message.content), ['셋째 질문', [{ type: 'text', text: '셋째 답변' }], '넷째 질문', [{ type: 'text', text: '넷째 답변' }]]);
  // Branching before the compaction leaves it behind with the rest of the later history.
  const early = open(source.branch({ revision: 0, index: 3, requestId: 'request-2' }).id);
  assert.ok(!created.at(-1).options.messages.some(message => message.compactionSummary));
  await early.close();
  // The branch can compact by itself; the source keeps its own record.
  child.start('분기 질문 ' + 'z'.repeat(2400), 'window'); await child.active;
  child.start('분기 둘째 ' + 'w'.repeat(2400), 'window'); await child.active;
  child.compact({ revision: 0 }); await child.active;
  assert.equal(store.messages(branch.id).filter(record => record.role === 'compaction').length, 2);
  assert.equal(store.messages(id).filter(record => record.role === 'compaction').length, 1);
  await source.close(); await child.close(); store.close();
});

// An agent double that records the reasoning level each request starts with.
function levelSetup({ levels = ['off', 'low', 'medium', 'high'], thinkingLevel } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'beside-session-level-'));
  const store = new SessionStore(directory);
  const { id } = store.create({ provider: 'test', id: 'reasoning' }, '새 대화', thinkingLevel ? { thinkingLevel } : {});
  const runs = [], capability = { levels };
  let listener, release = null;
  const createAgent = () => {
    const agent = {
      state: { thinkingLevel: 'off', messages: [] },
      thinkingLevels: () => capability.levels,
      subscribe(fn) { listener = fn; return () => {}; },
      async prompt(text) {
        const started = agent.state.thinkingLevel;
        listener({ type: 'message_end', message: { role: 'user', content: text } });
        if (text === 'HOLD') await new Promise(resolve => { release = resolve; });
        // A request already running keeps the level it started with.
        runs.push({ text, started, ended: agent.state.thinkingLevel });
        listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }], stopReason: 'stop' } });
      },
      async continue() { runs.push({ text: 'continued', started: agent.state.thinkingLevel }); listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'again' }], stopReason: 'stop' } }); },
      replaceHistory() {}, canDispatch: () => true, clearAllQueues() {}, abort() {},
    };
    return agent;
  };
  const session = new AgentSession(store, id, createAgent);
  return { store, session, runs, capability, directory, createAgent, release: () => release() };
}

test('a reasoning level is fixed when a request starts; a change while it runs applies to the next one only', async () => {
  const { store, session, runs, release } = levelSetup({ thinkingLevel: 'high' });
  const packets = []; session.subscribe(packet => packets.push(packet));
  session.start('HOLD'); await Promise.resolve(); await Promise.resolve();
  const changed = session.setThinkingLevel('low', 'level-request-1');
  assert.equal(changed.thinkingLevel, 'low');
  const settings = packets.find(packet => packet.event.type === 'settings');
  assert.deepEqual([settings.event.session.id, settings.event.session.thinkingLevel, settings.event.requestId], [session.id, 'low', 'level-request-1']);
  // Only a well-formed request id is passed on to the other windows.
  session.setThinkingLevel('low', '<bad id>');
  assert.equal('requestId' in packets.filter(packet => packet.event.type === 'settings').at(-1).event, false);
  release(); await session.active;
  session.start('NEXT'); await session.active;
  assert.deepEqual(runs.map(run => [run.text, run.started, run.ended]), [['HOLD', 'high', 'high'], ['NEXT', 'low', 'low']]);
  assert.equal(store.get(session.id).thinkingLevel, 'low');
  await session.close(); store.close();
});

test('only a level the model takes is accepted, and nothing is stored when one is refused', async () => {
  const { store, session, capability } = levelSetup({ levels: ['low', 'medium', 'high'], thinkingLevel: 'medium' });
  const packets = []; session.subscribe(packet => packets.push(packet));
  for (const level of ['xhigh', 'off', 'turbo', undefined, 42]) {
    assert.throws(() => session.setThinkingLevel(level), error => error instanceof SessionError && error.code === 'reasoning_unsupported');
  }
  // Without a known capability (a catalog not loaded) nothing is guessed.
  capability.levels = null;
  assert.throws(() => session.setThinkingLevel('low'), error => error.code === 'model_not_ready');
  assert.equal(store.get(session.id).thinkingLevel, 'medium');
  assert.equal(packets.length, 0);
  await session.close(); store.close();
});

test('a conversation from before the choice, or one whose model lost its level, is sent a level the model takes', async () => {
  // Unchosen (null) means off, as before the choice existed, where the model takes it.
  let setup = levelSetup({ levels: ['off', 'low', 'high'] });
  setup.session.start('legacy'); await setup.session.active;
  assert.equal(setup.runs[0].started, 'off');
  // A model that cannot turn reasoning off starts from its lowest level.
  setup.capability.levels = ['low', 'medium', 'high'];
  setup.session.start('no off'); await setup.session.active;
  // A stored level the model no longer takes moves down to the nearest one it does.
  setup.store.setThinkingLevel(setup.session.id, 'xhigh');
  setup.session.start('drifted'); await setup.session.active;
  assert.deepEqual(setup.runs.map(run => run.started), ['off', 'low', 'high']);
  assert.equal(setup.store.get(setup.session.id).thinkingLevel, 'xhigh');
  await setup.session.close(); setup.store.close();
  // No capability at all sends no level.
  setup = levelSetup({ levels: null, thinkingLevel: 'high' });
  setup.session.start('unknown'); await setup.session.active;
  assert.equal(setup.runs[0].started, 'off');
  await setup.session.close(); setup.store.close();
});

test('the level survives an edit, a restart and a branch, which takes it with the model', async () => {
  const { store, session, runs, directory, createAgent } = levelSetup({ thinkingLevel: 'medium' });
  session.start('first'); await session.active;
  session.setThinkingLevel('high');
  session.edit({ revision: 0, index: 0, text: 'edited' }); await session.active;
  assert.deepEqual(runs.map(run => run.started), ['medium', 'high']);
  assert.equal(store.get(session.id).revision, 1);
  await session.close(); store.close();
  // A restarted service opens the same conversation at the same level.
  const reopened = new SessionStore(directory), id = reopened.list()[0].id;
  const again = new AgentSession(reopened, id, createAgent);
  assert.equal(again.snapshot().session.thinkingLevel, 'high');
  const branch = again.branch({ revision: 1, index: 1, requestId: 'level-branch-1' });
  assert.deepEqual([branch.thinkingLevel, branch.model], ['high', { provider: 'test', id: 'reasoning' }]);
  const branched = new AgentSession(reopened, branch.id, createAgent);
  branched.setThinkingLevel('low');
  assert.equal(reopened.get(id).thinkingLevel, 'high');
  await again.close(); await branched.close(); reopened.close();
});

// Queue and Steer run on pi's real Agent loop; only the model is scripted.
// `answer(index, context, signal)` returns the reply's content (and stop
// reason); it can wait. Each request's messages are recorded as role:text.
import { Agent } from '@earendil-works/pi-agent-core';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { FileStaging } from '../src/attachments.mjs';
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const said = message => message.role + ':' + (typeof message.content === 'string' ? message.content
  : (message.content || []).map(block => block.text ?? (block.type === 'toolCall' ? 'call ' + block.name : '')).join(''));
function piSession(answer, { tools = [], store: shared, id: sharedId, files = new FileStaging(), begin = null, setup = null, systemPrompt = 'fixture' } = {}) {
  const store = shared ?? new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-queue-')));
  const id = sharedId ?? store.create({ provider: 'fixture', id: 'scripted' }).id;
  const requests = [];
  const session = new AgentSession(store, id, ({ messages }) => {
    const agent = new Agent({
      initialState: { model: { id: 'scripted', name: 'scripted', api: 'fixture', provider: 'fixture', baseUrl: '', reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }, messages, tools, systemPrompt },
      convertToLlm: list => list.filter(message => ['user', 'assistant', 'toolResult'].includes(message.role)),
      streamFn: async (_model, context, options) => {
        const index = requests.push(context.messages.map(said));
        const { content, stopReason = 'stop' } = await answer(index, context, options.signal);
        const stream = new AssistantMessageEventStream(), message = { role: 'assistant', content, api: 'fixture', provider: 'fixture', model: 'scripted', usage: zero, stopReason, timestamp: Date.now() };
        stream.push(stopReason === 'aborted' || stopReason === 'error' ? { type: 'error', reason: stopReason, error: message } : { type: 'done', reason: stopReason, message });
        stream.end();
        return stream;
      },
    });
    agent.canDispatch = () => true;
    if (begin) { agent.beginBrowserTurn = begin; agent.endBrowserTurn = () => {}; }
    setup?.(agent);
    return agent;
  }, { files });
  const packets = []; session.subscribe(packet => packets.push(packet));
  return { store, id, session, requests, packets, files };
}
const text = value => ({ content: [{ type: 'text', text: value }] });
const settle = async (session, test = () => true) => { for (let i = 0; i < 400 && (session.active || !test()); i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const until = async test => { for (let i = 0; i < 400 && !test(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(test()); };
const users = store => (id => store.messages(id).filter(message => message.role === 'user'));

test('queue: messages sent while a response runs wait for it, then go one at a time, each as its own request, in order and once', async () => {
  let release;
  const { store, id, session, requests, packets } = piSession(async index => {
    if (index === 1) await new Promise(resolve => { release = resolve; });
    return text('ANSWER_' + index);
  });
  session.start('FIRST'); await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(session.enqueue({ requestId: 'queued-one-1', text: 'QUEUED_ONE' }, 'window'), 'queue');
  assert.equal(session.enqueue({ requestId: 'queued-two-2', text: 'QUEUED_TWO' }, 'window'), 'queue');
  // The same request again is the same message, not a second one.
  assert.equal(session.enqueue({ requestId: 'queued-two-2', text: 'QUEUED_TWO' }, 'window'), 'queue');
  assert.deepEqual(session.snapshot().pending.map(item => [item.id, item.mode]), [['queued-one-1', 'queue'], ['queued-two-2', 'queue']]);
  assert.deepEqual(store.pendingMessages(id).map(item => item.text), ['QUEUED_ONE', 'QUEUED_TWO']);
  assert.equal(requests.length, 1);
  release();
  await settle(session, () => !session.pending.length);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(list => list.at(-1)), ['user:FIRST', 'user:QUEUED_ONE', 'user:QUEUED_TWO']);
  // Each queued message saw the answers before it.
  assert.deepEqual(requests[2], ['user:FIRST', 'assistant:ANSWER_1', 'user:QUEUED_ONE', 'assistant:ANSWER_2', 'user:QUEUED_TWO']);
  assert.deepEqual(users(store)(id).map(message => [said(message), message.delivery ?? null]),
    [['user:FIRST', null], ['user:QUEUED_ONE', { id: 'queued-one-1', mode: 'queue' }], ['user:QUEUED_TWO', { id: 'queued-two-2', mode: 'queue' }]]);
  assert.equal(packets.filter(packet => packet.event.type === 'run_start').length, 3);
  assert.deepEqual(store.pendingMessages(id), []);
  // Delivered: asking again changes nothing and sends nothing.
  assert.equal(session.enqueue({ requestId: 'queued-one-1', text: 'QUEUED_ONE' }, 'window'), 'delivered');
  await settle(session); assert.equal(requests.length, 3);
  await session.close(); store.close();
});

test('steer: delivered into the running response after the tool calls it already asked for, before the model is asked again', async () => {
  let release; const ran = [];
  const tool = { name: 'probe', label: 'probe', description: 'probe', executionMode: 'sequential',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(callId) { ran.push(callId); if (callId === 'call-a') await new Promise(resolve => { release = resolve; }); return { content: [{ type: 'text', text: 'RESULT_' + callId }], details: {} }; } };
  const { store, id, session, requests, packets } = piSession(async index => index === 1
    ? { content: [{ type: 'toolCall', id: 'call-a', name: 'probe', arguments: {} }, { type: 'toolCall', id: 'call-b', name: 'probe', arguments: {} }], stopReason: 'toolUse' }
    : text('ANSWER_' + index), { tools: [tool] });
  // Only a running response takes a steer.
  assert.throws(() => session.steer({ requestId: 'steer-early-1', text: 'EARLY' }, 'window'), error => error.code === 'steer_unavailable');
  session.start('FIRST');
  await until(() => release);
  assert.equal(session.steer({ requestId: 'steer-one-1', text: 'STEER_ONE' }, 'window'), 'steer');
  // A tab is read when a request starts; a steer joins one already running.
  assert.throws(() => session.steer({ requestId: 'steer-tab-1', text: 'TAB', tabs: ['tab-ref-1'] }, 'window'), error => error.code === 'steer_tabs');
  assert.deepEqual(store.pendingMessages(id).map(item => [item.id, item.mode]), [['steer-one-1', 'steer']]);
  release();
  await settle(session, () => !session.pending.length);
  // pi 0.87.1 runs every tool call of that answer; the steer follows their results.
  assert.deepEqual(ran, ['call-a', 'call-b']);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], ['user:FIRST', 'assistant:call probecall probe', 'toolResult:RESULT_call-a', 'toolResult:RESULT_call-b', 'user:STEER_ONE']);
  const transcript = store.messages(id);
  assert.deepEqual(transcript.map(message => message.role), ['user', 'assistant', 'toolResult', 'toolResult', 'user', 'assistant']);
  assert.deepEqual(transcript[4].delivery, { id: 'steer-one-1', mode: 'steer' });
  // One response: the steer did not start another request of its own.
  assert.equal(packets.filter(packet => packet.event.type === 'run_start').length, 1);
  assert.deepEqual(store.pendingMessages(id), []);
  await session.close(); store.close();
});

test('stop pauses the queue: a steer the response never reached goes first; nothing goes until Resume, then each goes once', async () => {
  const { store, id, session, requests, packets } = piSession(async (index, _context, signal) => {
    if (index === 1) { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return { content: [], stopReason: 'aborted' }; }
    return text('ANSWER_' + index);
  });
  session.start('FIRST'); await new Promise(resolve => setTimeout(resolve, 5));
  session.enqueue({ requestId: 'queued-one-1', text: 'QUEUED_ONE' }, 'window');
  session.steer({ requestId: 'steer-one-1', text: 'STEER_ONE' }, 'window');
  session.interrupt();
  // Stopping takes no steer.
  assert.throws(() => session.steer({ requestId: 'steer-two-2', text: 'LATE' }, 'window'), error => error.code === 'steer_unavailable');
  await settle(session);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.get(id).status, 'interrupted');
  assert.equal(requests.length, 1);
  assert.deepEqual([session.held, session.pending.map(item => [item.id, item.mode])], ['interrupted', [['steer-one-1', 'queue'], ['queued-one-1', 'queue']]]);
  assert.deepEqual(packets.filter(packet => packet.event.type === 'pending').at(-1).event.held, 'interrupted');
  session.resume('window');
  await settle(session, () => !session.pending.length);
  assert.deepEqual(requests.map(list => list.at(-1)), ['user:FIRST', 'user:STEER_ONE', 'user:QUEUED_ONE']);
  assert.equal(session.held, null);
  await session.close(); store.close();
});

test('a failed response pauses the queue; a steer left when a response ends normally is sent next', async () => {
  let release;
  const failing = piSession(async index => index === 1 ? { content: [], stopReason: 'error' } : text('ANSWER_' + index));
  failing.session.start('FIRST'); failing.session.enqueue({ requestId: 'queued-one-1', text: 'QUEUED_ONE' }, 'window');
  await settle(failing.session); await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([failing.requests.length, failing.session.held, failing.session.pending.length], [1, 'errored', 1]);
  await failing.session.close(); failing.store.close();
  // pi reads its steering queue after each answer; a steer that arrives after
  // that last read is not delivered in this response, and goes as the next one.
  const late = piSession(async index => { if (index === 1) await new Promise(resolve => { release = resolve; }); return text('ANSWER_' + index); });
  late.session.start('FIRST'); await new Promise(resolve => setTimeout(resolve, 5));
  const end = late.session.agent.subscribe(event => {
    if (event.type === 'agent_end') late.session.steer({ requestId: 'steer-late-1', text: 'STEER_LATE' }, 'window');
  });
  release(); await settle(late.session, () => !late.session.pending.length); end();
  assert.deepEqual(late.requests.map(list => list.at(-1)), ['user:FIRST', 'user:STEER_LATE']);
  assert.deepEqual(late.store.messages(late.id).filter(message => message.role === 'user').map(message => message.delivery?.mode ?? null), [null, 'queue']);
  await late.session.close(); late.store.close();
});

test('a restart keeps undelivered messages paused, sends nothing on its own, and never resends one already in the transcript', async () => {
  let release;
  const first = piSession(async index => { if (index === 1) await new Promise(resolve => { release = resolve; }); return text('ANSWER_' + index); });
  first.session.start('FIRST'); await new Promise(resolve => setTimeout(resolve, 5));
  first.session.enqueue({ requestId: 'queued-one-1', text: 'QUEUED_ONE' }, 'window');
  first.session.steer({ requestId: 'steer-one-1', text: 'STEER_ONE' }, 'window');
  // The process stops before the response finishes.
  const closing = first.session.close(); release(); await closing;
  // A crash after QUEUED_ONE reached the transcript but before the list changed.
  first.store.append(first.id, { role: 'user', content: [{ type: 'text', text: 'QUEUED_ONE' }], delivery: { id: 'queued-one-1', mode: 'queue' }, timestamp: 1 });
  first.store.setPendingMessages(first.id, [...first.store.pendingMessages(first.id), { id: 'queued-one-1', mode: 'queue', text: 'QUEUED_ONE', files: [], tabs: [], createdAt: 1 }, { bogus: true }]);
  const directory = first.store.directory; first.store.close();
  const store = new SessionStore(directory);
  const reopened = piSession(async index => text('AFTER_' + index), { store, id: first.id });
  assert.deepEqual([reopened.session.held, reopened.session.pending.map(item => [item.id, item.mode])], ['restart', [['steer-one-1', 'queue']]]);
  assert.deepEqual(store.pendingMessages(first.id).map(item => item.id), ['steer-one-1']);
  assert.deepEqual(reopened.session.snapshot().held, 'restart');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reopened.requests.length, 0);
  reopened.session.resume('window');
  await settle(reopened.session, () => !reopened.session.pending.length);
  assert.equal(reopened.requests.length, 1);
  assert.deepEqual(store.messages(first.id).filter(message => message.role === 'user').map(said), ['user:FIRST', 'user:QUEUED_ONE', 'user:STEER_ONE']);
  await reopened.session.close(); store.close();
});

test('cancel removes an undelivered message and its stored file; a queued one can steer instead; the one starting cannot be removed', async () => {
  let release, releaseTool, openBegin, started = false; const begun = [];
  const tool = { name: 'probe', label: 'probe', description: 'probe', executionMode: 'sequential', parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { started = true; await new Promise(resolve => { releaseTool = resolve; }); return { content: [{ type: 'text', text: 'RESULT' }], details: {} }; } };
  const { store, id, session, requests, files } = piSession(async index => {
    if (index === 1) return { content: [{ type: 'toolCall', id: 'call-a', name: 'probe', arguments: {} }], stopReason: 'toolUse' };
    if (index === 3) await new Promise(resolve => { release = resolve; });
    return text('ANSWER_' + index);
  }, { tools: [tool], begin: async (context, attached) => {
    begun.push([context, attached ?? null]);
    if (attached) await new Promise(resolve => { openBegin = resolve; });
    return null;
  } });
  const note = await files.stage({ owner: id, context: 'window', name: 'note.txt', declaredType: 'text/plain', bytes: Buffer.from('QUEUED_FILE_BODY') });
  session.start('FIRST'); await until(() => started && releaseTool);
  session.enqueue({ requestId: 'queued-file-1', text: 'WITH_FILE', files: [note.id] }, 'window');
  const kept = session.pending[0].files[0];
  assert.equal(store.hasFile(id, kept), true);
  // Files belong to the window and conversation that uploaded them.
  assert.equal(files.files.has(note.id), false);
  session.cancelPending('queued-file-1');
  assert.equal(store.hasFile(id, kept), false);
  assert.throws(() => session.cancelPending('queued-file-1'), error => error.code === 'pending_gone');
  session.enqueue({ requestId: 'queued-steer-1', text: 'PROMOTED' }, 'window');
  session.enqueue({ requestId: 'queued-tab-1', text: 'WITH_TAB', tabs: ['tab-ref-1'] }, 'window');
  session.steer({ requestId: 'steer-gone-1', text: 'CANCELLED_STEER' }, 'window');
  assert.throws(() => session.promotePending('queued-tab-1'), error => error.code === 'steer_tabs');
  session.promotePending('queued-steer-1');
  session.cancelPending('steer-gone-1');
  assert.deepEqual(session.pending.map(item => [item.id, item.mode]), [['queued-steer-1', 'steer'], ['queued-tab-1', 'queue']]);
  releaseTool();
  // The promoted message joined the response; the cancelled steer never went.
  await until(() => openBegin);
  assert.deepEqual(requests[1].at(-1), 'user:PROMOTED');
  assert.ok(!requests.flat().some(line => line.includes('CANCELLED_STEER') || line.includes('WITH_FILE')));
  // Its tabs are read when its own request starts, in the window that queued it.
  assert.deepEqual(begun.at(-1), ['window', { owner: id, tabs: ['tab-ref-1'] }]);
  // The queued message whose request is starting is past removing.
  assert.deepEqual(session.snapshot().pending, [{ ...session.snapshot().pending[0], id: 'queued-tab-1', sending: true }]);
  assert.throws(() => session.cancelPending('queued-tab-1'), error => error.code === 'pending_gone');
  session.clearPending();
  assert.deepEqual(session.pending.map(item => item.id), ['queued-tab-1']);
  openBegin(); await until(() => release); release(); await settle(session, () => !session.pending.length);
  assert.deepEqual(requests.map(list => list.at(-1)), ['user:FIRST', 'user:PROMOTED', 'user:WITH_TAB']);
  await session.close(); store.close();
});

test('queued during a summary: sent after it is stored, paused when it fails; edits and branches leave the queue where it is', async () => {
  const { store, id, agent, session, packets } = compactFixture();
  let finish;
  agent.summarizeImpl = () => new Promise(resolve => { finish = resolve; });
  agent.steer = () => {};
  session.compact({ revision: 0 });
  assert.throws(() => session.steer({ requestId: 'steer-compact-1', text: 'NO' }, 'window'), error => error.code === 'steer_unavailable');
  session.enqueue({ requestId: 'queued-after-1', text: 'AFTER_SUMMARY' }, 'window');
  for (let i = 0; i < 100 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 5));
  finish('SUMMARY: UNIQUE_FACT_ALPHA'); await session.active; await settle(session);
  const types = events(packets);
  assert.ok(types.indexOf('compaction_end') < types.indexOf('run_start'));
  assert.deepEqual(store.messages(id).at(-1).delivery, { id: 'queued-after-1', mode: 'queue' });
  // A failed summary pauses what was queued meanwhile.
  store.append(id, { role: 'user', content: 'x'.repeat(9000) }); store.append(id, { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(9000) }], stopReason: 'stop' });
  store.append(id, { role: 'user', content: '최근' }); store.append(id, { role: 'assistant', content: [{ type: 'text', text: '답' }], stopReason: 'stop' });
  agent.summarizeImpl = () => new Promise((_, reject) => { finish = reject; });
  finish = null; session.compact({ revision: 0 });
  session.enqueue({ requestId: 'queued-held-1', text: 'HELD' }, 'window');
  for (let i = 0; i < 100 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 5));
  finish(new Error('provider failed')); await session.active; await settle(session);
  assert.deepEqual([session.held, session.pending.map(item => item.id)], ['errored', ['queued-held-1']]);
  // A paused queue stays paused through an edit, and a branch does not take it.
  const branchAt = store.messages(id).findLastIndex(message => message.role === 'assistant');
  const branched = session.branch({ revision: 0, index: branchAt, requestId: 'branch-request-1' });
  assert.deepEqual(store.pendingMessages(branched.id), []);
  session.edit({ revision: 0, index: 0, text: 'EDITED' }, 'window'); await session.active; await settle(session);
  assert.deepEqual([session.held, store.pendingMessages(id).map(item => item.id)], ['errored', ['queued-held-1']]);
  await session.close(); store.close();
});

// Aside's model change in a conversation, on a real pi Agent whose model
// changes between requests as ModelRuntime's does. `catalog` says what each
// fixture model can do; requests record the model and level each went with.
function switchSession(answer, { catalog, model = { provider: 'fixture', id: 'first' }, tools = [], store: shared, id: sharedId, files = new FileStaging(), summaryGate = null } = {}) {
  const store = shared ?? new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-model-')));
  const id = sharedId ?? store.create(model, undefined, { thinkingLevel: 'low' }).id;
  const requests = [], agents = [], summaries = [];
  const execution = selection => ({ id: selection.id, name: selection.id, api: 'fixture', provider: selection.provider, baseUrl: '', reasoning: true,
    input: catalog[selection.id]?.images ? ['text', 'image'] : ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 });
  const session = new AgentSession(store, id, ({ model: initial, messages }) => {
    let current = initial;
    const agent = new Agent({
      initialState: { model: execution(initial), messages, tools, systemPrompt: 'fixture' },
      convertToLlm: list => list.filter(message => ['user', 'assistant', 'toolResult'].includes(message.role)),
      streamFn: async (selected, context, options) => {
        const index = requests.push({ model: selected.id, reasoning: options.reasoning ?? 'off', messages: context.messages.map(said) });
        const { content, stopReason = 'stop' } = await answer(index, context, options.signal);
        const stream = new AssistantMessageEventStream();
        stream.push({ type: 'done', reason: stopReason, message: { role: 'assistant', content, api: 'fixture', provider: selected.provider, model: selected.id, usage: zero, stopReason, timestamp: Date.now() } });
        stream.end();
        return stream;
      },
    });
    const usable = selection => Boolean(catalog[selection?.id]) && catalog[selection.id].usable !== false;
    agent.canDispatch = (selection = current) => usable(selection);
    agent.acceptsImages = (selection = current) => catalog[selection?.id]?.images === true;
    agent.thinkingLevels = (selection = current) => usable(selection) ? catalog[selection.id].levels : null;
    agent.selection = () => current;
    agent.modelInfo = (selection, history) => usable(selection) ? { levels: catalog[selection.id].levels, images: catalog[selection.id].images === true,
      contextLimit: catalog[selection.id].limit ?? null, omitted: { images: 0, reasoning: catalog[selection.id].lost ? history.filter(m => m.role === 'assistant').length : 0 } } : null;
    agent.setModel = selection => { if (agent.state.isStreaming) throw new Error('A request is running'); agent.state.model = execution(selection); current = selection; };
    agent.replaceHistory = history => { agent.state.messages = history; };
    agent.history = () => agent.state.messages;
    agent.summarize = async (_input, { signal }) => { const asked = current.id; summaries.push(asked); await summaryGate?.(signal); return 'SUMMARY_BY_' + asked; };
    agents.push(agent);
    return agent;
  }, { files });
  const packets = []; session.subscribe(packet => packets.push(packet));
  return { store, id, session, requests, packets, files, agents, summaries };
}
const switchCatalog = { first: { levels: ['off', 'low', 'high'], images: true }, second: { levels: ['off', 'medium', 'high', 'xhigh'], images: false, lost: true },
  third: { levels: ['off'], images: true }, offline: { levels: ['off'], usable: false }, small: { levels: ['off'], images: true, limit: 40 } };
const settingsEvents = packets => packets.filter(packet => packet.event.type === 'settings').map(packet => packet.event);

test('model change: a running response keeps its model through its tool turns and its steer; the next request, queued ones included, goes to the new one with the whole history', async () => {
  let release;
  const tool = { name: 'probe', label: 'probe', description: 'probe', executionMode: 'sequential', parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { await new Promise(resolve => { release = resolve; }); return { content: [{ type: 'text', text: 'RESULT' }], details: {} }; } };
  const { store, id, session, requests, packets, agents } = switchSession(async index => index === 1
    ? { content: [{ type: 'toolCall', id: 'call-a', name: 'probe', arguments: {} }], stopReason: 'toolUse' } : text('ANSWER_' + index), { catalog: switchCatalog, tools: [tool] });
  session.start('FIRST');
  await until(() => release);
  const changed = session.setModel({ provider: 'fixture', id: 'second', ignored: 'field' }, 'model-change-1');
  // Stored at once, with the level it starts at; the running request is not touched.
  assert.deepEqual([changed.model, changed.thinkingLevel], [{ provider: 'fixture', id: 'second' }, 'high']);
  assert.deepEqual(store.get(id).model, { provider: 'fixture', id: 'second' });
  assert.deepEqual(agents[0].selection(), { provider: 'fixture', id: 'first' });
  assert.deepEqual(settingsEvents(packets).map(event => [event.requestId, event.session.model.id, event.omitted ?? null]), [['model-change-1', 'second', { reasoning: 1 }]]);
  // Every window is told the model the running request started with, not the next one.
  assert.deepEqual([session.snapshot().session.model.id, session.snapshot().activeModel], ['second', { provider: 'fixture', id: 'first' }]);
  session.steer({ requestId: 'steer-model-1', text: 'STEER' }, 'window');
  session.enqueue({ requestId: 'queue-model-1', text: 'QUEUED' }, 'window');
  release();
  await settle(session, () => !session.pending.length);
  assert.deepEqual(requests.map(request => [request.model, request.reasoning]), [['first', 'low'], ['first', 'low'], ['second', 'high']]);
  assert.deepEqual(requests[1].messages.at(-1), 'user:STEER');
  // The new model is given the whole history, its tool call and result too.
  assert.deepEqual(requests[2].messages, ['user:FIRST', 'assistant:call probe', 'toolResult:RESULT', 'user:STEER', 'assistant:ANSWER_2', 'user:QUEUED']);
  assert.deepEqual(agents[0].selection(), { provider: 'fixture', id: 'second' });
  // Each answer says which model gave it.
  assert.deepEqual(store.messages(id).filter(message => message.role === 'assistant').map(message => message.model), ['first', 'first', 'second']);
  assert.deepEqual(packets.filter(packet => packet.event.type === 'run_start').map(packet => packet.event.model), [{ provider: 'fixture', id: 'first' }, { provider: 'fixture', id: 'second' }]);
  assert.equal('activeModel' in session.snapshot(), false);
  assert.equal(agents.length, 1);
  await session.close(); store.close();
});

test('model change: one made as a response starts waits for the next request; the response runs on the model it announced', async () => {
  const { store, id, session, requests, packets } = switchSession(async index => text('ANSWER_' + index), { catalog: switchCatalog });
  session.start('FIRST');
  session.setModel({ provider: 'fixture', id: 'third' });
  await settle(session);
  session.start('SECOND'); await settle(session);
  assert.deepEqual(packets.filter(packet => packet.event.type === 'run_start').map(packet => packet.event.model.id), ['first', 'third']);
  assert.deepEqual(requests.map(request => request.model), ['first', 'third']);
  assert.deepEqual(store.get(id).model, { provider: 'fixture', id: 'third' });
  await session.close(); store.close();
});

test('model change: refused before anything changes — not usable now, cannot read a waiting image, or too long for it; the same model again only answers', async () => {
  let release;
  const files = new FileStaging();
  const { store, id, session, requests, packets, agents } = switchSession(async index => {
    if (index === 1) await new Promise(resolve => { release = resolve; });
    return text('A'.repeat(400) + index);
  }, { catalog: switchCatalog, files });
  const before = () => [store.get(id).model, store.get(id).thinkingLevel, agents[0].selection()];
  const unchanged = before();
  for (const input of [null, { provider: 'fixture' }, { provider: 'beside-chatgpt', id: 'sub' }, { provider: 'fixture', id: 'offline' }, { provider: 'fixture', id: 'missing' }]) {
    assert.throws(() => session.setModel(input, 'refused-model-1'), error => error.code === 'model_unavailable');
  }
  assert.deepEqual(before(), unchanged); assert.deepEqual(settingsEvents(packets), []);
  // The same model is no change, but the window that asked is answered.
  session.setModel({ provider: 'fixture', id: 'first' }, 'same-model-1');
  assert.deepEqual(settingsEvents(packets).map(event => event.requestId), ['same-model-1']); assert.deepEqual(before(), unchanged);
  session.start('FIRST'); await until(() => release);
  const photo = await files.stage({ owner: id, context: 'window', name: 'a.png', declaredType: 'image/png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') });
  session.enqueue({ requestId: 'queued-photo-1', text: 'LOOK', files: [photo.id] }, 'window');
  assert.throws(() => session.setModel({ provider: 'fixture', id: 'second' }), error => error.code === 'pending_images');
  assert.deepEqual(before(), unchanged);
  // A model that reads it takes the change while the response runs.
  session.setModel({ provider: 'fixture', id: 'third' });
  assert.deepEqual(store.get(id).model.id, 'third'); assert.equal(agents[0].selection().id, 'first');
  release(); await settle(session, () => !session.pending.length);
  assert.deepEqual(requests.map(request => request.model), ['first', 'third']);
  // Now the history is longer than the small model's limit (an estimate, with room for the answer).
  const kept = [store.get(id).model, store.get(id).thinkingLevel];
  assert.throws(() => session.setModel({ provider: 'fixture', id: 'small' }), error => error.code === 'context_too_large');
  assert.deepEqual([store.get(id).model, store.get(id).thinkingLevel], kept);
  // A change that cannot be stored leaves the agent on the model it had.
  const original = store.setModel;
  store.setModel = () => { throw new Error('disk full'); };
  assert.throws(() => session.setModel({ provider: 'fixture', id: 'first' }), error => error.code === 'model_failed');
  store.setModel = original;
  assert.deepEqual([store.get(id).model.id, agents[0].selection().id], ['third', 'third']);
  await session.close(); store.close();
});

test('model change: kept across restart, followed by an edited question, and a branch changes on its own', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'beside-session-model-life-'));
  let store = new SessionStore(directory);
  let fixture = switchSession(async index => text('ANSWER_' + index), { catalog: switchCatalog, store });
  const id = fixture.id;
  fixture.session.start('FIRST'); await settle(fixture.session);
  fixture.session.setModel({ provider: 'fixture', id: 'second' });
  await fixture.session.close(); store.close();
  // A new process opens the conversation on its changed model.
  store = new SessionStore(directory);
  fixture = switchSession(async index => text('AFTER_' + index), { catalog: switchCatalog, store, id });
  assert.deepEqual(fixture.agents[0].selection(), { provider: 'fixture', id: 'second' });
  fixture.session.start('SECOND'); await settle(fixture.session);
  assert.deepEqual(fixture.requests.map(request => [request.model, request.reasoning, request.messages.at(-1)]), [['second', 'high', 'user:SECOND']]);
  // An edited question goes to the current model.
  fixture.session.setModel({ provider: 'fixture', id: 'third' });
  fixture.session.edit({ revision: 0, index: 2, text: 'SECOND_EDITED' }, 'window'); await settle(fixture.session);
  assert.deepEqual(fixture.requests.at(-1).model, 'third');
  assert.deepEqual(fixture.requests.at(-1).messages, ['user:FIRST', 'assistant:ANSWER_1', 'user:SECOND_EDITED']);
  // A branch takes the model as it is now; then each changes alone.
  const transcript = store.messages(id), at = transcript.length - 1;
  const branch = fixture.session.branch({ revision: store.get(id).revision, index: at, requestId: 'branch-model-1' });
  assert.deepEqual(branch.model, { provider: 'fixture', id: 'third' });
  const other = switchSession(async index => text('BRANCH_' + index), { catalog: switchCatalog, store, id: branch.id });
  other.session.setModel({ provider: 'fixture', id: 'first' });
  assert.deepEqual([store.get(branch.id).model.id, store.get(id).model.id], ['first', 'third']);
  fixture.session.setModel({ provider: 'fixture', id: 'second' });
  assert.deepEqual([store.get(branch.id).model.id, store.get(id).model.id], ['first', 'second']);
  await other.session.close(); await fixture.session.close(); store.close();
});

test('model change: ChatGPT answers name their account; ones from before the model could change keep the account they came from', async () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-model-account-')));
  const accountA = { provider: 'beside-chatgpt', id: 'sub', profileId: 'profile-a' }, accountB = { ...accountA, profileId: 'profile-b' };
  const { id } = store.create(accountA, undefined, { thinkingLevel: 'low' });
  // Written before answers named an account.
  store.append(id, { role: 'user', content: 'OLD', timestamp: 1 });
  store.append(id, { role: 'assistant', content: [{ type: 'text', text: 'OLD_ANSWER' }], api: 'fixture', provider: 'beside-chatgpt', model: 'sub', stopReason: 'stop', timestamp: 2 });
  const catalog = { sub: { levels: ['off', 'low', 'high'], images: true } };
  const accounts = agent => agent.history().filter(message => message.role === 'assistant').map(message => message.profileId);
  let fixture = switchSession(async index => text('NEW_' + index), { catalog, store, id });
  assert.deepEqual(accounts(fixture.agents[0]), ['profile-a']);
  assert.equal(store.legacyProfile(id), null);
  fixture.session.setModel(accountB);
  assert.equal(store.legacyProfile(id), 'profile-a');
  fixture.session.start('NOW'); await settle(fixture.session);
  // The new answer is stored with the account that gave it, and so is pi's copy.
  assert.deepEqual(store.messages(id).filter(message => message.role === 'assistant').map(message => message.profileId ?? null), [null, 'profile-b']);
  assert.deepEqual(accounts(fixture.agents[0]), ['profile-a', 'profile-b']);
  await fixture.session.close();
  fixture = switchSession(async index => text('LATER_' + index), { catalog, store, id });
  assert.deepEqual(accounts(fixture.agents[0]), ['profile-a', 'profile-b']);
  // A branch keeps where the old answers came from.
  const branch = fixture.session.branch({ revision: 0, index: 3, requestId: 'branch-account-1' });
  assert.equal(store.legacyProfile(branch.id), 'profile-a');
  await fixture.session.close(); store.close();
});

test('model change: a summary is made by the conversation’s model as it is when it starts; a change made meanwhile waits for the next request', async () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-model-compact-')));
  const { id } = store.create({ provider: 'fixture', id: 'first' }, undefined, { thinkingLevel: 'low' });
  for (let turn = 0; turn < 3; turn++) {
    store.append(id, { role: 'user', content: 'QUESTION_' + turn + ' ' + 'q'.repeat(1200), timestamp: turn * 2 });
    store.append(id, { role: 'assistant', content: [{ type: 'text', text: 'ANSWER_' + turn + ' ' + 'a'.repeat(1200) }], api: 'fixture', provider: 'fixture', model: 'first', stopReason: 'stop', timestamp: turn * 2 + 1 });
  }
  let release, answer;
  const { session, summaries, requests, packets } = switchSession(async index => {
    if (index === 1) await new Promise(resolve => { answer = resolve; });
    return text('AFTER_' + index);
  }, { catalog: switchCatalog, store, id, summaryGate: () => new Promise(resolve => { release = resolve; }) });
  // Changed while a response runs: the response keeps the old model, the summary after it does not.
  session.start('BEFORE_SUMMARY'); await until(() => answer);
  session.setModel({ provider: 'fixture', id: 'third' });
  answer(); await settle(session);
  session.compact({ revision: 0 });
  await until(() => release);
  session.setModel({ provider: 'fixture', id: 'first' });
  assert.deepEqual([packets.find(packet => packet.event.type === 'compaction_start').event.model, session.snapshot().activeModel],
    [{ provider: 'fixture', id: 'third' }, { provider: 'fixture', id: 'third' }]);
  release(); await settle(session);
  assert.equal('activeModel' in session.snapshot(), false);
  const record = store.messages(id).find(message => message.role === 'compaction');
  assert.deepEqual([summaries, record.model, record.summary], [['third'], { provider: 'fixture', id: 'third' }, 'SUMMARY_BY_third']);
  session.start('NEXT'); await settle(session);
  assert.deepEqual(requests.map(request => [request.model, request.messages[0].slice(0, 30)]), [['first', 'user:QUESTION_0 qqqqqqqqqqqqqq'], ['first', 'user:The earlier part of this ']]);
  await session.close(); store.close();
});

test('model change: a queued image checked against the new model cannot steer a running response whose model cannot read it; it goes next, to the new model', async () => {
  let release;
  const files = new FileStaging();
  const { store, id, session, requests } = switchSession(async index => {
    if (index === 1) await new Promise(resolve => { release = resolve; });
    return text('ANSWER_' + index);
  }, { catalog: switchCatalog, files, model: { provider: 'fixture', id: 'second' } });
  session.start('FIRST'); await until(() => release);
  session.setModel({ provider: 'fixture', id: 'third' });
  const photo = await files.stage({ owner: id, context: 'window', name: 'a.png', declaredType: 'image/png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') });
  // The running response's model cannot read it, so it cannot be a steer now either.
  assert.throws(() => session.steer({ requestId: 'steer-photo-1', text: 'LOOK', files: [photo.id] }, 'window'), error => error.code === 'images_unsupported');
  assert.equal(session.enqueue({ requestId: 'queued-photo-2', text: 'LOOK', files: [photo.id] }, 'window'), 'queue');
  assert.throws(() => session.promotePending('queued-photo-2'), error => error.code === 'images_unsupported');
  assert.deepEqual(store.pendingMessages(id).map(item => [item.id, item.mode]), [['queued-photo-2', 'queue']]);
  release(); await settle(session, () => !session.pending.length);
  assert.deepEqual(requests.map(request => [request.model, request.messages.at(-1)]), [['second', 'user:FIRST'], ['third', 'user:LOOK']]);
  assert.deepEqual(store.messages(id).at(-2).files.map(file => file.kind), ['image']);
  await session.close(); store.close();
});

// Aside's automatic compaction on pi's real Agent loop. The model's limit is a
// small fixture value (in estimated tokens, about four characters each), so a
// few long turns pass it; `requests` is what each model request carried.
const long = (label, size = 2400) => label + ' ' + 'x'.repeat(size);
const seeded = () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-auto-')));
  const { id } = store.create({ provider: 'fixture', id: 'scripted' });
  for (const record of [{ role: 'user', content: long('UNIQUE_FACT_ALPHA 첫 질문') }, { role: 'assistant', content: [{ type: 'text', text: long('첫 답변') }], stopReason: 'stop' },
    { role: 'user', content: long('둘째 질문') }, { role: 'assistant', content: [{ type: 'text', text: long('둘째 답변') }], stopReason: 'stop' }]) store.append(id, record);
  return { store, id };
};
function autoSession(answer, { limit = 1500, summarize = async () => 'SUMMARY: UNIQUE_FACT_ALPHA 를 기억한다', convert = null, ...options } = {}) {
  const summaries = [];
  const fixture = piSession(answer, { ...options, setup: agent => {
    if (convert) agent.convertToLlm = convert;
    agent.contextLimit = () => typeof limit === 'function' ? limit() : limit;
    agent.replaceHistory = history => { agent.state.messages = history; };
    agent.summarize = async (input, settings) => { summaries.push({ input: input.map(said), settings }); return summarize(input, settings); };
  } });
  return { ...fixture, summaries };
}
const autoEvents = packets => packets.map(packet => packet.event.type).filter(type => ['auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end'].includes(type));
const isSummary = line => line.startsWith('user:The earlier part of this conversation was summarized') && line.includes('UNIQUE_FACT_ALPHA 를 기억한다');

test('automatic compaction: a request that would pass the model’s limit summarizes the earlier turns first, then goes with the summary, the turns kept and its question', async () => {
  const { store, id, session, requests, packets, summaries } = autoSession(async index => text('ANSWER_' + index + ' ' + 'y'.repeat(2000)));
  session.start(long('UNIQUE_FACT_ALPHA 첫 질문')); await settle(session);
  // Under the limit: sent as it is.
  assert.deepEqual([requests.length, summaries.length], [1, 0]);
  session.start(long('둘째 질문')); await settle(session);
  // The summarizer got the earlier turn only; the question waiting to be sent stayed out.
  assert.equal(summaries.length, 1);
  assert.ok(summaries[0].input.join('\n').includes('UNIQUE_FACT_ALPHA 첫 질문') && summaries[0].input.join('\n').includes('ANSWER_1'));
  assert.ok(!summaries[0].input.join('\n').includes('둘째 질문'));
  // The same request went once, after the summary: summary, then its own question.
  assert.equal(requests.length, 2);
  assert.equal(requests[1].length, 2); assert.ok(isSummary(requests[1][0])); assert.ok(requests[1][1].startsWith('user:둘째 질문'));
  assert.ok(!requests[1].join('\n').includes('ANSWER_1') && !requests[1].join('\n').includes('x'.repeat(2400) + '\n'));
  // Every original record stays; the summary is one more, after the question it kept.
  const transcript = store.messages(id);
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'compaction', 'assistant']);
  assert.deepEqual([transcript[3].auto, transcript[3].firstKept, transcript[3].model], [true, 2, { provider: 'fixture', id: 'scripted' }]);
  assert.ok(transcript[3].tokensAfter < transcript[3].tokensBefore);
  assert.ok(said(transcript[4]).startsWith('assistant:ANSWER_2'));
  const second = packets.slice(packets.findLastIndex(p => p.event.type === 'run_start'));
  assert.deepEqual(autoEvents(second), ['auto_compaction_start', 'compacted', 'auto_compaction_end', 'run_end']);
  assert.deepEqual(second.find(p => p.event.type === 'auto_compaction_start').event.model, { provider: 'fixture', id: 'scripted' });
  assert.deepEqual([second.find(p => p.event.type === 'auto_compaction_end').event, second.at(-1).event.status], [{ type: 'auto_compaction_end', ok: true }, 'idle']);
  assert.equal(session.snapshot().autoCompacting, undefined);
  // The next question goes on from the summary without summarizing again.
  session.start('셋째 질문: 기억한 사실은?'); await settle(session);
  assert.equal(summaries.length, 1);
  assert.ok(isSummary(requests[2][0])); assert.deepEqual(requests[2].slice(1).map(line => line.slice(0, 12)), ['user:둘째 질문 x', 'assistant:AN', 'user:셋째 질문: ']);
  await session.close();
  // Reopened, the model's history is rebuilt from the same records. It has grown
  // past the limit again: the next summary folds the previous one in, so the fact goes on.
  const reopened = autoSession(async () => text('AFTER_RESTART'), { store, id });
  reopened.session.start('넷째 질문'); await settle(reopened.session);
  assert.equal(reopened.summaries.length, 1);
  assert.match(reopened.summaries[0].settings.previousSummary, /UNIQUE_FACT_ALPHA 를 기억한다/);
  assert.ok(isSummary(reopened.requests[0][0])); assert.equal(reopened.requests[0].at(-1), 'user:넷째 질문');
  assert.deepEqual(store.messages(id).map(m => m.role), ['user', 'assistant', 'user', 'compaction', 'assistant', 'user', 'assistant', 'user', 'compaction', 'assistant']);
  await reopened.session.close(); store.close();
});

test('automatic compaction: in the middle of a response, a tool result that would pass the limit is summarized before the next request; the turn’s call and result stay', async () => {
  const { store, id } = seeded();
  const tool = { name: 'probe', label: 'probe', description: 'probe', executionMode: 'sequential', parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { return { content: [{ type: 'text', text: 'RESULT ' + 'r'.repeat(1600) }], details: {} }; } };
  const { session, requests, summaries } = autoSession(async index => index === 1
    ? { content: [{ type: 'toolCall', id: 'call-a', name: 'probe', arguments: {} }], stopReason: 'toolUse' } : text('ANSWER_' + index), { limit: 2600, tools: [tool], store, id });
  session.start('페이지를 읽어줘'); await settle(session);
  assert.equal(summaries.length, 1);
  assert.equal(requests.length, 2);
  // The first request still fit and carried everything.
  assert.ok(requests[0][0].includes('UNIQUE_FACT_ALPHA 첫 질문'));
  assert.ok(isSummary(requests[1][0]));
  assert.deepEqual(requests[1].slice(1).map(line => line.slice(0, 16)), ['user:페이지를 읽어줘', 'assistant:call p', 'toolResult:RESUL']);
  const transcript = store.messages(id);
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'toolResult', 'compaction', 'assistant']);
  assert.equal(transcript[7].firstKept, 4);
  await session.close(); store.close();
});

test('automatic compaction: a summary that fails after a tool ran stops only the next request; the call, its result and the stage are kept', async () => {
  const { store, id } = seeded();
  let ran = 0;
  const tool = { name: 'probe', label: 'probe', description: 'probe', executionMode: 'sequential', parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { ran++; return { content: [{ type: 'text', text: 'RESULT ' + 'r'.repeat(1600) }], details: {} }; } };
  const { session, requests, packets, summaries } = autoSession(async index => index === 1
    ? { content: [{ type: 'toolCall', id: 'call-a', name: 'probe', arguments: {} }], stopReason: 'toolUse' } : text('NEVER'),
  { limit: 2600, tools: [tool], store, id, summarize: async () => { throw new Error('provider down'); } });
  session.start('페이지를 읽어줘'); await settle(session);
  // The first request went and its tool ran; the second was not sent.
  assert.deepEqual([requests.length, summaries.length, ran], [1, 1, 1]);
  const transcript = store.messages(id);
  assert.deepEqual(transcript.slice(4).map(m => [m.role, m.stopReason ?? null]), [['user', null], ['assistant', 'toolUse'], ['toolResult', null], ['assistant', 'error']]);
  assert.deepEqual([transcript.at(-1).errorCode, transcript.at(-1).contextFull], ['context_full', { reason: 'summary_failed', afterSteps: true }]);
  assert.ok(!transcript.some(m => m.role === 'compaction'));
  assert.equal(packets.findLast(p => p.event.type === 'run_end').event.status, 'errored');
  // A later response starts over: stopping before its first request says nothing ran.
  session.start('다음 질문'); await settle(session);
  assert.deepEqual(store.messages(id).at(-1).contextFull, { reason: 'summary_failed', afterSteps: false });
  await session.close(); store.close();
});

test('automatic compaction: the system prompt and tool definitions pi sends count, once, on either side of the limit; one that still does not fit after the summary is not sent', async () => {
  // As ModelRuntime converts: pi's leading system message, with the prompt and the tools, goes too.
  const { withAttachments } = await import('../src/runtime.mjs');
  const { requestTokens } = await import('../src/compaction.mjs');
  const { store: base, id: baseId } = seeded();
  const messagesOnly = requestTokens({ messages: [...base.messages(baseId), { role: 'user', content: [{ type: 'text', text: 'QUESTION' }] }] });
  base.close();
  const limit = messagesOnly + 1000;
  const run = async (systemPrompt, tools = []) => {
    const { store, id } = seeded(), declared = [];
    const fixture = autoSession(async (_index, context) => { declared.push((context.messages[0].toolsAdded || []).map(item => item.name)); return text('ANSWER'); },
      { limit, store, id, systemPrompt, tools, convert: list => withAttachments(list) });
    fixture.session.start('QUESTION'); await settle(fixture.session);
    const result = { requests: fixture.requests, summaries: fixture.summaries, declared, transcript: store.messages(id) };
    await fixture.session.close(); store.close();
    return result;
  };
  // 4,000 characters of instructions are 1,000 estimated tokens: exactly at the limit, sent whole.
  const at = await run('s'.repeat(4000));
  assert.deepEqual([at.summaries.length, at.requests.length, at.requests[0].length], [0, 1, 6]);
  assert.equal(at.requests[0][0], 'system:' + 's'.repeat(4000));
  // One character more passes it: summarized first, then sent with the instructions intact.
  const over = await run('s'.repeat(4001));
  assert.deepEqual([over.summaries.length, over.requests.length], [1, 1]);
  assert.equal(over.requests[0][0], 'system:' + 's'.repeat(4001));
  assert.ok(isSummary(over.requests[0][1])); assert.deepEqual(over.requests[0].slice(2), ['user:QUESTION']);
  // Tool definitions as pi declares them, counted once: at the limit, then one character over it.
  const probe = description => ({ name: 'probe', label: 'probe', description, parameters: { type: 'object', properties: {} }, async execute() { return { content: [], details: {} }; } });
  const declaration = description => JSON.stringify(new Agent({ streamFn: () => { throw new Error('never sent'); }, initialState: { systemPrompt: 'fixture', tools: [probe(description)] } }).state.messages[0].toolsAdded).length;
  const fits = 'd'.repeat(4000 - 'fixture'.length - declaration(''));
  assert.equal('fixture'.length + declaration(fits), 4000);
  const tooled = await run('fixture', [probe(fits)]);
  assert.deepEqual([tooled.summaries.length, tooled.requests.length, tooled.declared], [0, 1, [['probe']]]);
  const tooledOver = await run('fixture', [probe(fits + 'd')]);
  assert.deepEqual([tooledOver.summaries.length, tooledOver.requests.length, tooledOver.declared], [1, 1, [['probe']]]);
  assert.ok(isSummary(tooledOver.requests[0][1]));
  // Instructions larger than the limit by themselves: the summary is made and kept, but nothing is sent.
  const large = await run('s'.repeat(4 * limit));
  assert.deepEqual([large.summaries.length, large.requests.length], [1, 0]);
  assert.deepEqual(large.transcript.slice(4).map(m => m.role), ['user', 'compaction', 'assistant']);
  assert.deepEqual([large.transcript.at(-1).errorCode, large.transcript.at(-1).contextFull], ['context_full', { reason: 'still_too_large', afterSteps: false }]);
});

test('automatic compaction: a request is measured as it is sent, with its files’ content put in', async () => {
  const { store, id } = seeded();
  const file = { id: 'f'.repeat(32), name: 'notes.txt', kind: 'text', mimeType: 'text/plain', chars: 8000 };
  store.append(id, { role: 'user', content: [{ type: 'text', text: '파일을 봐줘' }], files: [file] });
  store.append(id, { role: 'assistant', content: [{ type: 'text', text: 'ANSWER' }], stopReason: 'stop' });
  // As ModelRuntime's conversion does: the stored file text follows the question.
  const convert = list => list.filter(message => ['user', 'assistant', 'toolResult'].includes(message.role)).map(message => message.files
    ? { ...message, files: undefined, content: [...message.content, { type: 'text', text: 'F'.repeat(message.files[0].chars) }] } : message);
  const { session, requests, summaries } = autoSession(async () => text('DONE'), { limit: 3000, store, id, convert });
  session.start('QUESTION'); await settle(session);
  assert.equal(summaries.length, 1);
  assert.ok(isSummary(requests[0][0])); assert.deepEqual(requests[0].slice(1), ['user:QUESTION']);
  await session.close(); store.close();
});

test('automatic compaction: when the turn being answered is too large by itself, the summary is kept but the request is not sent', async () => {
  const { store, id } = seeded();
  const { session, requests, packets, summaries } = autoSession(async () => text('NEVER'), { limit: 2000, store, id });
  session.start('LARGE_QUESTION ' + 'q'.repeat(8000)); await settle(session);
  assert.deepEqual([summaries.length, requests.length], [1, 0]);
  const transcript = store.messages(id);
  assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'compaction', 'assistant']);
  assert.deepEqual([transcript[5].firstKept, transcript.at(-1).stopReason, transcript.at(-1).errorCode, transcript.at(-1).contextFull],
    [4, 'error', 'context_full', { reason: 'still_too_large', afterSteps: false }]);
  assert.deepEqual(packets.find(p => p.event.type === 'auto_compaction_end').event, { type: 'auto_compaction_end', ok: true });
  assert.equal(packets.findLast(p => p.event.type === 'run_end').event.status, 'errored');
  await session.close(); store.close();
});

test('automatic compaction: a failed, empty, not shorter or unsaved summary sends nothing, keeps every record and the waiting messages, and is not retried in that response', async () => {
  for (const kind of ['failed', 'empty', 'longer', 'unsaved']) {
    const { store, id } = seeded(); let release;
    const gate = new Promise(resolve => { release = resolve; });
    let behave = kind;
    const { session, requests, packets, summaries } = autoSession(async index => text('ANSWER_' + index), { limit: 2000, store, id, summarize: async () => {
      await gate;
      if (behave === 'failed') throw new Error('provider down');
      return behave === 'empty' ? '  ' : behave === 'longer' ? 'S'.repeat(12000) : 'SUMMARY: UNIQUE_FACT_ALPHA 를 기억한다';
    } });
    const append = store.append.bind(store);
    if (kind === 'unsaved') store.append = (sessionId, record, options) => { if (options?.atomic) throw new Error('disk full'); return append(sessionId, record, options); };
    session.start('QUESTION');
    await until(() => summaries.length === 1);
    assert.equal(session.enqueue({ requestId: 'queued-wait-1', text: 'QUEUED' }, 'window'), 'queue');
    release(); await settle(session);
    // Nothing went to the model; one attempt; the response stopped and says why.
    assert.deepEqual([requests.length, summaries.length], [0, 1], kind);
    const transcript = store.messages(id);
    assert.deepEqual(transcript.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'], kind);
    const code = { failed: 'summary_failed', empty: 'summary_failed', longer: 'no_reduction', unsaved: 'save_failed' }[kind];
    assert.deepEqual([said(transcript[4]), transcript[5].stopReason, transcript[5].errorCode, transcript[5].contextFull],
      ['user:QUESTION', 'error', 'context_full', { reason: code, afterSteps: false }], kind);
    assert.ok(!transcript.some(m => m.role === 'compaction'), kind);
    assert.deepEqual(packets.find(p => p.event.type === 'auto_compaction_end').event, { type: 'auto_compaction_end', ok: false, code }, kind);
    assert.equal(packets.at(-1).event.type === 'run_end' ? packets.at(-1).event.status : packets.findLast(p => p.event.type === 'run_end').event.status, 'errored', kind);
    // The message waiting behind it is kept and waits for the user.
    assert.deepEqual([session.held, store.pendingMessages(id).map(item => item.text)], ['errored', ['QUEUED']], kind);
    if (kind === 'failed') {
      // Going on is the user's: resumed, the queued message tries again and gets through.
      behave = 'ok'; store.append = append;
      session.resume('window'); await settle(session, () => !session.pending.length);
      assert.deepEqual([requests.length, summaries.length], [1, 2]);
      assert.ok(isSummary(requests[0][0])); assert.equal(requests[0].at(-1), 'user:QUEUED');
      assert.deepEqual(store.messages(id).slice(-3).map(m => m.role), ['user', 'compaction', 'assistant']);
    }
    await session.close(); store.close();
  }
});

test('automatic compaction: stopping while it summarizes cancels it; nothing is sent or stored, a steer it took and the queue wait', async () => {
  const { store, id } = seeded();
  let started = false;
  const { session, requests, packets, summaries } = autoSession(async index => text('ANSWER_' + index), { limit: 2000, store, id,
    summarize: (_input, { signal }) => { started = true; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })))); } });
  session.start('QUESTION');
  await until(() => started);
  // A window opening now sees the summary in progress, inside the running response.
  const snapshot = session.snapshot();
  assert.deepEqual([snapshot.autoCompacting, snapshot.session.status, snapshot.compacting, snapshot.activeModel], [true, 'running', false, { provider: 'fixture', id: 'scripted' }]);
  // The response is still the one running: a steer joins it, a queued message waits.
  assert.equal(session.steer({ requestId: 'steer-during-1', text: 'STEER' }, 'window'), 'steer');
  assert.equal(session.enqueue({ requestId: 'queued-during-1', text: 'QUEUED' }, 'window'), 'queue');
  session.interrupt(); await settle(session);
  assert.deepEqual([requests.length, summaries.length], [0, 1]);
  const transcript = store.messages(id);
  assert.deepEqual(transcript.slice(4).map(m => [m.role, m.stopReason ?? null]), [['user', null], ['assistant', 'aborted']]);
  assert.ok(!transcript.some(m => m.role === 'compaction'));
  assert.deepEqual(packets.find(p => p.event.type === 'auto_compaction_end').event, { type: 'auto_compaction_end', ok: false, code: 'cancelled' });
  assert.equal(packets.findLast(p => p.event.type === 'run_end').event.status, 'interrupted');
  assert.deepEqual([session.held, store.pendingMessages(id).map(item => [item.text, item.mode])], ['interrupted', [['STEER', 'queue'], ['QUEUED', 'queue']]]);
  assert.equal(session.snapshot().autoCompacting, undefined);
  await session.close(); store.close();
});

test('automatic compaction: a steer sent while it summarizes joins the response after it; a model whose limit is not known is never compacted', async () => {
  const { store, id } = seeded(); let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { session, requests, summaries } = autoSession(async index => text('ANSWER_' + index), { limit: 2000, store, id,
    summarize: async () => { await gate; return 'SUMMARY: UNIQUE_FACT_ALPHA 를 기억한다'; } });
  session.start('QUESTION');
  await until(() => summaries.length === 1);
  assert.equal(session.steer({ requestId: 'steer-during-2', text: 'STEER_DURING' }, 'window'), 'steer');
  release(); await settle(session, () => !session.pending.length);
  assert.equal(summaries.length, 1);
  assert.equal(requests.length, 2);
  assert.ok(isSummary(requests[0][0])); assert.equal(requests[0].at(-1), 'user:QUESTION');
  assert.deepEqual(requests[1].slice(-2), ['assistant:ANSWER_1', 'user:STEER_DURING']);
  assert.deepEqual(store.messages(id).slice(4).map(m => m.role), ['user', 'compaction', 'assistant', 'user', 'assistant']);
  await session.close(); store.close();
  // No known limit (a local server, a catalog without one): sent whole, never summarized on a guess.
  const unknown = seeded();
  const plain = autoSession(async () => text('WHOLE'), { limit: null, store: unknown.store, id: unknown.id });
  plain.session.start(long('셋째 질문', 40000)); await settle(plain.session);
  assert.deepEqual([plain.summaries.length, plain.requests.length, plain.requests[0].length], [0, 1, 5]);
  await plain.session.close(); unknown.store.close();
});

test('automatic compaction: an edit before its summary drops it and the edited question summarizes again; a branch keeps it', async () => {
  const { store, id, session, requests, summaries } = autoSession(async index => text('ANSWER_' + index + ' ' + 'y'.repeat(2000)));
  session.start(long('UNIQUE_FACT_ALPHA 첫 질문')); await settle(session);
  session.start(long('둘째 질문')); await settle(session);
  assert.deepEqual(store.messages(id).map(m => m.role), ['user', 'assistant', 'user', 'compaction', 'assistant']);
  // A branch at the answer after the summary starts from the same summarized history.
  const branch = session.branch({ revision: store.get(id).revision, index: 4, requestId: 'branch-auto-1' });
  const side = autoSession(async () => text('BRANCH_ANSWER'), { store, id: branch.id });
  side.session.start('가지 질문'); await settle(side.session);
  assert.ok(isSummary(side.requests[0][0])); assert.equal(side.summaries.length, 0);
  await side.session.close();
  // Editing the question the summary kept rewrites from there: the summary goes with
  // the replaced history, and the edited question is too long again, so it is summarized again.
  session.edit({ revision: store.get(id).revision, index: 2, text: long('고친 둘째 질문') }, 'window'); await settle(session);
  assert.equal(summaries.length, 2);
  assert.ok(isSummary(requests.at(-1)[0])); assert.ok(requests.at(-1).at(-1).startsWith('user:고친 둘째 질문'));
  assert.deepEqual(store.messages(id).map(m => m.role), ['user', 'assistant', 'user', 'compaction', 'assistant']);
  assert.ok(said(store.messages(id)[2]).startsWith('user:고친 둘째 질문'));
  await session.close(); store.close();
});

test('automatic compaction: the shortened request declares the system prompt, its sections and the tools as they are now, once', async () => {
  const { store, id } = seeded();
  store.append(id, { role: 'user', content: 'NOW' });
  const agent = { subscribe() { return () => {}; }, clearAllQueues() {}, abort() {}, contextLimit: () => 2000, replaceHistory() {}, async summarize() { return 'SUMMARY'; } };
  const session = new AgentSession(store, id, () => agent);
  const tool = name => ({ name, description: 'tool ' + name, parameters: { type: 'object' } });
  // pi's transcript: the first system message, and a later one that changed the tools and a section.
  const head = { role: 'system', content: 'PROMPT', toolsAdded: [tool('a')], timestamp: 0 };
  const later = { role: 'system', content: '', toolsAdded: [tool('b')], toolsRemoved: [{ name: 'a' }], sections: { note: 'NOTE' }, timestamp: 5 };
  const history = session.history(store.messages(id));
  const update = await session.beforeRequest({ context: { tools: [tool('b')], messages: [head, ...history.slice(0, 2), later, ...history.slice(2)] } }, new AbortController().signal);
  const sent = update.context.messages;
  assert.deepEqual(sent.map(m => m.role), ['system', 'user', 'user']);
  assert.deepEqual([sent[0].content, sent[0].sections, sent[0].toolsAdded.map(item => item.name), sent[0].toolsRemoved], ['PROMPT', { note: 'NOTE' }, ['b'], undefined]);
  assert.ok(sent[1].compactionSummary); assert.equal(sent[2].content, 'NOW');
  await session.close(); store.close();
});

test('automatic compaction: at most three times in one response; past that the request is not sent', async () => {
  const store = new SessionStore(mkdtempSync(join(tmpdir(), 'beside-session-auto-cap-')));
  const { id } = store.create({ provider: 'fixture', id: 'cap' });
  let calls = 0, listener, sent = null;
  // Asks before its one request, as pi does, with the history it holds.
  const agent = { subscribe(fn) { listener = fn; return () => {}; }, clearAllQueues() {}, abort() {}, contextLimit: () => 300,
    replaceHistory() {}, async summarize() { calls++; return 'SUMMARY ' + calls; },
    async prompt(text) {
      listener({ type: 'message_end', message: { role: 'user', content: text } });
      sent = await agent.prepareRequest({ context: { tools: [], messages: session.history(store.messages(id)) } }, new AbortController().signal);
      listener({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stopReason: 'stop' } });
    } };
  const session = new AgentSession(store, id, () => agent);
  const turn = n => [{ role: 'user', content: long('Q' + n + 'a') }, { role: 'assistant', content: [{ type: 'text', text: long('A' + n + 'a') }], stopReason: 'stop' },
    { role: 'user', content: long('Q' + n + 'b') }, { role: 'assistant', content: [{ type: 'text', text: long('A' + n + 'b') }], stopReason: 'stop' }, { role: 'user', content: 'NOW' + n }];
  const ask = () => session.beforeRequest({ context: { tools: [], messages: session.history(store.messages(id)) } }, new AbortController().signal);
  for (let n = 1; n <= 3; n++) {
    for (const record of turn(n)) store.append(id, record);
    const update = await ask();
    assert.equal(update.context.messages[0].compactionSummary, true); assert.equal(update.context.messages.at(-1).content, 'NOW' + n);
  }
  for (const record of turn(4)) store.append(id, record);
  await assert.rejects(ask(), error => error.code === 'limit_reached');
  assert.deepEqual([calls, session.autoStop, store.messages(id).filter(m => m.role === 'compaction').length], [3, { reason: 'limit_reached', afterSteps: true }, 3]);
  // The count is per response: the next one may summarize again.
  session.start('NOW5'); await session.active;
  assert.deepEqual([calls, sent.context.messages[0].compactionSummary, sent.context.messages.at(-1).content, session.autoStop], [4, true, 'NOW5', null]);
  // A request that fits is left as it is.
  assert.equal(await session.beforeRequest({ context: { tools: [], messages: [{ role: 'user', content: 'short' }] } }, new AbortController().signal), undefined);
  await session.close(); store.close();
});

test('models without browser tools refuse attached tabs before accepting a message', () => {
  const { store, session, agent } = setup(() => assert.fail('unexpected dispatch'));
  agent.acceptsTabs = () => false;
  assert.throws(() => session.start('compare', 'window', ['ref-1']), { code: 'tools_unsupported' });
  assert.throws(() => session.enqueue({ requestId: 'queue-request', text: 'compare', tabs: ['ref-1'] }, 'window'),
    { code: 'tools_unsupported' });
  assert.equal(store.messages(session.id).length, 0);
  assert.equal(session.pendingState().pending.length, 0);
  store.close();
});

test('an unknown price stays unknown in partial responses and saved history, explicit zero is preserved', async () => {
  const { store, session, agent } = setup(async (_text, emit) => {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop',
      timestamp: Date.now(), usage: { input: 1, output: 1, cost: { total: 0 } } };
    emit({ type: 'message_start', message });
    emit({ type: 'message_end', message });
    assert.equal(message.usage.cost.total, 0);
  });
  const partials = [];
  session.subscribe(({ event }) => { if (event.type === 'message_start') partials.push(event.message.usage.cost); });
  for (const known of [false, true]) {
    agent.priceKnown = () => known;
    session.start('price'); await session.active;
  }
  assert.deepEqual(partials, [null, { total: 0 }]);
  assert.deepEqual(store.messages(session.id).map(message => message.usage.cost), partials);
  store.close();
});
