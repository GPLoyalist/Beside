import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { startControlBroker } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';
import { COMMANDS, cliOutput, validate } from '../src/control/registry.mjs';
import { ControlError, ERRORS } from '../src/control/protocol.mjs';
import { cliTransport, integrationFixture } from './control-ai-settings-integration-fixture.mjs';
import { SECRET, QUESTION, digestStore } from './control-ai-read-fixture.mjs';

const root = new URL('..', import.meta.url).pathname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(5); } assert.fail('fixture did not reach boundary'); }
async function fixture(t, options = {}) {
  const { oversize, transport: useTransport, browser: browserOverrides, ...brokerOptions } = options;
  const f = await integrationFixture(t, { oversize });
  const browser = { state: () => 'ready', identity: async () => ({ profileName: 'synthetic', version: '1' }), windows: async () => [], settings: f.pipe.settings, ...browserOverrides };
  const broker = await startControlBroker({ directory: join(f.directory, 'c'), profile: { id: 'a'.repeat(32), idSource: 'profile' },
    browser, aiRead: f.aiRead, health: () => ({ state: f.state.value }), ...brokerOptions });
  t.after(() => broker.close());
  const record = readRecords(join(f.directory, 'c')).records[0];
  const client = await connect(record); t.after(() => client.close());
  const transport = useTransport ? await cliTransport(t, record, join(f.directory, 'p')) : null;
  const cli = (args, extra = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [join(root, 'cli/beside.mjs'), ...args, '--instance', broker.instanceId, ...(extra.text ? [] : ['--json'])],
      { env: { PATH: '/usr/bin:/bin', BESIDE_CONTROL_DIR: transport?.directory ?? join(f.directory, 'c') }, timeout: 15000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr, json: extra.text ? null : JSON.parse(stdout) }));
    extra.started?.(child);
  });
  return { ...f, broker, client, record, cli, transport };
}
const request = (f, method, params, requestId) => f.client.request(method, { params, ...(requestId ? { requestId } : {}) });
function nullRequest(f, method) {
  // The ordinary client omits null params; send the malformed frame itself.
  const socket = f.client.socket, original = socket.write;
  socket.write = function (data, ...args) { const frame = JSON.parse(data); frame.params = null; return original.call(this, JSON.stringify(frame) + '\n', ...args); };
  try { return request(f, method, {}); } finally { socket.write = original; }
}
const safe = value => assert.doesNotMatch(JSON.stringify(value), new RegExp(SECRET + '|HIDDEN_LINK_TARGET|ARCHIVED_EDIT_ONLY'));

