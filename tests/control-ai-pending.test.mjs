import { once } from "node:events";
import { WebSocket } from "ws";
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionStore } from '../src/store.mjs';
import { createConversationServer } from '../src/server.mjs';
import { createWriteFixture, cli, MODEL, subscriber } from './control-ai-write-fixture.mjs';

const WINDOW = 'w' + 'a'.repeat(16), TAB = 't' + 'a'.repeat(16);
async function until(check) {
  for (let i = 0; i < 300; i++) { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Explicit synthetic pending gate not reached');
}
function ok(value) { assert.equal(value.code, 0, value.stderr + value.stdout); return value.json.result; }
async function setup(t) {
  let closed = false, captures = 0, validationGate = null;
  const owners = new Map(), released = [], contexts = [];
  const f = await createWriteFixture(t, {
    taskWindow: async (window, input) => {
      if (validationGate) { const gate = validationGate; validationGate = null; gate.enter(); await gate.wait; }
      if (closed || window !== WINDOW) return { error: 'window_not_found' };
      if (input) { owners.set(input.owner, input.tabs); return { context: 'private-task-window', tabs: input.tabs.map(() => 'ref-' + randomUUID()) }; }
      return { context: 'private-task-window' };
    },
    taskRelease: owner => { released.push(owner); owners.delete(owner); },
    browserRequest: async (op, context, args) => {
      if (op === 'capture') throw new Error('Must never borrow selected tab');
      if (op === 'attach-capture') {
        assert.equal(context, 'private-task-window'); assert.ok(owners.has(args.owner)); captures++;
        return { scope: 'attachment-scope', pages: [{ page: 'p1', name: 'Source', url: 'https://source.example/', available: true }] };
      }
      if (op === 'attach-release') return {};
      throw new Error('Unexpected browser operation');
    },
  });
  const accepted = await f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'FIRST' }, { create: true, deadline: Date.now() + 5000 });
  const agent = await until(() => f.agents.get(accepted.id)); await until(() => agent.prompts.length);
  const begin = agent.beginBrowserTurn;
  agent.beginBrowserTurn = (context, tabs) => { contexts.push(context); return begin(context, tabs); };
  return { ...f, id: accepted.id, agent, owners, released, contexts, get captures() { return captures; }, closeWindow() { closed = true; },
    pauseValidation() {
      let release, enter;
      const wait = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
      validationGate = { wait, enter }; return { release, entered };
    } };
}

test('steer delivery and queued next turn share exact task scope; replay and GUI list agree', async t => {
  const f = await setup(t), requestId = randomUUID();
  const steer = ok(await cli(['session', 'steer', f.id, '--text', 'DIRECTION'], f));
  assert.equal(steer.status, 'steer'); assert.equal('runId' in steer, false);
  const args = ['session', 'queue', f.id, '--text', 'NEXT', '--request-id', requestId];
  const queued = ok(await cli(args, f)); assert.equal(queued.pendingId, requestId); assert.deepEqual(ok(await cli(args, f)), queued);
  const panel = await subscriber(t, f.connection, f.id);
  const list = ok(await cli(['session', 'pending', f.id], f));
  assert.deepEqual(list.pending, panel.packets.find(p => p.op === 'snapshot').pending);
  assert.equal(JSON.stringify(panel.packets).includes('private-task-window'), false);
  assert.equal(list.pending.length, 2);
  await f.agent.deliverSteers();
  assert.equal(f.agent.prompts.length, 1);
  const transcript = ok(await cli(['session', 'show', f.id], f)).messages;
  assert.ok(JSON.stringify(transcript).includes('DIRECTION'));
  assert.deepEqual(transcript.find(item => item.text === 'DIRECTION').delivery, { id: steer.pendingId, mode: 'steer' });
  f.agent.finish(); await until(() => f.agent.prompts.length === 2);
  assert.equal(f.contexts[0].taskContext, 'private-task-window');
  assert.equal(f.agent.prompts[1].delivery.id, requestId);
  assert.equal(f.agent.prompts[1].content[0].text, 'NEXT');
  f.agent.finish();
  assert.equal(f.calls.prompt, 2);
  assert.equal(ok(await cli(['session', 'pending', f.id], f)).pending.length, 0);
  const gone = await cli(['session', 'pending', f.id, '--action', 'cancel', '--pending', requestId], f);
  assert.equal(gone.json.ok, false); assert.equal(gone.json.error.details.reason, 'pending_gone');
});

