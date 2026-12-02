import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createWriteFixture, cli, MODEL } from './control-ai-write-fixture.mjs';
import { createAiWriteAdapter } from '../src/control/ai-write.mjs';
import { validate, schema } from '../src/control/registry.mjs';

const run = async (f, args) => {
  const row = await cli(args, { directory: f.directory });
  assert.equal(row.code, 0, JSON.stringify(row));
  assert.equal(validate(schema(row.json.command).cli.stdout, row.json), null);
  return row.json.result;
};

test('GUI and CLI share defaults; stored legacy levels and conversation choices remain independent', async t => {
  const f = await createWriteFixture(t);
  const get = () => run(f, ['models', 'defaults']);
  assert.equal((await get()).thinkingLevel, null);
  const kept = f.app.write.create(MODEL, 'high');
  const before = f.app.read.row(kept.id);
  assert.equal((await f.gui('/api/defaults')).status, 200);
  for (const level of ['off', 'minimal']) {
    assert.equal((await f.gui('/api/defaults', { method: 'POST', body: JSON.stringify({ thinkingLevel: level }) })).status, 200);
    assert.equal((await get()).thinkingLevel, level);
  }
  assert.equal((await run(f, ['models', 'defaults', 'set', 'reasoning', 'high'])).followUp, 'queue');
  assert.equal((await run(f, ['models', 'defaults', 'set', 'follow-up', 'steer'])).thinkingLevel, 'high');
  assert.deepEqual(await (await f.gui('/api/defaults')).json(), { thinkingLevel: 'high', followUp: 'steer' });
  assert.deepEqual(f.app.read.row(kept.id), before);
  assert.equal(f.app.write.create(MODEL).thinkingLevel, null);
  assert.equal(f.app.write.create(MODEL, 'high').thinkingLevel, 'high');
  assert.equal(f.agents.size, 0);
});

test('invalid CLI/defaults writes have no effect; unavailable and expired service reject before setter', async t => {
  const f = await createWriteFixture(t);
  for (const args of [['reasoning', 'off'], ['reasoning', 'minimal'], ['unknown', 'high'], ['follow-up', 'invalid'], ['reasoning', 'high', 'extra']]) {
    const row = await cli(['models', 'defaults', 'set', ...args], { directory: f.directory });
    assert.notEqual(row.code, 0);
  }
  assert.deepEqual(await (await f.gui('/api/defaults')).json(), { thinkingLevel: null, followUp: 'queue' });
  assert.throws(() => f.aiWrite('models.defaults.set', { key: 'reasoning', value: 'high', extra: true }), { code: 'invalid_params' });
  let writes = 0;
  const dispatch = createAiWriteAdapter(() => ({ state: 'ready', write: { defaults() { writes++; throw new Error('/private/secret'); } } }));
  assert.throws(() => dispatch('models.defaults.set', { key: 'reasoning', value: 'high' }, { deadline: 0 }), { code: 'refused' });
  assert.equal(writes, 0);
  assert.throws(() => dispatch('models.defaults.set', { key: 'reasoning', value: 'high' }), { code: 'outcome_unknown' });
  f.state.value = 'starting';
  assert.throws(() => f.aiWrite('models.defaults.set', { key: 'follow-up', value: 'steer' }), { code: 'service_starting' });
});

test('duplicate write returns retained result while fresh defaults reads observe later GUI changes', async t => {
  const f = await createWriteFixture(t), requestId = randomUUID();
  let writes = 0;
  f.effect.after = () => writes++;
  const args = ['models', 'defaults', 'set', 'reasoning', 'high', '--request-id', requestId];
  const first = await run(f, args);
  await f.gui('/api/defaults', { method: 'POST', body: JSON.stringify({ thinkingLevel: 'low' }) });
  assert.deepEqual(await run(f, args), first);
  assert.equal(writes, 1);
  assert.equal((await run(f, ['models', 'defaults'])).thinkingLevel, 'low');
});