test('AI reads use the live service through broker/CLI, preserve shell text, page/revision/branch and expose no hidden payload', async t => {
  const f = await fixture(t), before = digestStore(join(f.directory, 'sessions'));
  const first = await f.cli(['session', 'list', '--limit', '2']);
  assert.equal(first.code, 0); assert.equal(first.stderr, '');
  const rest = await f.cli(['session', 'list', '--after', first.json.result.next]);
  assert.equal(rest.code, 0);
  assert.equal(new Set([...first.json.result.items, ...rest.json.result.items].map(row => row.id)).size, 5);
  const shown = await f.cli(['session', 'show', f.rows.cold.id, '--limit', '2']);
  assert.equal(shown.code, 0); assert.equal(shown.json.result.messages[0].text, QUESTION);
  assert.equal(shown.json.result.messages[0].attachmentCount, 2);
  const next = await f.cli(['session', 'show', f.rows.cold.id, '--after', String(shown.json.result.next), '--revision', '0']);
  assert.equal(next.code, 0); assert.equal(next.json.result.messages.at(-1).state, 'errored');
  assert.equal((await request(f, 'session.show', { id: f.rows.branch.id })).result.session.parent.id, f.rows.cold.id);
  assert.equal((await f.cli(['session', 'show', f.rows.edited.id, '--revision', '0'])).json.error.code, 'stale_reference');
  const query = '  한글자료\n\n그대로 보존  ';
  const found = await f.cli(['session', 'search', query]);
  assert.equal(found.code, 0); assert.equal(found.json.result.items.length, 2);
  const gui = await (await fetch(f.connection.origin + '/api/search?q=' + encodeURIComponent(query),
    { headers: { Authorization: `Bearer ${f.connection.token}` } })).json();
  // The GUI and CLI share search identities, including the branch.
  assert.deepEqual(found.json.result.items.map(x => x.id).sort(), gui.items.map(x => x.id).sort());
  const models = await f.cli(['models', 'list', '--limit', '2']);
  assert.equal(models.json.result.nextOffset, 2);
  f.mock.runtime.chatgpt.catalogs.values().next().value.epoch = 1;
  const stale = await f.cli(['models', 'list']);
  assert.equal(stale.json.result.chatgptCatalog, 'stale');
  const accounts = await f.cli(['accounts', 'status']);
  assert.equal(accounts.json.result.source, 'memory'); assert.equal(accounts.json.result.freshness, 'unverified');
  for (const row of [first, rest, shown, next, found, models, stale, accounts]) {
    safe(row); assert.equal(validate(cliOutput(row.json.command).stdout, row.json), null);
  }
  assert.deepEqual(digestStore(join(f.directory, 'sessions')), before);
  assert.equal(f.mock.calls.createAgent, 0); assert.equal(f.mock.calls.prompt, 0);
});

test('all ten commands have help/schema and strict numeric/boolean/option boundaries, null errors never echo input', async t => {
  const f = await fixture(t);
  const names = ['session.list', 'session.show', 'session.search', 'models.list', 'accounts.status', 'settings.list', 'settings.describe', 'settings.get', 'settings.set', 'settings.reset'];
  assert.equal(COMMANDS.filter(x => x.status === 'available').length, 143);
  for (const name of names) {
    assert.equal((await f.cli(['help', ...name.split('.')])).code, 0);
    assert.equal((await f.cli(['schema', ...name.split('.')])).code, 0);
    await assert.rejects(nullRequest(f, name), error => error.code === 'invalid_params' && error.details === undefined);
    await assert.rejects(request(f, name, { [SECRET]: SECRET }), error => error.code === 'invalid_params' && error.details === undefined && !error.message.includes(SECRET));
  }
  for (const words of [
    ['session', 'list', '--limit', '01'], ['session', 'list', '--limit', '1e1'], ['session', 'list', '--order', 'ASC'],
    ['session', 'list', '--after', '9007199254740992:' + f.rows.cold.id], ['session', 'list', '--limit', '31'],
    ['session', 'show', f.rows.cold.id, '--after', '0'], ['session', 'show', f.rows.cold.id, '--revision', '9007199254740992'],
    ['session', 'show', f.rows.cold.id, '--after', '1:' + f.rows.cold.id, '--revision', '0'],
    ['models', 'list', '--offset=-1'], ['models', 'list', '--offset', '0x10'], ['models', 'list', '--limit', '101'],
    ['accounts', 'status', '--limit', '1'], ['session', 'search', 'a', 'b'],
    ['settings', 'set', 'general.autoScroll', 'TRUE'], ['settings', 'set', 'general.autoScroll', '1'],
    ['settings', 'get', 'general.autoScroll', '--if-revision', 'general.autoScroll:1110'],
    ['settings', 'set', 'general.autoScroll', 'false', '--if-revision', 'general.smoothScroll:1110'],
    ['settings', 'get', 'browser.search.suggest.enabled'],
  ]) {
    const result = await f.cli(words); assert.equal(result.code, 2, words.join(' '));
    assert.equal(result.json.error.code, 'usage_error');
  }
  assert.equal(f.prefs.writes.length, 0);
  for (const words of [['session', 'list', '--' + SECRET], ['session', SECRET], ['session', 'list', '--limit', SECRET]]) {
    const result = await f.cli(words); assert.equal(result.code, 2); safe(result);
  }
});

