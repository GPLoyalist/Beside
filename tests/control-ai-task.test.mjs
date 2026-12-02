import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWriteFixture, cli, MODEL, ANSWER, subscriber } from './control-ai-write-fixture.mjs';
import { browserTurn } from '../src/browser-bridge.mjs';
import { schema, validate } from '../src/control/registry.mjs';

const WINDOW = 'w' + 'a'.repeat(16);
const args = ['exec', '--provider', MODEL.provider, '--model', MODEL.id, '--window', WINDOW, '--text', 'read synthetic web task'];
const fixture = t => createWriteFixture(t, { taskWindow: async window => window === WINDOW ? { context: 'private-window-context' } : { error: 'window_not_found' } });
async function until(predicate) {
  for (let i = 0; i < 300; i++) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic task did not reach its explicit gate');
}
const result = row => { assert.equal(row.code, 0, row.stderr); assert.equal(row.json.ok, true); return row.json.result; };

test('Ctrl-C after acceptance ends only the CLI wait; the exact run remains queryable', async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../cli/beside.mjs', import.meta.url)), ...args, '--json'],
    { env: { ...process.env, BESIDE_CONTROL_DIR: f.directory }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await exited; });
  const [id, agent] = await until(() => [...f.agents.entries()][0]);
  await until(() => agent.prompts.length === 1 && stderr.includes('accepted session'));
  child.kill('SIGINT');
  assert.equal(await exited, 2); clearTimeout(timer);
  const observed = JSON.parse(stdout);
  assert.equal(observed.ok, false); assert.equal(observed.result.outcome, 'wait_interrupted');
  assert.equal(observed.result.id, id); assert.equal(agent.aborts, 0);
  const runId = observed.result.runId;
  assert.equal((await cli(['session', 'result', id, runId], f)).json.result.outcome, 'running');
  agent.finish(); await until(() => f.app.task.result(id, runId).outcome === 'completed');
  assert.equal(result(await cli(['session', 'result', id, runId], f)).answer, ANSWER);
});

test('exec waits for its answer, shares GUI history, replays once and resumes same session', async t => {
  const f = await fixture(t), requestId = randomUUID();
  const first = cli([...args, '--request-id', requestId], f);
  const [id, agent] = await until(() => [...f.agents.entries()][0]);
  await until(() => agent.prompts.length === 1);
  const panel = await subscriber(t, f.connection, id);
  const replay = cli([...args, '--request-id', requestId], f);
  agent.finish();
  const a = result(await first), duplicate = result(await replay);
  assert.deepEqual(duplicate, a); assert.equal(a.id, id); assert.equal(a.answer, ANSWER); assert.equal(a.outcome, 'completed');
  assert.equal(f.calls.prompt, 1);
  assert.equal(validate(schema('exec').cli.stdout, (await cli([...args, '--request-id', requestId], f)).json), null);
  assert.equal((await (await f.gui('/api/sessions')).json()).length, 1);
  await panel.wait(packet => packet.runId === a.runId && packet.event?.type === 'run_end');
  const next = cli(['session', 'resume', id, '--text', 'continue owned task'], f);
  await until(() => agent.prompts.length === 2); agent.finish();
  const b = result(await next); assert.equal(b.id, id); assert.notEqual(b.runId, a.runId); assert.equal(b.answer, ANSWER);
  assert.equal(f.calls.create, 1); assert.equal(f.calls.prompt, 2);
  assert.deepEqual(result(await cli(['session', 'result', id, a.runId], f)),
    { instanceId: a.instanceId, id, runId: a.runId, outcome: 'completed', answer: ANSWER, truncated: false });
});

test('timeout ends waiting only; later result and explicit stop affect only named run', async t => {
  const f = await fixture(t);
  const pending = cli([...args, '--timeout', '800ms'], f);
  const [id, agent] = await until(() => [...f.agents.entries()][0]);
  await until(() => agent.prompts.length);
  const timed = await pending;
  assert.equal(timed.code, 2); assert.equal(timed.json.result.outcome, 'timed_out'); assert.equal(agent.aborts, 0);
  const runId = timed.json.result.runId;
  assert.equal((await cli(['session', 'result', id, runId], f)).json.result.outcome, 'running');
  agent.finish(); await until(() => f.app.task.result(id, runId).outcome === 'completed');
  assert.equal(result(await cli(['session', 'result', id, runId], f)).answer, ANSWER);
  const peer = result(await cli(['session', 'new', '--provider', MODEL.provider, '--model', MODEL.id], f));
  const peerBefore = result(await cli(['session', 'show', peer.id], f));
  const follow = cli(['session', 'resume', id, '--text', 'held second task'], f);
  await until(() => agent.prompts.length === 2);
  result(await cli(['session', 'stop', id], f));
  const stopped = await follow; assert.equal(stopped.json.result.outcome, 'interrupted'); assert.equal(stopped.code, 2);
  assert.equal(validate(schema('session.resume').cli.stdout, stopped.json), null);
  assert.deepEqual(result(await cli(['session', 'show', peer.id], f)), peerBefore);
  assert.equal(result(await cli(['session', 'stop', id], f)).status, 'idle');
});

test('a later GUI turn cannot replace the accepted run receipt', async t => {
  const f = await fixture(t), accepted = await f.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'first' }, { create: true, deadline: Infinity });
  const agent = f.agents.get(accepted.id); await until(() => agent.prompts.length); agent.finish();
  await until(() => f.app.task.result(accepted.id, accepted.runId).outcome === 'completed');
  const later = f.app.write.start(accepted.id, 'GUI later turn'); await until(() => agent.prompts.length === 2);
  const receipt = result(await cli(['session', 'result', accepted.id, accepted.runId], f));
  assert.equal(receipt.outcome, 'completed'); assert.equal(receipt.runId, accepted.runId); assert.notEqual(receipt.runId, later);
  agent.finish();
});

