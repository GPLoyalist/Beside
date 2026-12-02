import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { SessionStore } from '../src/store.mjs';
import { createWriteFixture, cli, MODEL, ANSWER, subscriber } from './control-ai-write-fixture.mjs';

const WINDOW = 'w' + 'a'.repeat(16);
const ok = value => { assert.equal(value.code, 0, value.stdout + value.stderr); return value.json.result; };
async function until(check) {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic action gate not reached');
}
async function fixture(t, { task = false, long = false } = {}) {
  let closed = false;
  const contexts = [], models = [];
  const f = await createWriteFixture(t, { taskWindow: async window => closed || window !== WINDOW ? { error: 'window_not_found' } : { context: 'private-window' } });
  const create = f.runtime.createAgent;
  f.runtime.createAgent = options => {
    const agent = create(options);
    let selected = options.model;
    agent.modelInfo = () => ({ levels: ['off', 'high'], images: false, omitted: { reasoning: 1 } });
    agent.selection = () => selected;
    agent.setModel = model => { selected = model; models.push(model); };
    agent.replaceHistory = history => { agent.history = history; };
    agent.continue = () => agent.prompt('EDIT_CONTINUE');
    const begin = agent.beginBrowserTurn;
    agent.beginBrowserTurn = (context, ...args) => { contexts.push(context); return begin(context, ...args); };
    return agent;
  };
  let id;
  if (task) id = (await f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'FIRST' }, { create: true, deadline: Date.now() + 5000 })).id;
  else {
    id = f.app.write.create(MODEL).id;
    if (long) {
      const store = new SessionStore(join(f.root, 'sessions'));
      for (let i = 0; i < 4; i++) {
        store.append(id, { role: 'user', content: [{ type: 'text', text: 'EARLIER '.repeat(600) }] });
        store.append(id, { role: 'assistant', content: [{ type: 'text', text: 'ANSWER '.repeat(600) }], stopReason: 'stop' });
      }
      store.close();
    }
    f.app.write.start(id, 'FIRST', null);
  }
  await until(() => f.agents.get(id)?.prompts.length);
  return { ...f, id, agent: f.agents.get(id), contexts, models, closeWindow() { closed = true; } };
}

test('CLI model/reasoning changes next selection and GUI settings, with rejected level unchanged', async t => {
  const f = await fixture(t), panel = await subscriber(t, f.connection, f.id);
  const peer = f.app.write.create(MODEL);
  const changed = ok(await cli(['session', 'model', f.id, '--provider', 'beside-chatgpt', '--model', MODEL.id, '--account', '11111111-1111-4111-8111-111111111111'], f));
  assert.equal(changed.model.provider, 'beside-chatgpt'); assert.deepEqual(changed.omitted, { reasoning: 1 });
  assert.equal(f.models.length, 0, 'active request retains its original model');
  const reasoning = ok(await cli(['session', 'reasoning', f.id, '--level', 'off'], f));
  assert.equal(reasoning.reasoning, 'off');
  const refused = await cli(['session', 'reasoning', f.id, '--level', 'max'], f);
  assert.notEqual(refused.code, 0); assert.equal(refused.json.error.details.reason, 'reasoning_unsupported');
  await panel.wait(p => p.event?.type === 'settings' && p.event.session.thinkingLevel === 'off');
  f.agent.finish(); await until(() => f.calls.prompt === 1);
  await cli(['session', 'stop', f.id], f);
  ok(await cli(['session', 'queue', f.id, '--text', 'NEXT'], f));
  ok(await cli(['session', 'pending', f.id, '--action', 'resume'], f));
  await until(() => f.agent.prompts.length === 2);
  assert.equal(f.models.at(-1).provider, 'beside-chatgpt'); assert.equal(f.agent.state.thinkingLevel, 'off');
  f.agent.finish(); await until(() => panel.packets.filter(p => p.event?.type === 'run_end').length === 2);
  const store = new SessionStore(join(f.root, 'sessions')); assert.equal(store.thinkingDefault(), 'off'); store.close();
  assert.deepEqual(ok(await cli(['session', 'show', peer.id], f)).session.model, { ...MODEL, profileId: null });
});

test('CLI branch replays once, preserves parent/history, and ordinary GUI branch has no browser binding', async t => {
  const f = await fixture(t); f.agent.finish();
  const panel = await subscriber(t, f.connection, f.id); await panel.wait(p => p.event?.type === 'run_end' || p.op === 'snapshot' && !p.active);
  const args = ['session', 'branch', f.id, '--revision', '0', '--index', '1', '--request-id', randomUUID()];
  const child = ok(await cli(args, f)); assert.equal(child.window, null); assert.deepEqual(child.parent, { id: f.id, revision: 0, index: 1 });
  assert.deepEqual(ok(await cli(args, f)), child); assert.equal(f.calls.prompt, 1);
  assert.equal(ok(await cli(['session', 'show', f.id], f)).messages.length, 2);
  assert.equal(ok(await cli(['session', 'show', child.id], f)).session.parent.id, f.id);
  assert.notEqual((await cli(['session', 'branch', child.id, '--revision', '0', '--index', '1'], f)).code, 0);
});