test('human AI text quotes terminal controls and distinguishes memory/unverified, catalog and pagination', async t => {
  const f = await fixture(t);
  f.mock.auth.profiles[0].displayName = 'name\n\x1b[31m\x9b1m\u2028\u202e\u2066end';
  f.mock.catalog[0].name = 'model\r\x1b[2J';
  for (const args of [['accounts', 'status'], ['models', 'list', '--limit', '1'], ['session', 'show', f.rows.cold.id, '--limit', '1'], ['session', 'list', '--limit', '1']]) {
    const result = await f.cli(args, { text: true });
    assert.equal(result.code, 0); assert.doesNotMatch(result.stdout, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/);
    if (args[0] === 'accounts') { assert.match(result.stdout, /memory.*unverified/); assert.match(result.stdout, /\\n\\u001b/); }
    else assert.match(result.stdout, /다음 페이지/);
    safe(result);
  }
});

test('CLI search keeps healthy matches and explicitly reports a skipped oversized conversation in JSON and human text', async t => {
  const f = await fixture(t, { oversize: true });
  const result = await f.cli(['session', 'search', '한글자료']);
  assert.equal(result.code, 0); assert.equal(result.json.result.partial, true);
  assert.deepEqual(result.json.result.skipped, [{ id: f.rows.oversize.id, reason: 'read_limit' }]);
  assert.ok(result.json.result.items.some(item => item.id === f.rows.cold.id));
  assert.equal(validate(cliOutput('session.search').stdout, result.json), null);
  const shown = await f.cli(['session', 'search', '한글자료'], { text: true });
  assert.equal(shown.code, 0); assert.match(shown.stdout, /읽지 못한 대화 1개.*불완전/); assert.match(shown.stdout, /read_limit/);
  const empty = await f.cli(['session', 'search', 'NO_SYNTHETIC_MATCH']);
  assert.deepEqual(empty.json.result.items, []); assert.equal(empty.json.result.partial, true); assert.equal(empty.json.result.next, null);
  const emptyText = await f.cli(['session', 'search', 'NO_SYNTHETIC_MATCH'], { text: true });
  assert.match(emptyText.stdout, /이 페이지에서 확인한 범위에 일치하는 대화 없음/);
  assert.match(emptyText.stdout, /읽지 못한 대화 1개.*불완전/); assert.doesNotMatch(emptyText.stdout, /^대화 없음$/m);
  const help = await f.cli(['help', 'session', 'search'], { text: true });
  assert.match(help.stdout, /이 페이지 기준.*partial=false.*앞선 누락.*자동 페이지 조회는 하지/);
  assert.equal((await f.cli(['session', 'show', f.rows.oversize.id])).json.error.code, 'refused');
});

test('settings native adapter over socket: allowlist, current comparison, lock, one write per requestId and reset', async t => {
  const f = await fixture(t), key = 'general.autoScroll';
  assert.equal((await f.cli(['settings', 'list'])).json.result.settings.length, 5);
  assert.equal((await f.cli(['settings', 'describe', 'browser.tabs.loadInBackground'])).json.result.setting.uiInverted, true);
  const prior = (await f.cli(['settings', 'get', key])).json.result.setting;
  const params = { key, value: false, ifRevision: prior.revision };
  const a = await request(f, 'settings.set', params, 'same-write');
  const b = await request(f, 'settings.set', params, 'same-write');
  assert.equal(a.replayed, false); assert.equal(b.replayed, true); assert.deepEqual(a.result, b.result);
  assert.equal(f.prefs.writes.length, 1); assert.equal(f.prefs.saves, 1);
  await assert.rejects(request(f, 'settings.set', { key, value: true, ifRevision: prior.revision }), { code: 'stale_reference' });
  f.prefs.rows.get(key).locked = true;
  const locked = (await f.cli(['settings', 'get', key])).json.result.setting;
  assert.equal(locked.userValue, null); assert.equal(locked.hasUserValue, true); assert.equal(locked.source, 'policy');
  for (const action of ['set', 'reset']) {
    const result = await f.cli(['settings', action, key, ...(action === 'set' ? ['true'] : [])]);
    assert.equal(result.code, 6); assert.equal(result.json.error.code, 'setting_locked');
  }
  f.prefs.rows.get(key).locked = false;
  const reset = await f.cli(['settings', 'reset', key]);
  assert.equal(reset.code, 0); assert.equal(reset.json.result.after.hasUserValue, false);
  assert.equal(reset.json.result.changed, true);
  assert.equal(ERRORS.setting_locked.retryable, false);
  for (const key of ['browser.tabs.loadInBackground', 'browser.download.useDownloadDir']) {
    const shown = await f.cli(['settings', 'get', key], { text: true });
    assert.match(shown.stdout, /effective=true/); assert.match(shown.stdout, /화면 스위치.*꺼짐.*pref 값과 반대/);
  }
});