test('GUI text queues keep string context; restart list creates no agent and CLI resume keeps held', async t => {
  const f = await createWriteFixture(t);
  const row = f.app.write.create(MODEL);
  f.app.write.start(row.id, 'GUI_FIRST', 'gui-window');
  const agent = await until(() => f.agents.get(row.id)); await until(() => agent.prompts.length);
  const pending = ok(await cli(['session', 'queue', row.id, '--text', 'GUI_NEXT'], f));
  // The CLI supplies no arbitrary GUI context; the existing GUI can Resume its own queue.
  ok(await cli(['session', 'pending', row.id, '--action', 'cancel', '--pending', pending.pendingId], f));
  agent.finish();
  const directory = join(f.root, 'restart-store'), store = new SessionStore(directory);
  const saved = store.create(MODEL), pendingId = randomUUID();
  store.setPendingMessages(saved.id, [{ id: pendingId, mode: 'queue', text: 'HELD_AFTER_RESTART', files: [], tabs: [], createdAt: Date.now() }]);
  store.close();
  const before = f.calls.create, restarted = createConversationServer({ directory, runtime: f.runtime });
  await restarted.listen(0); t.after(() => restarted.close());
  const snapshot = await restarted.task.pending({ id: saved.id, action: 'list' }, { deadline: Infinity });
  assert.equal(snapshot.held, 'restart'); assert.equal(snapshot.pending[0].id, pendingId); assert.equal(f.calls.create, before);
  await assert.rejects(restarted.task.pending({ id: saved.id, action: 'resume' }, { deadline: Infinity }), error => error.code === 'task_scope_lost');
  assert.equal(f.calls.create, before);
});

test('queued file/tab lifetime survives stop and resume; cancel releases only owned refs', async t => {
  const f = await setup(t), path = join(f.root, 'source with spaces.txt'); writeFileSync(path, 'ORIGINAL_PENDING_CONTENT');
  const peer = ok(await cli(['session', 'new', '--provider', MODEL.provider, '--model', MODEL.id], f));
  const row = ok(await cli(['session', 'queue', f.id, '--text', 'QUEUED_FILE', '--file', path, '--tab', TAB], f));
  writeFileSync(path, 'CHANGED_ON_DISK');
  assert.equal(f.owners.size, 1); assert.equal(f.released.length, 0);
  const cancel = ok(await cli(['session', 'queue', f.id, '--text', 'CANCEL_ME', '--tab', TAB], f));
  ok(await cli(['session', 'pending', f.id, '--action', 'cancel', '--pending', cancel.pendingId], f));
  await until(() => f.owners.size === 1);
  ok(await cli(['session', 'stop', f.id], f));
  const held = ok(await cli(['session', 'pending', f.id], f)); assert.equal(held.held, 'interrupted'); assert.equal(held.pending[0].id, row.pendingId);
  ok(await cli(['session', 'pending', f.id, '--action', 'resume'], f));
  await until(() => f.agent.prompts.length === 2);
  assert.equal(f.captures, 1); assert.equal(f.contexts[0].taskContext, 'private-task-window');
  assert.ok(JSON.stringify(f.agent.modelInputs.at(-1)).includes('ORIGINAL_PENDING_CONTENT'));
  assert.ok(!JSON.stringify(f.agent.modelInputs.at(-1)).includes('CHANGED_ON_DISK'));
  f.agent.finish(); await until(() => f.owners.size === 0);
  assert.equal(f.agent.prompts.some(p => JSON.stringify(p).includes('CANCEL_ME')), false);
  assert.equal(ok(await cli(['session', 'show', peer.id], f)).messages.length, 0);
});

test('steer files persist and impossible tabs/state/model are rejected before file I/O', async t => {
  const f = await setup(t), path = join(f.root, 'steer.txt'); writeFileSync(path, 'STEER_FILE_MARKER');
  ok(await cli(['session', 'steer', f.id, '--text', 'READ_ADDITION', '--file', path], f));
  await f.agent.deliverSteers(); assert.ok(JSON.stringify(f.agent.modelInputs.at(-1)).includes('STEER_FILE_MARKER'));
  const tab = await cli(['session', 'steer', f.id, '--text', 'bad', '--tab', TAB], f); assert.equal(tab.json.ok, false);
  f.agent.finish(); await until(() => f.calls.prompt === 1 && f.agent.steering.length === 0);
  const idle = await cli(['session', 'steer', f.id, '--text', 'bad', '--file', '/synthetic/not-present.txt'], f);
  assert.equal(idle.json.error.details.reason, 'steer_unavailable');
  f.runtime.canDispatch = () => false;
  const model = await cli(['session', 'queue', f.id, '--text', 'bad', '--file', '/synthetic/not-present.txt'], f);
  assert.equal(model.json.error.details.reason, 'model_unavailable'); assert.equal(f.calls.prompt, 1);
});

