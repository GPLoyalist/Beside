import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createConversationServer } from '../src/server.mjs';
import { browserTurn } from '../src/browser-bridge.mjs';
import { withAttachments } from '../src/runtime.mjs';
import { createAiReadAdapter } from '../src/control/ai-read.mjs';
import { createAiTaskAdapter } from '../src/control/ai-task.mjs';
import { createAiWriteAdapter } from '../src/control/ai-write.mjs';
import { startControlBroker } from '../src/control/broker.mjs';

export const MODEL = { provider: 'openai', id: 'synthetic' };
export const ACCOUNT = '11111111-1111-4111-8111-111111111111';
export const SECRET = 'SYNTHETIC_WRITE_SECRET';
export const ANSWER = '합성 응답\n두 번째 줄';
const message = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
export function writeRuntime({ browserRequest = null } = {}) {
  const agents = new Map(), calls = { create: 0, prompt: 0, browser: 0 };
  const runtime = {
    resolve(model) {
      if (model?.id !== MODEL.id || !['openai', 'beside-chatgpt'].includes(model.provider) || model.provider === 'beside-chatgpt' && model.profileId !== ACCOUNT) throw new Error(SECRET);
      return model;
    },
    thinkingLevels: () => ['off', 'high'],
    catalog: () => [{ ...MODEL, name: '합성 모델', thinkingLevels: ['off', 'high'], reasoning: true, images: false }],
    canDispatch: () => true,
    acceptsImages: () => false,
    ...(browserRequest ? { browser: { request: browserRequest } } : {}),
    createAgent({ sessionId, readFile }) {
      calls.create++;
      const turn = browserTurn({ async request(...args) { calls.browser++; if (browserRequest) return browserRequest(...args); throw new Error(SECRET); } });
      let emit, release;
      const agent = {
        aborts: 0, prompts: [], modelInputs: [], history: [], steering: [], clears: 0, state: {}, browserTools: turn.tools,
        steer(message) { agent.steering.push(message); },
        clearSteeringQueue() { agent.steering = []; },
        async deliverSteers() {
          for (const entry of agent.steering.splice(0)) {
            agent.history.push(entry);
            agent.modelInputs.push(await withAttachments(agent.history, readFile));
            emit({ type: 'message_end', message: entry });
          }
        },
        acceptsImages: model => runtime.acceptsImages(model),
        subscribe(listener) { emit = listener; return () => {}; },
        thinkingLevels: runtime.thinkingLevels, canDispatch: () => true,
        beginBrowserTurn: (context, attachments) => turn.begin(context, attachments), endBrowserTurn: () => turn.end(),
        async prompt(text) {
          const gate = new Promise(resolve => { release = resolve; });
          calls.prompt++; agent.prompts.push(text);
          agent.history.push(typeof text === 'string' ? { role: 'user', content: text } : text);
          agent.modelInputs.push(await withAttachments(agent.history, readFile));
          emit({ type: 'message_end', message: typeof text === 'string' ? { role: 'user', content: text } : text });
          emit({ type: 'message_start', message: message('작성 중') });
          emit({ type: 'message_update', message: message('작성 중…'), assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '…' } });
          await gate;
          emit({ type: 'message_end', message: agent.failOutput ? { role: 'assistant', content: [], stopReason: 'error', errorMessage: SECRET } : message(ANSWER) });
        },
        finish() { release?.(); },
        fail() { agent.failOutput = true; release?.(); },
        abort() { agent.aborts++; release?.(); }, clearAllQueues() { agent.clears++; },
        replaceHistory() {},
        summarize(_input, { signal }) {
          return new Promise((_, reject) => {
            if (signal.aborted) reject(new Error(SECRET));
            else signal.addEventListener('abort', () => reject(new Error(SECRET)), { once: true });
          });
        },
      };
      agents.set(sessionId, agent); return agent;
    },
  };
  return { runtime, agents, calls };
}

// A real service/store/broker, with inference only replaced. No profile/auth.
export async function createWriteFixture(t, { taskWindow = null, taskRelease = null, browserRequest = null, brokerLimits = {} } = {}) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'beside-ai-write-'));
  const mock = writeRuntime({ browserRequest }), app = createConversationServer({ directory: join(root, 'sessions'), runtime: mock.runtime, taskWindow, taskRelease });
  const connection = await app.listen(0), state = { value: 'ready' };
  const aiRead = createAiReadAdapter(() => ({ state: state.value, read: app.read }));
  const aiWrite = createAiWriteAdapter(() => ({ state: state.value, write: app.write }));
  const effect = { after: null };
  const directory = join(root, 'control');
  const broker = await startControlBroker({ directory, limits: brokerLimits, profile: { id: 'd'.repeat(32), idSource: 'profile' }, aiRead,
    aiTask: createAiTaskAdapter(() => ({ state: state.value, task: app.task })),
    aiWrite(method, params, timing) { const answer = aiWrite(method, params, timing); effect.after?.(); return answer; },
    browser: { state: () => 'ready', identity: async () => ({ profileName: 'Synthetic' }), windows: async () => [] } });
  t.after(async () => { for (const agent of mock.agents.values()) agent.finish(); await broker.close(); await app.close(); });
  const headers = { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' };
  const gui = (path, options = {}) => fetch(connection.origin + path, { ...options, headers });
  return { ...mock, root, directory, app, connection, gui, broker, aiRead, aiWrite, state, effect };
}

export function cli(args, { directory, input, json = true, openInput = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../cli/beside.mjs', import.meta.url)), ...args, ...(json ? ['--json'] : [])],
      { env: { ...process.env, BESIDE_CONTROL_DIR: directory }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Synthetic CLI deadline')); }, 12000);
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {}); child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try { resolve({ code, stdout, stderr, ...(json ? { json: JSON.parse(stdout) } : {}) }); } catch (error) { reject(error); }
    });
    if (!openInput) child.stdin.end(input);
  });
}

export async function subscriber(t, connection, id) {
  const ws = new WebSocket(connection.origin.replace('http:', 'ws:') + '/agents/chat', { origin: connection.origin });
  const packets = [], listeners = new Set();
  ws.on('message', bytes => {
    const packet = JSON.parse(bytes); packets.push(packet);
    if (packet.op === 'ready') ws.send(JSON.stringify({ type: 'subscribe', sessionId: id }));
    for (const listener of listeners) listener();
  });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: connection.token })));
  t.after(() => ws.terminate());
  const wait = predicate => new Promise((resolve, reject) => {
    const done = () => { const row = packets.find(predicate); if (row) { clearTimeout(timer); listeners.delete(done); resolve(row); } };
    const timer = setTimeout(() => { listeners.delete(done); reject(new Error('Synthetic GUI event deadline')); }, 3000);
    listeners.add(done); done();
  });
  await wait(packet => packet.op === 'snapshot');
  return { packets, wait, send: value => ws.send(JSON.stringify(value)) };
}