test('settings cancellation preserves sent effect/replay; late parent deadline prevents a write; lost answer stays unknown', async t => {
  const f = await fixture(t, { limits: { deadline: 180 } }), key = 'general.autoScroll';
  f.pipe.hold = true;
  const controller = new AbortController();
  const writing = f.client.request('settings.set', { params: { key, value: false }, requestId: 'cancel-effect' }, { signal: controller.signal });
  await until(() => f.pipe.sent.length === 1);
  controller.abort(new ControlError('interrupted')); await assert.rejects(writing, { code: 'interrupted' });
  f.pipe.deliver(f.pipe.sent[0]);
  const replay = await request(f, 'settings.set', { key, value: false }, 'cancel-effect');
  assert.equal(replay.result.after.effectiveValue, false); assert.equal(f.prefs.writes.length, 1);
  const late = request(f, 'settings.set', { key, value: true }, 'late-write');
  await assert.rejects(late, { code: 'outcome_unknown' });
  assert.equal(f.pipe.deliver(f.pipe.sent[1]).error, 'deadline');
  await assert.rejects(request(f, 'settings.set', { key, value: true }, 'late-write'), { code: 'outcome_unknown' });
  assert.equal(f.prefs.writes.length, 1); assert.equal(f.pipe.bridge.pending.size, 0);
  f.pipe.hold = false; f.pipe.reply = () => null;
  await assert.rejects(request(f, 'settings.set', { key, value: true }, 'lost-answer'), { code: 'outcome_unknown' });
  assert.equal(f.prefs.writes.length, 2);
  f.pipe.reply = value => ({ ok: true, value });
  assert.equal((await request(f, 'settings.get', { key })).result.setting.effectiveValue, true);
  await assert.rejects(request(f, 'settings.set', { key, value: true }, 'lost-answer'), { code: 'outcome_unknown' });
  assert.equal(f.prefs.writes.length, 2);
});

test('AI failure is independent; broker bounds hung reads, cancel/disconnect cleanup, late answers and fresh same-ID reads', async t => {
  const pending = [];
  const f = await fixture(t, { limits: { deadline: 80, inflight: 1 }, aiRead: (_method, _params, timing) => new Promise(resolve => pending.push({ resolve, ...timing })) });
  const p = request(f, 'accounts.status', {}, 'hung');
  await until(() => pending.length === 1);
  assert.ok(pending[0].deadline - Date.now() <= 80); assert.equal(pending[0].signal.aborted, false);
  await assert.rejects(p, { code: 'wait_timeout' }); assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve({ source: 'memory', freshness: 'unverified', state: 'disconnected', activeProfileId: null, profiles: [] });
  const controller = new AbortController();
  const cancelled = f.client.request('accounts.status', { params: {}, requestId: 'hung' }, { signal: controller.signal });
  await until(() => pending.length === 2); controller.abort();
  await assert.rejects(cancelled); await until(() => pending[1].signal.aborted);
  assert.equal((await request(f, 'windows.list')).result.windows.length, 0);
  const other = await connect(f.record), disconnected = other.request('accounts.status');
  await until(() => pending.length === 3); other.close(); await assert.rejects(disconnected);
  await until(() => pending[2].signal.aborted);
  const stopped = request(f, 'accounts.status'); await until(() => pending.length === 4);
  f.broker.stop(); await assert.rejects(stopped, { code: 'app_stopping' });
  assert.equal(pending[3].signal.aborted, true);

  const live = await fixture(t);
  for (const [state, code] of [['starting', 'service_starting'], ['failed', 'refused'], ['stopping', 'app_stopping']]) {
    live.state.value = state;
    await assert.rejects(request(live, 'session.list'), { code });
    assert.equal((await request(live, 'windows.list')).result.windows.length, 0);
  }
});