test('closed scope holds queued work without inference; stored list is read-only and restart resume refuses scope invention', async t => {
  const f = await setup(t);
  ok(await cli(['session', 'queue', f.id, '--text', 'DO_NOT_RUN', '--tab', TAB], f));
  const panel = await subscriber(t, f.connection, f.id);
  f.closeWindow(); f.agent.finish();
  await panel.wait(packet => packet.event?.type === 'run_end' && packet.event.status === 'errored');
  const pending = ok(await cli(['session', 'pending', f.id], f)); assert.equal(pending.held, 'errored'); assert.equal(f.calls.prompt, 1);
  const resume = await cli(['session', 'pending', f.id, '--action', 'resume'], f); assert.equal(resume.json.error.details.reason, 'task_scope_lost');
  ok(await cli(['session', 'pending', f.id, '--action', 'cancel', '--pending', pending.pending[0].id], f));
  await until(() => f.owners.size === 0);
  const stored = ok(await cli(['session', 'new', '--provider', MODEL.provider, '--model', MODEL.id], f));
  const before = f.calls.create;
  const read = ok(await cli(['session', 'pending', stored.id], f)); assert.deepEqual(read.pending, []); assert.equal(f.calls.create, before);
});

test('steer preparation cannot move to another run after asynchronous window validation', async t => {
  const f = await setup(t), gate = f.pauseValidation();
  const pending = cli(['session', 'steer', f.id, '--text', 'OLD_RUN_ONLY', '--file', '/synthetic/not-present.txt'], f);
  // An explicit subscriber event proves the original run ended before validation returns.
  const panel = await subscriber(t, f.connection, f.id);
  // CLI is a separate process; wait for its taskWindow gate to be entered.
  await gate.entered;
  f.agent.finish(); await panel.wait(packet => packet.event?.type === 'run_end');
  f.app.write.start(f.id, 'OTHER_TURN'); await until(() => f.agent.prompts.length === 2);
  gate.release();
  const response = await pending;
  assert.equal(response.json.error.details.reason, 'steer_unavailable');
  assert.equal(f.agent.steering.length, 0); f.agent.finish();
});

test("CLI explicit text-only queue and undelivered steer never inherit an earlier GUI Resume context", async t => {
  const captures = [], packets = [];
  const f = await createWriteFixture(t, { browserRequest: async (op, context) => {
    if (op === 'capture') captures.push(context);
    return {};
  } });
  const row = f.app.write.create(MODEL);
  f.app.write.start(row.id, 'FIRST');
  const agent = f.agents.get(row.id);
  await until(() => agent.prompts.length === 1);
  const ws = new WebSocket(f.connection.origin.replace('http:', 'ws:') + '/agents/chat', { origin: f.connection.origin });
  t.after(() => ws.terminate());
  ws.on('message', raw => packets.push(JSON.parse(raw)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: f.connection.token, context: 'synthetic-earlier-gui-window' }));
  await until(() => packets.some(p => p.op === 'ready'));
  ws.send(JSON.stringify({ type: 'subscribe', sessionId: row.id }));
  await until(() => packets.some(p => p.op === 'snapshot'));
  ws.send(JSON.stringify({ type: 'queue', requestId: 'synthetic-gui-queue', text: 'GUI_NEXT' }));
  await until(() => packets.some(p => p.op === 'accepted'));
  ok(await cli(['session', 'stop', row.id], f));
  await until(() => packets.some(p => p.event?.held === 'interrupted'));
  ws.send(JSON.stringify({ type: 'pending', action: 'resume' }));
  await until(() => agent.prompts.length === 2);
  agent.finish();
  await until(() => packets.some(p => p.event?.type === 'run_end' && p.event.status === 'idle'));
  assert.deepEqual(captures, ["synthetic-earlier-gui-window"]);
  const before = captures.length;
  const accepted = ok(await cli(['session', 'queue', row.id, '--text', 'CLI_TEXT_ONLY'], f));
  await until(() => agent.prompts.length === 3);
  const unexpectedCaptures = captures.slice(before);
  assert.deepEqual(unexpectedCaptures, []);
  agent.finish();
  await until(() => packets.filter(p => p.event?.type === "run_end").length >= 3);
  f.app.write.start(row.id, "STEER_HOST");
  await until(() => agent.prompts.length === 4);
  ok(await cli(["session", "steer", row.id, "--text", "CLI_UNDELIVERED_STEER"], f));
  ok(await cli(["session", "stop", row.id], f));
  await until(() => packets.some(p => p.event?.held === "interrupted" && p.event.pending?.length));
  ws.send(JSON.stringify({ type: "pending", action: "resume" }));
  await until(() => agent.prompts.length === 5);
  assert.deepEqual(captures.slice(before), []);
  agent.finish();
});
