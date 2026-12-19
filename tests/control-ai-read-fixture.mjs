import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createConversationServer } from '../src/server.mjs';
import { SessionStore } from '../src/store.mjs';
import { createAiReadAdapter } from '../src/control/ai-read.mjs';

export const MODEL = { provider: 'openai', id: 'synthetic' };
export const ACCOUNT = '01e78ab2-0111-4444-8888-010101010101';
export const SECRET = 'SYNTHETIC_PRIVATE_PAYLOAD';
export const QUESTION = '  ' + '한글자료'.normalize('NFD') + '\n\n그대로 보존';
const ANSWER = '첫 문단 **굵은 답변**\n\n두 번째 문단 [표시 링크](https://example.invalid/HIDDEN_LINK_TARGET)\n\n```text\n  들여쓰기\n    보존\n```';
export const answer = (value, metadata = {}) => ({ role: 'assistant', stopReason: 'stop', content: [
  { type: 'text', text: value }, { type: 'thinking', thinking: `${SECRET}_THINKING`, thinkingSignature: `${SECRET}_ENCRYPTED` },
], diagnostics: { token: `${SECRET}_DIAGNOSTICS` }, ...metadata });

// This fixture writes to a newly created test directory, before that directory
// is handed to the conversation service. It never imports native auth.
export function seedAiReadStore(directory) {
  const store = new SessionStore(directory);
  try {
    const cold = store.create({ ...MODEL, apiKey: `${SECRET}_MODEL_KEY` }, '합성 대화');
    store.append(cold.id, { role: 'user', content: QUESTION, delivery: { id: 'already_delivered' },
      files: [{ path: `/private/synthetic/${SECRET}`, name: `${SECRET}_FILENAME` }], attachments: [{ url: `file:///${SECRET}` }] });
    store.append(cold.id, answer(ANSWER));
    const branch = store.branch(cold.id, { index: 1, revision: 0 });
    store.append(cold.id, { role: 'toolResult', content: [{ type: 'text', text: `${SECRET}_TOOL` }], details: { token: SECRET } });
    store.append(cold.id, { role: 'compaction', summary: `${SECRET}_SUMMARY`, timestamp: 1 }, { atomic: true });
    store.append(cold.id, { role: 'user', content: '요약 뒤의 질문' });
    store.append(cold.id, answer('', { stopReason: 'error', errorMessage: `${SECRET}_PROVIDER_ERROR` }));
    store.setPendingMessages(cold.id, ['already_delivered', 'pending_fixture'].map(id => ({ id, mode: 'steer', text: `${SECRET}_PENDING`, files: [], tabs: [] })));

    const edited = store.create(MODEL, '수정 대화');
    store.append(edited.id, { role: 'user', content: 'ARCHIVED_EDIT_ONLY' });
    store.rewrite(edited.id, { revision: 0, keep: 0, message: { role: 'user', content: '수정된 질문' } });
    const empty = store.create(MODEL, '빈 대화');
    const live = store.create(MODEL, '실행 상태 검사');
    return { cold, branch, edited, empty, live };
  } finally { store.close(); }
}