test('settings CLI timeout and Ctrl-C end only the wait, fixed diagnostics retain requestId, and unsent refusal can retry', async t => {
  const f = await fixture(t), key = 'general.autoScroll';
  f.pipe.hold = true;
  const timed = f.cli(['settings', 'set', key, 'false', '--timeout', '150ms', '--request-id', 'cli-timeout']);
  await until(() => f.pipe.sent.length === 1);
  const timeout = await timed;
  assert.equal(timeout.code, 7); assert.equal(timeout.json.error.code, 'outcome_unknown');
  assert.equal(timeout.json.error.retryable, false); assert.equal(timeout.json.error.details.wait, 'timeout');
  assert.equal(timeout.json.error.details.instanceId, f.broker.instanceId); assert.equal(timeout.json.error.details.outcome, 'unknown');
  assert.equal(timeout.json.error.details.requestId, 'cli-timeout');
  assert.equal(timeout.stdout.trim().split('\n').length, 1); assert.match(timeout.stderr, /자동 재시도하지/);
  f.pipe.deliver(f.pipe.sent[0]);
  const recovered = await f.cli(['settings', 'set', key, 'false', '--request-id', 'cli-timeout']);
  assert.equal(recovered.code, 0); assert.equal(f.prefs.writes.length, 1);
  let child;
  const interrupted = f.cli(['settings', 'set', key, 'true', '--request-id', 'cli-interrupted'], { started: value => { child = value; } });
  await until(() => f.pipe.sent.length === 2); child.kill('SIGINT');
  const stopped = await interrupted;
  assert.equal(stopped.code, 7); assert.equal(stopped.json.error.code, 'outcome_unknown');
  assert.equal(stopped.json.error.retryable, false); assert.equal(stopped.json.error.details.wait, 'interrupted');
  assert.equal(stopped.json.error.details.instanceId, f.broker.instanceId); assert.equal(stopped.json.error.details.requestId, 'cli-interrupted');
  assert.equal(stopped.json.error.details.outcome, 'unknown');
  f.pipe.deliver(f.pipe.sent[1]);
  assert.equal((await f.cli(['settings', 'set', key, 'true', '--request-id', 'cli-interrupted'])).code, 0);
  assert.equal(f.prefs.writes.length, 2);
  f.pipe.hold = false; f.pipe.open = false;
  assert.equal((await f.cli(['settings', 'set', key, 'false', '--request-id', 'cli-unsent'])).json.error.code, 'service_starting');
  assert.equal(f.prefs.writes.length, 2); assert.equal(f.pipe.sent.length, 2);
  f.pipe.open = true;
  assert.equal((await f.cli(['settings', 'set', key, 'false', '--request-id', 'cli-unsent'])).code, 0);
  assert.equal(f.prefs.writes.length, 3);
});

