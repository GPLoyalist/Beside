import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Connections } from '../src/connections.mjs';
import { createWriteFixture, cli, MODEL } from './control-ai-write-fixture.mjs';
import { schema, validate } from '../src/control/registry.mjs';

const endpoint = 'http://127.0.0.1:11434/v1';
const input = { baseUrl: endpoint, modelId: 'synthetic' };
function storage() {
  return { writes: 0, subscribe() { return () => {}; }, async replace() { this.writes++; } };
}
async function run(f, args, options) {
  const row = await cli(args, { directory: f.directory, ...options });
  assert.equal(row.code, 0, row.stdout + row.stderr);
  assert.equal(validate(schema(row.json.command).cli.stdout, row.json), null);
  return row.json.result;
}

test('CLI connection writes share GUI storage, exact UUIDs and retained replay without secrets', async t => {
  const f = await createWriteFixture(t), vault = storage();
  f.runtime.connections = new Connections(vault);
  const kept = f.app.write.create(MODEL), before = f.app.read.row(kept.id);
  const catalog = f.runtime.catalog;
  f.runtime.catalog = () => [...catalog(), ...f.runtime.connections.snapshot().local.map(x => ({ provider: 'beside-local', id: x.id, name: x.modelId, thinkingLevels: [], images: false }))];
  const requestId = randomUUID(), secret = 'SYNTHETIC_STDIN_KEY';
  const args = ['connections', 'add', '--base-url', endpoint, '--model', 'synthetic', '--key-stdin', '--request-id', requestId];
  const first = await run(f, args, { input: secret });
  assert.equal(first.status, 'added');
  assert.deepEqual(await run(f, args, { input: secret }), first);
  assert.equal(vault.writes, 1);
  const conflict = await cli(args, { directory: f.directory, input: 'OTHER_SYNTHETIC_KEY' });
  assert.notEqual(conflict.code, 0);
  const second = await run(f, ['connections', 'add', '--base-url', endpoint, '--model', 'synthetic']);
  assert.notEqual(second.id, first.id);
  const gui = await (await f.gui('/api/connections')).json();
  assert.deepEqual(gui.local.map(x => x.id), [first.id, second.id]);
  assert.deepEqual(gui.local.map(x => x.keyEntered), [true, false]);
  const listed = await run(f, ['connections', 'list']);
  assert.deepEqual(listed.local, gui.local);
  assert.deepEqual((await run(f, ['models', 'list'])).items.filter(x => x.provider === 'beside-local').map(x => x.id), [first.id, second.id]);
  const text = await cli(['connections', 'list'], { directory: f.directory, json: false });
  assert.ok(!JSON.stringify([first, listed, text]).includes(secret));
  assert.equal((await run(f, ['connections', 'remove', first.id])).status, 'absent');
  assert.equal((await run(f, ['connections', 'remove', first.id])).status, 'absent');
  assert.deepEqual(f.runtime.connections.snapshot().local.map(x => x.id), [second.id]);
  const saved = await f.gui('/api/connections', { method: 'POST', body: JSON.stringify({ ...input, key: '' }) });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).local.length, 2);
  const removed = await f.gui('/api/connections', { method: 'POST', body: JSON.stringify({ remove: second.id }) });
  assert.equal((await removed.json()).local.length, 1);
  assert.deepEqual(f.app.read.row(kept.id), before);
  assert.equal(f.calls.prompt, 0);
});

test('explicit stdin preserves LF and rejects invalid UTF8, options and prewrite inputs without leaking values', async t => {
  const f = await createWriteFixture(t), vault = storage(); f.runtime.connections = new Connections(vault);
  const args = ['connections', 'add', '--base-url', endpoint, '--model', 'synthetic'];
  for (const [extra, input] of [[['--key-stdin'], 'SECRET_LF\n'], [['--key-stdin'], Buffer.from([0xff])], [['--key-stdin'], 'K'.repeat(8193)], [['--key', 'SECRET_ARG'], undefined]]) {
    const row = await cli([...args, ...extra], { directory: f.directory, input });
    assert.notEqual(row.code, 0);
    assert.ok(!JSON.stringify(row).includes('SECRET_'));
  }
  await assert.rejects(f.aiWrite('connections.add', { ...input, baseUrl: 'file:///secret' }), { code: 'invalid_params' });
  assert.equal(vault.writes, 0);
  f.runtime.connections.available = false;
  await assert.rejects(f.aiWrite('connections.add', input), { code: 'refused' });
  assert.equal(vault.writes, 0);
});

test('queue admission expiry is prewrite; started vault failure is unknown and retained caller timeout never reexecutes', async t => {
  const f = await createWriteFixture(t, { brokerLimits: { deadline: 100 } }), vault = storage();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  vault.replace = async () => { vault.writes++; entered(); await new Promise(resolve => { release = resolve; }); };
  const connections = new Connections(vault); f.runtime.connections = connections;
  const first = connections.addLocal(input);
  await started;
  const expired = f.aiWrite('connections.add', input, { deadline: Date.now() + 10 });
  await new Promise(resolve => setTimeout(resolve, 20)); release(); await first;
  await assert.rejects(expired, { code: 'refused' });
  assert.equal(vault.writes, 1);
  let signal;
  const nextStarted = new Promise(resolve => { signal = resolve; });
  vault.replace = async () => { vault.writes++; signal(); await new Promise(resolve => { release = resolve; }); };
  const requestId = randomUUID();
  const args = ['connections', 'add', '--base-url', endpoint, '--model', 'late', '--timeout', '1000', '--request-id', requestId];
  const pending = cli(args, { directory: f.directory });
  await nextStarted;
  const unknown = await pending;
  assert.notEqual(unknown.code, 0);
  assert.equal(unknown.json.error.code, 'outcome_unknown');
  release(); await connections.queue;
  const replay = await cli(args, { directory: f.directory });
  assert.equal(replay.json.error.code, 'outcome_unknown');
  assert.equal(vault.writes, 2);
  vault.replace = async () => { throw new Error('SYNTHETIC_STORAGE_SECRET'); };
  await assert.rejects(f.aiWrite('connections.remove', { id: randomUUID() }), { code: 'outcome_unknown' });
});
