import { temporaryVault } from './connection-vault.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ModelRuntime } from '../src/runtime.mjs';
import { createWriteFixture, cli, MODEL } from './control-ai-write-fixture.mjs';

async function fixture(t) {
  const f = await createWriteFixture(t), runtime = new ModelRuntime({ connectionVault: temporaryVault() });
  const vault = { writes: 0, subscribe() { return () => {}; }, async replace() { this.writes++; } };
  runtime.connections.vault = vault;
  f.runtime.setKey = runtime.setKey.bind(runtime);
  f.runtime.canDispatch = runtime.canDispatch.bind(runtime);
  f.runtime.connections = runtime.connections;
  f.runtime.catalog = () => runtime.catalog().filter(x => x.provider === 'openai').slice(0, 1);
  return { ...f, real: runtime, vault };
}
async function run(f, args, input) {
  const row = await cli(args, { directory: f.directory, input });
  assert.equal(row.code, 0, row.stdout + row.stderr);
  return row.json.result;
}

test('provider keys use real runtime validation and shared GUI storage; replay and exact removal preserve other state', async t => {
  const f = await fixture(t), secret = 'SYNTHETIC_PROVIDER_SECRET';
  const saved = f.app.write.create(MODEL), before = f.app.read.row(saved.id);
  const gui = await f.gui('/api/keys', { method: 'POST', body: JSON.stringify({ provider: 'openai', key: 'GUI_SYNTHETIC' }) });
  assert.deepEqual(await gui.json(), { ok: true, persistent: true });
  assert.equal((await run(f, ['models', 'list'])).items[0].available, true);
  await f.real.setKey('anthropic', 'OTHER_SYNTHETIC');
  const local = await f.real.connections.addLocal({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'owned' });
  const requestId = randomUUID(), args = ['keys', 'set', 'openai', '--key-stdin', '--request-id', requestId];
  const count = f.vault.writes, result = await run(f, args, secret);
  assert.equal(result.provider, 'openai'); assert.equal(result.status, 'stored');
  assert.deepEqual(await run(f, args, secret), result);
  assert.equal(f.vault.writes, count + 1);
  const conflict = await cli(args, { directory: f.directory, input: 'DIFFERENT_SYNTHETIC' });
  assert.equal(conflict.json.error.code, 'request_id_conflict');
  const text = await cli(['keys', 'set', 'openai', '--key-stdin'], { directory: f.directory, input: secret, json: false });
  assert.equal(text.code, 0); assert.ok(!JSON.stringify([result, text, conflict]).includes(secret));
  assert.equal((await run(f, ['keys', 'remove', 'openai'])).status, 'absent');
  assert.equal((await run(f, ['keys', 'remove', 'openai'])).status, 'absent');
  assert.equal((await run(f, ['models', 'list'])).items[0].available, false);
  assert.equal(f.real.connections.state.keys.anthropic, 'OTHER_SYNTHETIC');
  assert.equal(f.real.connections.snapshot().local[0].id, local);
  assert.deepEqual(f.app.read.row(saved.id), before); assert.equal(f.calls.prompt, 0);
});

test('explicit stdin and registered provider are required before any key write; errors do not echo secrets', async t => {
  const f = await fixture(t);
  for (const [args, input] of [
    [['keys', 'set', 'openai', '--key-stdin'], '   '],
    [['keys', 'set', 'openai', '--key-stdin'], 'SECRET_LF\n'],
    [['keys', 'set', 'unregistered-synthetic', '--key-stdin'], 'SECRET_UNKNOWN'],
    [['keys', 'set', 'openai'], undefined],
    [['keys', 'set', 'openai', '--key', 'SECRET_ARG'], undefined],
  ]) {
    const row = await cli(args, { directory: f.directory, input });
    assert.notEqual(row.code, 0); assert.ok(!JSON.stringify(row).includes('SECRET_'));
  }
  assert.equal(f.vault.writes, 0);
  f.real.connections.available = false;
  await assert.rejects(f.aiWrite('keys.remove', { provider: 'openai' }), { code: 'refused' });
});

test('key queue admission deadline prevents late replace; started storage failure is unknown', async t => {
  const f = await fixture(t);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.vault.replace = async () => { f.vault.writes++; entered(); await new Promise(resolve => { release = resolve; }); };
  const first = f.real.setKey('openai', 'FIRST'); await started;
  const expired = f.aiWrite('keys.set', { provider: 'anthropic', key: 'SECOND' }, { deadline: Date.now() + 10 });
  const rejected = assert.rejects(expired, { code: 'refused' });
  await new Promise(resolve => setTimeout(resolve, 20)); release(); await first; await rejected;
  assert.equal(f.vault.writes, 1); assert.equal(f.real.connections.state.keys.anthropic, undefined);
  f.vault.replace = async () => { throw new Error('SECRET_STORAGE'); };
  await assert.rejects(f.aiWrite('keys.remove', { provider: 'openai' }), { code: 'outcome_unknown' });
});