const effectCommands = [
  ['settings.set', ['settings', 'set', 'general.autoScroll', 'false']],
  ['settings.reset', ['settings', 'reset', 'general.autoScroll']],
  ...['click', 'fill', 'select'].map(action => [`page.${action}`, ['page', action, 't' + '1'.repeat(16),
    '--snapshot', 's' + '2'.repeat(16), '--ref', 'e' + '3'.repeat(16),
    ...(action === 'fill' ? ['--text', SECRET] : action === 'select' ? ['--value', SECRET] : [])]]),
  ['page.find', ['page', 'find', 't' + '1'.repeat(16), '--text', SECRET]],
  ['page.scroll', ['page', 'scroll', 't' + '1'.repeat(16), '--y', '25']],
];

async function heldEffect(t, name) {
  const calls = [];
  const hold = params => new Promise((_resolve, reject) => calls.push({ params, reject }));
  const f = await fixture(t, { transport: true, browser: { pageAction: hold, findPage: hold, scrollPage: hold } });
  f.pipe.hold = true;
  if (name === 'settings.reset') f.prefs.rows.get('general.autoScroll').userValue = false;
  const settings = name.startsWith('settings.');
  return Object.assign(f, {
    effects: () => settings ? f.pipe.sent.length : calls.length,
    finish: () => {
      if (settings) f.pipe.deliver(f.pipe.sent[0]);
      else calls[0].reject(new ControlError('refused', undefined, { reason: 'synthetic_effect_finished' }));
    },
    async replay() {
      const frame = f.transport.requests[0];
      if (settings) {
        await request(f, name, frame.params, frame.requestId); // join if the broker is still settling
        const answer = await request(f, name, frame.params, frame.requestId);
        assert.equal(answer.replayed, true); assert.equal(answer.result.changed, true);
        assert.equal(f.prefs.writes.length, 1);
        // An intervening GUI change is not overwritten by a cached result.
        const guiValue = !answer.result.after.effectiveValue;
        f.prefs.rows.get('general.autoScroll').userValue = guiValue;
        assert.equal((await request(f, name, frame.params, frame.requestId)).replayed, true);
        assert.equal(f.prefs.rows.get('general.autoScroll').userValue, guiValue);
        assert.equal(f.prefs.writes.length, 1);
      } else {
        await assert.rejects(request(f, name, frame.params, frame.requestId),
          error => error.code === 'refused' && error.details.reason === 'synthetic_effect_finished');
      }
      assert.equal(settings ? f.pipe.sent.length : calls.length, 1);
      await assert.rejects(request(f, name, { ...frame.params, ...(settings ? { ifRevision: 'general.autoScroll:1110' } : { tab: 't' + '4'.repeat(16) }) }, frame.requestId), { code: 'request_id_conflict' });
    },
  });
}

function unknown(answer, f, name, wait, requestId) {
  assert.equal(answer.code, 7, answer.stdout + answer.stderr);
  assert.equal(answer.json.ok, false); assert.equal(answer.json.error.code, 'outcome_unknown');
  assert.equal(answer.json.error.retryable, false);
  assert.deepEqual(answer.json.error.details, { outcome: 'unknown', instanceId: f.broker.instanceId, requestId, wait });
  assert.equal(validate(cliOutput(name).stdout, answer.json), null);
  assert.equal(answer.stdout.trim().split('\n').length, 1);
  assert.ok(answer.stderr.includes(`beside: instance ${JSON.stringify(f.broker.instanceId)} · requestId ${JSON.stringify(requestId)}\n`));
  assert.match(answer.stderr, /자동 재시도하지/);
  assert.doesNotMatch(answer.stdout + answer.stderr, new RegExp(SECRET + '|SYNTHETIC_RAW_TRANSPORT_SECRET|\x1b'));
}