export function mockRuntime() {
  const calls = { init: 0, close: 0, catalog: 0, snapshot: 0, canDispatch: 0, createAgent: 0, prompt: 0 };
  const auth = { state: 'connected', activeProfileId: ACCOUNT, profiles: [
    { id: ACCOUNT, displayName: '합성 계정', state: 'connected', epoch: 2, accessToken: `${SECRET}_ACCESS`, refreshToken: `${SECRET}_REFRESH` },
  ], token: SECRET };
  const catalog = [
    { ...MODEL, name: '합성 API 모델', keyEntered: true, reasoning: true, thinkingLevels: ['off', 'high'], images: true },
    { ...MODEL, id: 'missing-key', name: '키 없는 모델', keyEntered: false, reasoning: false, thinkingLevels: ['off'], images: false },
    { provider: 'beside-chatgpt', id: 'cached', profileId: ACCOUNT, name: '합성 구독 모델', keyEntered: true, thinkingLevels: ['off'], token: SECRET },
    { provider: 'beside-local', id: ACCOUNT, name: '합성 로컬 모델', keyEntered: true, thinkingLevels: ['off'], baseUrl: `http://example.invalid/${SECRET}`, key: SECRET },
  ];
  let finish;
  const task = new Promise(resolve => { finish = resolve; });
  const forbidden = () => { throw new Error(`Unexpected fixture side effect ${SECRET}`); };
  const runtime = {
    connections: { snapshot: () => ({ available: true, persistent: false, local: [] }) },
    async init() { calls.init++; },
    async close() { calls.close++; },
    catalog() { calls.catalog++; return catalog; },
    canDispatch(item) { calls.canDispatch++; return item.keyEntered; },
    refreshChatGPTModels: forbidden, setKey: forbidden,
    auth: { snapshot() { calls.snapshot++; return auth; }, startLogin: forbidden, getRequestAuth: forbidden },
    chatgpt: { catalogs: new Map([[ACCOUNT, { epoch: 2 }]]) },
    createAgent() {
      calls.createAgent++;
      let emit;
      return { subscribe(listener) { emit = listener; return () => {}; }, acceptsImages: () => true,
        async prompt(text) {
          calls.prompt++;
          emit({ type: 'message_end', message: { role: 'user', content: text } });
          emit({ type: 'message_start', message: answer('진행 중인 답변') });
          emit({ type: 'tool_execution_start', toolCallId: SECRET, toolName: 'test_tool' });
          await task;
          emit({ type: 'message_end', message: answer('완료한 답변') });
        }, abort: finish };
    },
  };
  return { runtime, catalog, auth, calls, finish };
}

export function createReadFixture(t, { seed = seedAiReadStore, mock = mockRuntime() } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'beside-p04-ai-read-'));
  const rows = seed?.(directory);
  const app = createConversationServer({ directory, runtime: mock.runtime });
  let closing;
  const close = () => closing ??= app.close();
  t.after(async () => { mock.finish(); await close(); });
  const run = createAiReadAdapter(() => ({ state: app.read.state(), read: app.read }));
  return { ...mock, ...rows, app, directory, run, close };
}

// Exercise the actual read facade without opening a listener or initializing
// runtime/auth. Only startup readiness is supplied by this test-only shim;
// close() still exposes the real stopping/closed state.
export function createOfflineReadFixture(t, options) {
  const fixture = createReadFixture(t, options);
  const read = { ...fixture.app.read, state: () => {
    const state = fixture.app.read.state();
    return state === 'starting' ? 'ready' : state;
  } };
  return { ...fixture, read, run: createAiReadAdapter(() => ({ state: read.state(), read })) };
}

export function digestStore(directory) {
  const paths = readdirSync(directory, { recursive: true, withFileTypes: true });
  return paths.filter(entry => entry.isFile() && !entry.name.endsWith('-shm')).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, createHash('sha256').update(readFileSync(path)).digest('hex')];
  }).sort();
}

export function panelConnection(t, { origin, token }, id) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/agents/chat', { origin });
  t.after(() => ws.terminate());
  const wait = predicate => new Promise((resolve, reject) => {
    const cleanup = () => { ws.off('message', onMessage); ws.off('error', onError); };
    const onMessage = bytes => {
      const packet = JSON.parse(bytes);
      if (predicate(packet)) { cleanup(); resolve(packet); }
    };
    const onError = error => { cleanup(); reject(error); };
    ws.on('message', onMessage); ws.on('error', onError);
  });
  const send = command => ws.send(JSON.stringify(command));
  const snapshot = wait(packet => packet.op === 'snapshot');
  ws.once('open', () => send({ type: 'auth', token }));
  void wait(packet => packet.op === 'ready').then(() => send({ type: 'subscribe', sessionId: id }));
  return { send, wait, snapshot };
}