test('model error is terminal error with this run identity, never an old successful answer', async t => {
  const f = await fixture(t), pending = cli(args, f);
  const [id, agent] = await until(() => [...f.agents.entries()][0]);
  await until(() => agent.prompts.length); agent.fail();
  const failed = await pending;
  assert.equal(failed.code, 2); assert.equal(failed.json.ok, false);
  assert.equal(failed.json.result.id, id); assert.equal(failed.json.result.outcome, 'error');
  assert.equal(failed.json.result.answer, ''); assert.ok(!failed.stdout.includes('SYNTHETIC_WRITE_SECRET'));
});

test('explicit window/model/account, closed scope and runtime loss fail without another window fallback', async t => {
  const f = await fixture(t);
  assert.equal((await cli(args.filter((_, i) => ![5, 6].includes(i)), f)).json.error.code, 'usage_error');
  const invalid = await cli(args.map(value => value === WINDOW ? 'w' + 'b'.repeat(16) : value), f);
  assert.equal(invalid.json.error.details.reason, 'task_window_closed'); assert.equal(f.agents.size, 0);
  const plain = result(await cli(['session', 'new', '--provider', MODEL.provider, '--model', MODEL.id], f));
  const lost = await cli(['session', 'resume', plain.id, '--text', 'resume'], f);
  assert.equal(lost.json.error.details.reason, 'task_scope_lost'); assert.equal(f.calls.prompt, 0);
  const other = await createWriteFixture(t, { taskWindow: async () => ({ error: 'window_not_found' }) });
  await assert.rejects(other.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'x' }, { create: true, deadline: Infinity }), /task_window_closed/);
  assert.equal(other.calls.create, 0);
  let context = { context: 'retained-window' };
  const scoped = await createWriteFixture(t, { taskWindow: async () => context });
  const accepted = await scoped.app.task.start({ provider: MODEL.provider, model: MODEL.id, window: WINDOW, text: 'first' }, { create: true, deadline: Infinity });
  const agent = scoped.agents.get(accepted.id); await until(() => agent.prompts.length); agent.finish();
  await until(() => scoped.app.task.result(accepted.id, accepted.runId).outcome === 'completed');
  context = { error: 'window_not_found' };
  assert.equal((await cli(['session', 'resume', accepted.id, '--text', 'closed target'], scoped)).json.error.details.reason, 'task_window_closed');
  context = { context: 'different-runtime-window' };
  assert.equal((await cli(['session', 'resume', accepted.id, '--text', 'lost scope'], scoped)).json.error.details.reason, 'task_scope_lost');
  assert.equal(scoped.calls.prompt, 1);
});

test('task-only browser turns reuse owned tabs but never capture/attach selected user tabs', async () => {
  const calls = [], owned = new Map();
  const turn = browserTurn({ async request(op, scope, value) {
    calls.push([op, scope, value]);
    if (op === 'task-create') return 'private-task';
    assert.equal(scope, 'private-task');
    if (op === 'open_task_tab') { owned.set('task-tab', { url: value.url, text: '' }); return { tab: 'task-tab' }; }
    if (op === 'fill_task_element') { owned.get(value.tab).text = value.text; return { filled: true }; }
    if (op === 'click_task_element') return { clicked: true };
    if (op === 'read_task_tab') return { ...owned.get(value.tab) };
    if (op === 'list_task_tabs') return [...owned.keys()];
  } });
  const execute = (name, value) => turn.tools.find(tool => tool.name === name).execute('call', value);
  await turn.begin({ taskContext: 'private-window-context' });
  await assert.rejects(turn.tool.execute('read', {}), /No readable/);
  await execute('open_task_tab', { url: 'https://synthetic.invalid/' });
  await execute('fill_task_element', { tab: 'task-tab', ref: 'r1', text: 'synthetic' });
  await execute('click_task_element', { tab: 'task-tab', ref: 'r2' });
  turn.end(); await turn.begin({ taskContext: 'private-window-context' });
  assert.deepEqual(JSON.parse((await execute('list_task_tabs', {})).content[0].text), ['task-tab']);
  assert.equal(JSON.parse((await execute('read_task_tab', { tab: 'task-tab' })).content[0].text).text, 'synthetic');
  assert.equal(calls.filter(([op]) => op === 'task-create').length, 1);
  assert.ok(!calls.some(([op]) => ['capture', 'attach-capture'].includes(op)));
  await turn.dispose();
});

test('packaging and result schemas expose bounded identity/answer, never internal capability', async t => {
  const f = await fixture(t);
  const unknown = await cli(['session', 'result', randomUUID(), randomUUID()], f);
  assert.equal(unknown.json.error.details.reason, 'session_not_found');
  const lock = JSON.parse(readFileSync(new URL('../build/distribution-lock.json', import.meta.url)));
  for (const file of ['control/ai-task.mjs', 'control/ai-task-contract.mjs']) assert.ok(lock.serviceFiles.includes(file));
  const cliSchema = schema('exec'); assert.equal(cliSchema.command.status, 'available');
  assert.ok(!JSON.stringify(cliSchema).includes('taskContext'));
  assert.equal((await cli(['help', 'session', 'resume'], f)).code, 0);
});