for (const wait of ['timeout', 'interrupted', 'connection_lost']) {
  test(`effect CLI ${wait} is non-retryable after dispatch and reuses the same broker receipt`, async t => {
    for (const [name, args] of effectCommands) await t.test(name, async t => {
      const f = await heldEffect(t, name), id = `c2-${name}-${wait}`;
      let child;
      const pending = f.cli([...args, '--request-id', id, '--timeout', wait === 'timeout' ? '300ms' : '3s'], { started: value => { child = value; } });
      await until(() => f.effects() === 1);
      if (wait === 'interrupted') child.kill('SIGINT');
      if (wait === 'connection_lost') f.transport.drop();
      unknown(await pending, f, name, wait, id);
      assert.equal(f.transport.requests.length, 1, 'the CLI never retries');
      f.finish();
      await f.replay();
    });
  });
}

test('effect CLI human diagnostics disclose the generated ID in a fixed safe format', async t => {
  for (const [index, [name, args]] of effectCommands.entries()) await t.test(name, async t => {
    const f = await heldEffect(t, name);
    const wait = ['timeout', 'interrupted', 'connection_lost'][index % 3];
    let child;
    const pending = f.cli([...args, '--timeout', wait === 'timeout' ? '300ms' : '3s'], { text: true, started: value => { child = value; } });
    await until(() => f.effects() === 1);
    if (wait === 'interrupted') child.kill('SIGINT');
    if (wait === 'connection_lost') f.transport.drop();
    const answer = await pending, id = f.transport.requests[0].requestId;
    assert.equal(answer.code, 7); assert.equal(answer.stdout, '');
    assert.match(id, /^[a-f0-9-]{36}$/);
    assert.ok(answer.stderr.includes(`beside: instance ${JSON.stringify(f.broker.instanceId)} · requestId ${JSON.stringify(id)}\n`));
    assert.equal(answer.stderr.trim().split('\n').length, 2);
    assert.doesNotMatch(answer.stderr, new RegExp(SECRET + '|SYNTHETIC_RAW_TRANSPORT_SECRET|[\x00-\x09\x0b-\x1f\x7f-\x9f]'));
    f.finish(); await f.replay();
  });
});

test('effect CLI pre-request timeout, interrupt and connection failure retain their unsent meaning', async t => {
  for (const [name, args] of [effectCommands[0], effectCommands[2]]) for (const wait of ['timeout', 'interrupted', 'connection_lost']) {
    await t.test(`${name} ${wait}`, async t => {
      const f = await heldEffect(t, name); f.transport.holdHandshake = true;
      if (wait === 'connection_lost') await f.transport.close();
      let child;
      const pending = f.cli([...args, '--timeout', wait === 'timeout' ? '200ms' : '3s'], { started: value => { child = value; } });
      if (wait === 'interrupted') { await until(() => f.transport.accepted === 1); child.kill('SIGINT'); }
      const answer = await pending, code = { timeout: 'wait_timeout', interrupted: 'interrupted', connection_lost: 'control_unavailable' }[wait];
      assert.equal(answer.code, ERRORS[code].exit); assert.equal(answer.json.error.code, code);
      assert.equal(answer.json.error.retryable, ERRORS[code].retryable);
      assert.equal(answer.json.error.details?.outcome, undefined);
      assert.doesNotMatch(answer.stderr, /requestId /);
      assert.equal(f.effects(), 0); assert.equal(f.transport.requests.length, 0);
    });
  }
});

