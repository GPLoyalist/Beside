import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { COMMANDS, schema, validate } from '../src/control/registry.mjs';
import { readRecords } from '../src/control/discovery.mjs';
import { connect } from '../src/control/client.mjs';
import { createAiWriteAdapter } from '../src/control/ai-write.mjs';
import { AI_WRITE_LIMITS } from '../src/control/ai-write-contract.mjs';
import { cliTransport } from './control-ai-settings-integration-fixture.mjs';
import { createWriteFixture, cli, subscriber, MODEL, ACCOUNT, SECRET, ANSWER } from './control-ai-write-fixture.mjs';

const newArgs = ['session', 'new', '--provider', MODEL.provider, '--model', MODEL.id];
function ok(row, name) {
  assert.equal(row.code, 0, row.stderr); assert.equal(row.json.ok, true);
  assert.equal(row.stdout.trim().split('\n').length, 1);
  assert.equal(validate(schema(name).cli.stdout, row.json), null); return row.json.result;
}
function error(row, code, reason) {
  assert.equal(row.json.ok, false); assert.equal(row.json.error.code, code);
  if (reason) assert.equal(row.json.error.details.reason, reason);
  assert.ok(!JSON.stringify(row).includes(SECRET));
}

test('three commands publish matching help/schema/capability and packaged first-party inputs', async () => {
  assert.equal(COMMANDS.filter(item => item.status === 'available').length, 143);
  const lock = JSON.parse(readFileSync(new URL('../build/distribution-lock.json', import.meta.url)));
  for (const file of ['control/ai-write.mjs', 'control/ai-write-contract.mjs']) assert.ok(lock.serviceFiles.includes(file));
  const entry = readFileSync(new URL('../src/app-entry.mjs', import.meta.url), 'utf8');
  assert.match(entry, /await startService/);
  assert.ok(lock.serviceFiles.includes('app-service.mjs'));
  const service = readFileSync(new URL('../src/app-service.mjs', import.meta.url), 'utf8');
  assert.match(service, /aiWrite: createAiWriteAdapter/);
  for (const action of ['new', 'prompt', 'stop']) {
    const help = ok(await cli(['help', 'session', action]), 'help').text;
    if (action === 'new') assert.match(help.split('\n')[0], /--provider <id> --model <id>/);
    if (action === 'prompt') assert.match(help.split('\n')[0], /--text <텍스트> \| --stdin/);
    const command = schema(`session.${action}`).command;
    assert.equal(command.status, 'available'); assert.equal(command.effect, 'conversation');
  }
});

test('real CLI -> broker -> server: new/prompt replay, GUI stream and prior list/show/search', { timeout: 20000 }, async t => {
  const f = await createWriteFixture(t), createId = randomUUID();
  const created = ok(await cli([...newArgs, '--reasoning', 'high', '--request-id', createId], f), 'session.new');
  assert.deepEqual(ok(await cli([...newArgs, '--reasoning', 'high', '--request-id', createId], f), 'session.new'), created);
  error(await cli([...newArgs, '--request-id', createId], f), 'request_id_conflict');
  assert.equal(f.calls.create, 0); assert.equal(f.calls.prompt, 0);
  const guiList = await (await f.gui('/api/sessions')).json();
  assert.equal(guiList.length, 1); assert.equal(guiList[0].id, created.id); assert.equal(guiList[0].thinkingLevel, 'high');
  assert.equal(ok(await cli(['session', 'list'], f), 'session.list').items[0].id, created.id);
  const panel = await subscriber(t, f.connection, created.id), requestId = randomUUID(), text = '질문\n"따옴표"와 공백  유지';
  const args = ['session', 'prompt', created.id, '--text', text, '--request-id', requestId];
  const replies = await Promise.all([cli(args, f), cli(args, f)]);
  const accepted = ok(replies[0], 'session.prompt'); assert.deepEqual(ok(replies[1], 'session.prompt'), accepted);
  assert.equal(accepted.status, 'accepted'); assert.ok(!JSON.stringify(accepted).includes(text));
  await panel.wait(row => row.event?.type === 'message_delta');
  assert.equal(f.calls.prompt, 1); assert.equal(f.calls.browser, 0);
  assert.equal(f.agents.get(created.id).state.thinkingLevel, 'high');
  assert.deepEqual(f.agents.get(created.id).prompts, [text]);
  const running = ok(await cli(['session', 'show', created.id], f), 'session.show');
  assert.equal(running.session.status, 'running'); assert.match(running.live.partial.text, /작성 중/);
  error(await cli(['session', 'prompt', created.id, '--text', '별도 질문'], f), 'busy', 'busy');
  error(await cli(['session', 'prompt', created.id, '--text', '변경', '--request-id', requestId], f), 'request_id_conflict');
  f.agents.get(created.id).finish();
  await panel.wait(row => row.event?.type === 'run_end');
  const shown = ok(await cli(['session', 'show', created.id], f), 'session.show');
  assert.equal(shown.session.status, 'idle'); assert.equal(shown.messages[0].text, text); assert.equal(shown.messages[1].text, ANSWER);
  assert.equal(ok(await cli(['session', 'search', '합성 응답'], f), 'session.search').items[0].id, created.id);
  assert.deepEqual(ok(await cli(args, f), 'session.prompt'), accepted); assert.equal(f.calls.prompt, 1);
  assert.ok(panel.packets.some(row => row.runId === accepted.runId && row.event?.type === 'message_end' && row.event.message.role === 'assistant'));
});