test('task branch shares only validated window and rejects closed binding before creation', async t => {
  const f = await fixture(t, { task: true }); f.agent.finish();
  await until(() => f.agent.history.length === 1);
  const child = ok(await cli(['session', 'branch', f.id, '--revision', '0', '--index', '1'], f));
  assert.equal(child.window, WINDOW);
  const follow = cli(['session', 'resume', child.id, '--text', 'CHILD'], f);
  await until(() => f.agents.get(child.id)?.prompts.length); f.agents.get(child.id).finish();
  assert.equal(ok(await follow).answer, ANSWER); assert.equal(f.contexts.at(-1).taskContext, 'private-window');
  f.closeWindow(); const rejected = await cli(['session', 'branch', f.id, '--revision', '0', '--index', '1'], f);
  assert.equal(rejected.json.error.details.reason, 'task_scope_lost');
});

test('CLI edit waits exact new run, archives original, null context, and stale edit preserves history', async t => {
  const f = await fixture(t); f.agent.finish();
  const result = cli(['session', 'edit', f.id, '--revision', '0', '--index', '0', '--text', 'REVISED'], f);
  await until(() => f.agent.prompts.length === 2); f.agent.finish();
  const answer = ok(await result); assert.equal(answer.answer, ANSWER); assert.equal(answer.window, null); assert.ok(answer.runId);
  const show = ok(await cli(['session', 'show', f.id], f)); assert.equal(show.session.revision, 1);
  assert.equal(show.messages[0].text, 'REVISED'); assert.equal(f.contexts.at(-1), null);
  const archived = readdirSync(join(f.root, 'sessions', `${f.id}.history`));
  assert.equal(archived.length, 1);
  assert.equal(JSON.parse(readFileSync(join(f.root, 'sessions', `${f.id}.history`, archived[0]), 'utf8').split('\n')[0]).content, 'FIRST');
  const stale = await cli(['session', 'edit', f.id, '--revision', '0', '--index', '0', '--text', 'WRONG'], f);
  assert.equal(stale.json.error.details.reason, 'stale_revision'); assert.equal(f.agent.prompts.length, 2);
});

test('task edit preparation failure retains transcript and revision without inference', async t => {
  const f = await fixture(t, { task: true }); f.agent.finish();
  const before = ok(await cli(['session', 'show', f.id], f));
  f.agent.beginBrowserTurn = async context => { assert.equal(context.taskContext, 'private-window'); throw new Error('PRIVATE_PREPARATION'); };
  const result = await cli(['session', 'edit', f.id, '--revision', '0', '--index', '0', '--text', 'NOT_SAVED'], f);
  assert.equal(result.code, 2); assert.equal(result.json.result.outcome, 'error');
  const after = ok(await cli(['session', 'show', f.id], f));
  assert.equal(after.session.revision, before.session.revision); assert.deepEqual(after.messages, before.messages);
  assert.equal(f.agent.prompts.length, 1); assert.equal(result.stdout.includes('PRIVATE_PREPARATION'), false);
});

test('compaction exact receipt survives CLI wait timeout, stores summary, and distinguishes failure/stop/unavailable', async t => {
  const f = await fixture(t, { long: true }); f.agent.finish();
  let resolveSummary;
  f.agent.summarize = () => new Promise(resolve => { resolveSummary = resolve; });
  const requestId = randomUUID();
  const waited = await cli(['session', 'compact', f.id, '--revision', '0', '--request-id', requestId, '--timeout', '300ms'], f);
  assert.equal(waited.code, 2); assert.equal(waited.json.result.outcome, 'timed_out'); assert.equal(waited.json.result.requestId, requestId);
  assert.equal(waited.json.ok, false);
  resolveSummary('SOURCE SUMMARY');
  const completed = ok(await cli(['session', 'compact', f.id, '--result', requestId], f)); assert.equal(completed.outcome, 'completed');
  const store = new SessionStore(join(f.root, 'sessions')); assert.equal(store.messages(f.id).at(-1).summary, 'SOURCE SUMMARY'); assert.equal(store.messages(f.id).length, 11); store.close();
  ok(await cli(['session', 'queue', f.id, '--text', 'AFTER_SUMMARY'], f));
  await until(() => f.agent.prompts.length === 2);
  assert.ok(JSON.stringify(f.agent.modelInputs.at(-1)).includes('SOURCE SUMMARY'));
  f.agent.finish();
  const absent = await cli(['session', 'compact', f.id, '--result', randomUUID()], f); assert.equal(absent.json.result.outcome, 'unavailable');
  const other = await fixture(t, { long: true }); other.agent.finish();
  other.agent.summarize = async () => { throw new Error('PRIVATE_FAILURE'); };
  const failed = await cli(['session', 'compact', other.id, '--revision', '0'], other);
  assert.equal(failed.json.result.outcome, 'error'); assert.equal(failed.json.result.code, 'summary_failed'); assert.equal(failed.stdout.includes('PRIVATE_FAILURE'), false);
  const stopped = await fixture(t, { long: true }); stopped.agent.finish();
  const stopping = cli(['session', 'compact', stopped.id, '--revision', '0'], stopped);
  await until(() => stopped.agent.history.length > 0);
  // Observe the service's compaction_start, rather than racing an arbitrary sleep.
  const panel = await subscriber(t, stopped.connection, stopped.id);
  await panel.wait(p => p.event?.type === 'compaction_start' || p.op === 'snapshot' && p.compacting);
  ok(await cli(['session', 'stop', stopped.id], stopped));
  assert.equal((await stopping).json.result.outcome, 'interrupted');
});