test('read CLI timeout and Ctrl-C remain 124/130 and connection loss is not an unknown effect', async t => {
  for (const [name, args] of [['settings.get', ['settings', 'get', 'general.autoScroll']], ['accounts.status', ['accounts', 'status']],
    ['page.wait', ['page', 'wait', 't' + '1'.repeat(16), '--ready', 'complete']]]) {
    for (const wait of ['timeout', 'interrupted', 'connection_lost']) await t.test(`${name} ${wait}`, async t => {
      const calls = [], hold = (...args) => new Promise(resolve => calls.push({ args, resolve }));
      const f = await fixture(t, { transport: true, aiRead: hold, browser: { waitPage: hold } });
      f.pipe.hold = true;
      let child;
      const pending = f.cli([...args, '--timeout', wait === 'timeout' ? '300ms' : '3s'], { started: value => { child = value; } });
      await until(() => f.pipe.sent.length + calls.length === 1);
      if (wait === 'interrupted') child.kill('SIGINT');
      if (wait === 'connection_lost') f.transport.drop();
      const answer = await pending, code = { timeout: 'wait_timeout', interrupted: 'interrupted', connection_lost: 'control_unavailable' }[wait];
      assert.equal(answer.code, ERRORS[code].exit); assert.equal(answer.json.error.code, code);
      assert.equal(answer.json.error.retryable, ERRORS[code].retryable);
      assert.equal(answer.json.error.details?.outcome, undefined);
      assert.doesNotMatch(answer.stderr, /requestId /);
      if (f.pipe.sent.length) f.pipe.deliver(f.pipe.sent[0]);
      for (const call of calls) call.resolve({});
      assert.equal(f.prefs.writes.length, 0);
    });
  }
});

test('effect CLI keeps definitive broker errors and never reflects unknown exception text', async t => {
  for (const code of ['wait_timeout', 'interrupted', 'control_unavailable', 'service_starting', 'setting_locked', 'stale_reference', 'outcome_unknown', 'raw']) {
    await t.test(code, async t => {
      const browser = { settings: async () => {
        if (code === 'raw') throw new Error(SECRET + '\n\x1b[2J');
        throw new ControlError(code, undefined, { reason: 'synthetic_confirmed', ...(code === 'outcome_unknown'
          ? { instanceId: SECRET + '\n\x1b[2J', requestId: SECRET + '\n\x1b[2J' } : {}) });
      } };
      const f = await fixture(t, { browser }), answer = await f.cli(['settings', 'set', 'general.autoScroll', 'false', '--request-id', 'c2-confirmed']);
      const expected = code === 'raw' ? 'internal_error' : code;
      assert.equal(answer.code, ERRORS[expected].exit); assert.equal(answer.json.error.code, expected);
      assert.equal(answer.json.error.retryable, ERRORS[expected].retryable);
      assert.equal(answer.json.error.message, ERRORS[expected].message);
      assert.equal(answer.json.error.details?.reason, code === 'raw' ? undefined : 'synthetic_confirmed');
      assert.equal(answer.json.error.details?.wait, undefined);
      if (code === 'outcome_unknown') {
        assert.equal(answer.json.error.details.instanceId, f.broker.instanceId);
        assert.equal(answer.json.error.details.requestId, 'c2-confirmed');
        assert.ok(answer.stderr.includes(`beside: instance ${JSON.stringify(f.broker.instanceId)} · requestId "c2-confirmed"\n`));
      }
      assert.doesNotMatch(answer.stdout + answer.stderr, new RegExp(SECRET + '|\x1b'));
      assert.equal(f.prefs.writes.length, 0);
    });
  }
});

test('actual parent dispatch forwards only the five control settings operations with shutdown guard', async () => {
  const source = readFileSync(new URL('../browser/BesideControl.sys.mjs', import.meta.url), 'utf8');
  const calls = [];
  // Execute the complete parent body, replacing only imports and privileged services.
  const parent = new Function('handleSettings', source.replace(/^import .*;$/gm, '').replace(/^export /gm, '') + '\nreturn BesideControl;')(
    (action, args, stopped) => { calls.push({ action, args, stopped: stopped() }); return { settings: [] }; });
  for (const action of ['list', 'describe', 'get', 'set', 'reset']) parent.answer(`control-settings-${action}`, { deadline: 123 });
  parent.quitting = {};
  parent.answer('control-settings-get', { deadline: 456 });
  assert.deepEqual(calls.map(x => x.action), ['list', 'describe', 'get', 'set', 'reset', 'get']);
  assert.equal(calls[0].stopped, false); assert.equal(calls.at(-1).stopped, true);
  assert.throws(() => parent.answer('control-settings-secret', {}), /Unknown control operation/);
});