test('stop interrupts only the named active inference; idle and GUI compaction share the service', { timeout: 20000 }, async t => {
  const f = await createWriteFixture(t);
  const a = ok(await cli(newArgs, f), 'session.new').id, b = ok(await cli(newArgs, f), 'session.new').id;
  const pa = await subscriber(t, f.connection, a), pb = await subscriber(t, f.connection, b);
  ok(await cli(['session', 'prompt', a, '--text', 'A'], f), 'session.prompt');
  ok(await cli(['session', 'prompt', b, '--text', 'B'], f), 'session.prompt');
  const stopId = randomUUID(), stopped = ok(await cli(['session', 'stop', a, '--request-id', stopId], f), 'session.stop');
  assert.deepEqual([stopped.status, stopped.activity], ['requested', 'inference']);
  await pa.wait(row => row.event?.type === 'run_end');
  assert.equal(f.agents.get(a).aborts, 1); assert.equal(f.agents.get(b).aborts, 0);
  assert.equal(ok(await cli(['session', 'show', b], f), 'session.show').session.status, 'running');
  assert.deepEqual(ok(await cli(['session', 'stop', a, '--request-id', stopId], f), 'session.stop'), stopped);
  assert.equal(ok(await cli(['session', 'stop', a], f), 'session.stop').status, 'idle');
  assert.equal(f.agents.get(a).aborts, 1);
  // The GUI still uses the same stop handler; then accumulate real synthetic
  // transcript turns for the existing /compact path (no seeded fake status).
  pb.send({ type: 'interrupt' }); await pb.wait(row => row.event?.type === 'run_end');
  for (let i = 0; i < 5; i++) {
    const run = f.app.write.start(a, '합성 긴 이전 질문 '.repeat(100));
    await pa.wait(row => row.runId === run && row.event?.type === 'message_delta');
    f.agents.get(a).finish(); await pa.wait(row => row.runId === run && row.event?.type === 'run_end');
  }
  pa.send({ type: 'compact', revision: 0 }); await pa.wait(row => row.event?.type === 'compaction_start');
  const compact = ok(await cli(['session', 'stop', a], f), 'session.stop');
  assert.deepEqual([compact.status, compact.activity, compact.runId], ['requested', 'compaction', null]);
  await pa.wait(row => row.event?.type === 'compaction_end' && row.event.code === 'cancelled');
  assert.equal(ok(await cli(['session', 'show', a], f), 'session.show').live.compacting, false);
});

test('service readiness, missing conversation, shared invalid model/reasoning and bounded errors', async t => {
  const f = await createWriteFixture(t);
  f.state.value = 'starting'; error(await cli(newArgs, f), 'service_starting');
  f.state.value = 'failed'; error(await cli(newArgs, f), 'refused', 'conversation_failed');
  f.state.value = 'ready';
  error(await cli(['session', 'stop', randomUUID()], f), 'refused', 'session_not_found');
  error(await cli(['session', 'prompt', randomUUID(), '--text', SECRET], f), 'refused', 'session_not_found');
  error(await cli(['session', 'new', '--provider', 'openai', '--model', SECRET], f), 'refused', 'model_unavailable');
  error(await cli([...newArgs, '--reasoning', 'minimal'], f), 'refused', 'reasoning_unsupported');
  const invalidGui = await f.gui('/api/sessions', { method: 'POST', body: JSON.stringify({ model: MODEL, thinkingLevel: 'minimal' }) });
  assert.equal(invalidGui.status, 400); assert.equal((await invalidGui.json()).code, 'reasoning_unsupported');
  const account = ok(await cli(['session', 'new', '--provider', 'beside-chatgpt', '--model', MODEL.id, '--account', ACCOUNT], f), 'session.new');
  const shown = ok(await cli(['session', 'show', account.id], f), 'session.show');
  assert.equal(shown.session.model.profileId, ACCOUNT);
  assert.equal(ok(await cli(['session', 'stop', account.id], f), 'session.stop').status, 'idle');
  assert.equal(f.calls.create, 0); assert.equal(f.calls.prompt, 0);
  const [record] = readRecords(f.directory).records, client = await connect(record); t.after(() => client.close());
  await assert.rejects(client.request('session.prompt', { params: { id: account.id, text: SECRET, [SECRET]: true } }), e => e.code === 'invalid_params' && !JSON.stringify(e).includes(SECRET));
  const uncertain = createAiWriteAdapter(() => ({ state: 'ready', write: { create() { throw new Error(SECRET); } } }));
  assert.throws(() => uncertain('session.new', { provider: 'openai', model: MODEL.id }), { code: 'outcome_unknown' });
});

test('stdin preserves multiline Unicode, bounds UTF-8/escaped frame and never reads implicitly', { timeout: 20000 }, async t => {
  const f = await createWriteFixture(t), id = ok(await cli(newArgs, f), 'session.new').id;
  const text = '\uFEFF한글 👩🏽‍💻\n\n  "인용"\n끝\n';
  ok(await cli(['session', 'prompt', id, '--stdin'], { ...f, input: Buffer.from(text) }), 'session.prompt');
  assert.deepEqual(f.agents.get(id).prompts, [text]);
  for (const [args, input] of [
    [['--stdin', '--text', SECRET], text], [[], text], [['--stdin'], Buffer.from([0xc3, 0x28])],
    [['--stdin'], Buffer.alloc(AI_WRITE_LIMITS.textBytes + 1, 97)], [['--stdin'], 'a' + '\0'.repeat(9000)], [['--text', '  '], ''],
  ]) error(await cli(['session', 'prompt', id, ...args], { ...f, input }), 'usage_error');
  error(await cli(['session', 'prompt', id, '--stdin', '--timeout', '150ms'], { ...f, openInput: true }), 'wait_timeout');
  assert.equal(f.calls.prompt, 1);
  f.agents.get(id).finish();
  // A fresh conversation verifies leading '-' without racing the old run.
  const next = ok(await cli(newArgs, f), 'session.new').id;
  ok(await cli(['session', 'prompt', next, '--text=-5'], f), 'session.prompt');
  assert.deepEqual(f.agents.get(next).prompts, ['-5']);
});

test('lost CLI acknowledgement keeps inference alive and replays the accepted run without redispatch', { timeout: 15000 }, async t => {
  const f = await createWriteFixture(t), id = ok(await cli(newArgs, f), 'session.new').id;
  const [record] = readRecords(f.directory).records;
  const transport = await cliTransport(t, record, join(f.root, 'proxy'));
  f.effect.after = () => transport.drop();
  const requestId = randomUUID(), args = ['session', 'prompt', id, '--text', '합성 연결 단절', '--request-id', requestId];
  const lost = await cli(args, { directory: transport.directory }); error(lost, 'outcome_unknown');
  assert.equal(lost.json.error.details.requestId, requestId);
  assert.equal(f.agents.get(id).aborts, 0); assert.equal(f.calls.prompt, 1);
  f.effect.after = null;
  const replayed = ok(await cli(args, f), 'session.prompt'); assert.equal(replayed.status, 'accepted');
  assert.equal(f.calls.prompt, 1); assert.equal(ok(await cli(['session', 'show', id], f), 'session.show').session.status, 'running');
  const human = await cli(['session', 'stop', id], { ...f, json: false }); assert.equal(human.code, 0); assert.match(human.stdout, /중단 요청/);
});
