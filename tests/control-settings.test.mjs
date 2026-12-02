import assert from 'node:assert/strict';
import test from 'node:test';
import { ERRORS } from '../src/control/protocol.mjs';
import { validate } from '../src/control/registry.mjs';
import { SETTING_KEYS, SETTINGS_COMMANDS } from '../src/control/settings-contract.mjs';
import { prefsFixture, settingsPipe } from './control-settings-fixture.mjs';

const smooth = 'general.smoothScroll';
const auto = 'general.autoScroll';
const warn = 'browser.tabs.warnOnClose';
const background = 'browser.tabs.loadInBackground';
const downloads = 'browser.download.useDownloadDir';
const key = warn;

function setup(t, OS) {
  const fixture = prefsFixture(OS);
  const pipe = settingsPipe(fixture);
  t.after(() => pipe.close());
  return { ...pipe, pipe, fixture };
}

test('lists the full fixed catalog with live defaults and platform, scope and UI polarity metadata', async t => {
  const { settings, fixture } = setup(t, 'Linux');
  assert.deepEqual(SETTING_KEYS, [smooth, auto, warn, background, downloads]);
  const result = await settings('list', {});
  assert.equal(validate(SETTINGS_COMMANDS.list.result, result), null);
  assert.deepEqual(result.settings.map(row => [row.key, row.defaultValue, row.uiInverted]), [
    [smooth, true, false], [auto, false, false], [warn, false, false], [background, true, true], [downloads, true, true],
  ]);
  for (const row of result.settings) {
    assert.deepEqual(row.platforms, ['darwin', 'linux', 'win32']);
    assert.equal(row.scope, 'profile');
    assert.equal(row.restartRequired, false);
    assert.equal(row.userValue, null);
    assert.equal(row.source, 'default');
    assert.equal(row.effectiveValue, row.defaultValue);
    assert.deepEqual((await settings('describe', { key: row.key })).setting, row);
  }
  assert.deepEqual(fixture.writes, []);
  assert.equal(fixture.saves, 0);
});

test('a locked pref reports only the live default and presence of hidden user value, refusing both writes', async t => {
  const { settings, fixture } = setup(t);
  const entry = fixture.rows.get(key);
  entry.userValue = true;
  const unlocked = (await settings('get', { key })).setting;
  assert.deepEqual(unlocked, { key, type: 'boolean', defaultValue: false, userValue: true, effectiveValue: true,
    hasUserValue: true, locked: false, source: 'user', revision: `${key}:0110` });
  entry.locked = true;
  assert.deepEqual((await settings('get', { key })).setting, { ...unlocked, effectiveValue: false, userValue: null,
    locked: true, source: 'policy', revision: `${key}:0011` });
  assert.deepEqual(fixture.native('set', { key, value: false }), { error: 'setting_locked' });
  for (const [action, params] of [['set', { key, value: true }], ['reset', { key }]]) {
    await assert.rejects(settings(action, params), { code: ERRORS.setting_locked ? 'setting_locked' : 'refused',
      details: { key, reason: 'setting_locked' } });
  }
  assert.equal(entry.userValue, true);
  assert.deepEqual(fixture.writes, []);
  assert.equal(fixture.saves, 0);
});

test('setting an already effective value neither writes a user value nor removes an existing equal one', async t => {
  const { settings, fixture } = setup(t);
  const equalDefault = await settings('set', { key, value: false });
  assert.equal(equalDefault.changed, false);
  assert.deepEqual(equalDefault.before, equalDefault.after);
  assert.equal(equalDefault.after.hasUserValue, false);
  // Firefox can retain an equal user value (for example preset input at startup).
  fixture.rows.get(key).userValue = false;
  const equalUser = await settings('set', { key, value: false });
  assert.equal(equalUser.changed, false);
  assert.deepEqual(equalUser.before, equalUser.after);
  assert.equal(equalUser.after.userValue, false);
  assert.deepEqual(fixture.writes, []);
  assert.equal(fixture.saves, 0);
  const reset = await settings('reset', { key });
  assert.equal(reset.changed, true);
  assert.equal(reset.before.effectiveValue, reset.after.effectiveValue);
  assert.equal(reset.after.hasUserValue, false);
  assert.equal((await settings('reset', { key })).changed, false);
  assert.deepEqual(fixture.writes, [['clear', key]]);
  assert.equal(fixture.saves, 1);
});

test('set lets Firefox keep sticky equal values or clear ordinary equal values and reset reads the current default', async t => {
  const { settings, fixture } = setup(t);
  await settings('set', { key, value: true });
  const ordinary = await settings('set', { key, value: false });
  assert.equal(ordinary.changed, true);
  assert.equal(ordinary.after.hasUserValue, false);
  await settings('set', { key: smooth, value: false });
  const sticky = await settings('set', { key: smooth, value: true });
  assert.equal(sticky.after.userValue, true);
  assert.equal(sticky.after.defaultValue, true);
  fixture.rows.get(smooth).defaultValue = false;
  const reset = await settings('reset', { key: smooth });
  assert.equal(reset.before.effectiveValue, true);
  assert.equal(reset.after.effectiveValue, false);
  assert.equal(reset.after.defaultValue, false);
  assert.equal(reset.after.userValue, null);
  assert.equal(fixture.saves, 5);
});

test('active-profile pref observer sees CLI changes and subsequent external edits show in get', async t => {
  const { settings, fixture } = setup(t);
  const otherProfile = prefsFixture();
  const notifications = [];
  fixture.effectObserver = (pref, value) => notifications.push([pref, value]);
  fixture.prefs.setBoolPref(background, false);
  assert.equal((await settings('get', { key: background })).setting.userValue, false);
  await settings('reset', { key: background });
  assert.deepEqual(notifications, [[background, false], [background, true]]);
  assert.equal(otherProfile.native('get', { key: background }).setting.userValue, null);
  assert.deepEqual(otherProfile.writes, []);
});

test('concurrent set/reset requests have ordered native effects, with a precondition for stale GUI state', async t => {
  const { settings, fixture } = setup(t);
  const initial = (await settings('get', { key })).setting;
  const [set, reset] = await Promise.all([settings('set', { key, value: true }), settings('reset', { key })]);
  assert.ok(set.changed && reset.changed);
  assert.deepEqual(set.after, reset.before);
  assert.deepEqual(reset.after, initial);
  assert.deepEqual(fixture.writes, [['set', key, true], ['clear', key]]);
  fixture.prefs.setBoolPref(key, true);
  await assert.rejects(settings('reset', { key, ifRevision: initial.revision }), { code: 'stale_reference' });
  const next = (await settings('get', { key })).setting;
  assert.equal((await settings('reset', { key, ifRevision: next.revision })).after.effectiveValue, false);
});

test('a write nested in a pref observer is refused immediately and never runs later', async t => {
  const { settings, fixture } = setup(t);
  let nested;
  fixture.effectObserver = () => { nested = fixture.native('reset', { key }); };
  assert.equal((await settings('set', { key, value: true })).after.effectiveValue, true);
  assert.deepEqual(nested, { error: 'busy' });
  assert.deepEqual(fixture.writes, [['set', key, true]]);
});

test('strict parameter checks at both pipe ends reject arbitrary, compound, secret and wrong-type settings', async t => {
  const { settings, pipe, fixture } = setup(t);
  for (const [action, params] of [
    ['get', { key: 'signon.rememberSignons' }], ['reset', { key: 'network.proxy.proxy_password' }],
    ['get', { key: 'browser.search.suggest.enabled' }], ['get', { key: '__proto__' }],
    ['get', { key, profile: '/profile' }], ['set', { key, value: 'true' }], ['set', { key, value: 1 }],
    ['set', { key }], ['reset', { key, value: false }], ['list', { key }],
    ['reset', { key, ifRevision: `${auto}:0010` }], ['reset', { key, ifRevision: `${key}:0010\n` }],
  ]) {
    await assert.rejects(settings(action, params), { code: 'invalid_params' });
    assert.deepEqual(fixture.native(action, params), { error: 'invalid_params' });
  }
  await assert.rejects(settings('list', { deadline: 123 }), { code: 'invalid_params' });
  assert.deepEqual(fixture.handle('list', {}), { error: 'invalid_params' });
  assert.deepEqual(fixture.handle('list', { deadline: Date.now() + 999999 }), { error: 'invalid_params' });
  await assert.rejects(settings('toString', {}), { code: 'invalid_params' });
  assert.deepEqual(fixture.native('getPref', { key }), { error: 'invalid_params' });
  assert.deepEqual(pipe.sent, []);
  assert.deepEqual(fixture.accesses, []);
});

test('unsupported OS and runtime type cannot access or replace unrelated pref data', async t => {
  const { settings, fixture } = setup(t, 'FreeBSD');
  await assert.rejects(settings('set', { key, value: true }), { code: 'unsupported' });
  assert.deepEqual(fixture.accesses, []);
  fixture.Services.appinfo.OS = 'WINNT';
  fixture.rows.get(key).type = 32;
  for (const [action, params] of [['get', { key }], ['reset', { key }], ['set', { key, value: true }]]) {
    await assert.rejects(settings(action, params), { code: 'unsupported', details: { key, reason: 'setting_type' } });
  }
  assert.deepEqual(fixture.accesses.map(([operation]) => operation), ['type', 'type', 'type']);
  assert.deepEqual(fixture.writes, []);
});

test('a lock arriving after the first read refuses the effect, while an observer lock after effect is unknown', async t => {
  const { settings, fixture } = setup(t);
  const entry = fixture.rows.get(key);
  fixture.hooks.effective = () => { entry.locked = true; };
  await assert.rejects(settings('set', { key, value: true }), { details: { key, reason: 'setting_locked' } });
  assert.deepEqual(fixture.writes, []);
  entry.locked = false;
  delete fixture.hooks.effective;
  fixture.effectObserver = () => { entry.locked = true; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'setting_locked' } });
  assert.equal(entry.userValue, true);
  assert.deepEqual(fixture.writes, [['set', key, true]]);
});

test('a post-effect observer override is detected and preserved without another write or save', async t => {
  const { settings, fixture } = setup(t);
  fixture.hooks.afterSet = () => { delete fixture.rows.get(key).userValue; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'setting_changed' } });
  assert.equal(fixture.prefs.getBoolPref(key), false);
  assert.deepEqual(fixture.writes, [['set', key, true]]);
  assert.equal(fixture.saves, 0);
});

test('deadline expired locally, in the pipe, and after a setter cause the corresponding effect classification', async t => {
  const { settings, pipe, fixture } = setup(t);
  await assert.rejects(settings('set', { key, value: true }, { deadline: Date.now() - 1 }), { code: 'wait_timeout' });
  assert.deepEqual(pipe.sent, []);
  pipe.beforeRequest = request => { fixture.clock = request.args.deadline; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'wait_timeout', details: { key, reason: 'deadline' } });
  assert.deepEqual(fixture.writes, []);
  pipe.beforeRequest = request => { fixture.clock = request.args.deadline - 1; };
  fixture.hooks.afterSet = () => { fixture.clock += 1; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'deadline' } });
  assert.deepEqual(fixture.writes, [['set', key, true]]);
  assert.equal(fixture.saves, 0);
});

test('parent quit before and native shutdown after the effect differ, with no late write', async t => {
  const { settings, fixture } = setup(t);
  fixture.quitting = true;
  await assert.rejects(settings('set', { key, value: true }), { code: 'app_stopping' });
  assert.deepEqual(fixture.writes, []);
  fixture.quitting = false;
  fixture.effectObserver = () => { fixture.Services.startup.shuttingDown = true; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'stopping' } });
  assert.deepEqual(fixture.writes, [['set', key, true]]);
  assert.equal(fixture.saves, 0);
});

test('a sent request delivered after its bridge timer cannot overwrite a newer accepted effect', async t => {
  const { settings, pipe, fixture } = setup(t);
  pipe.hold = true;
  await assert.rejects(settings('set', { key, value: false }, { deadline: Date.now() + 40 }),
    { code: 'outcome_unknown', details: { key, reason: 'reply_lost' } });
  const [late] = pipe.sent;
  pipe.hold = false;
  assert.equal((await settings('set', { key, value: true })).after.effectiveValue, true);
  fixture.clock = late.args.deadline + 1;
  assert.deepEqual(pipe.deliver(late), { error: 'deadline' });
  assert.equal(fixture.prefs.getBoolPref(key), true);
  assert.deepEqual(fixture.writes, [['set', key, true]]);
});

test('read failure before writing is definite and a thrown native setter is conservatively uncertain', async t => {
  const { settings, fixture } = setup(t);
  const fail = () => { throw new Error('fixture private error'); };
  fixture.hooks.default = fail;
  await assert.rejects(settings('get', { key }), { code: 'browser_unavailable', details: { key, reason: 'setting_read' } });
  await assert.rejects(settings('reset', { key }), { code: 'browser_unavailable', details: { key, reason: 'setting_read' } });
  assert.deepEqual(fixture.writes, []);
  delete fixture.hooks.default;
  fixture.hooks.afterSet = fail;
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'write_failed' } });
  assert.equal(fixture.prefs.getBoolPref(key), true);
  assert.equal(fixture.saves, 0);
});

test('readback and active-profile save failures never roll back an already observed native edit', async t => {
  const { settings, fixture } = setup(t);
  const fail = () => { throw new Error('fixture private error'); };
  fixture.hooks.afterSet = () => { fixture.hooks.default = fail; };
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'readback_failed' } });
  delete fixture.hooks.default;
  fixture.hooks.save = fail;
  await assert.rejects(settings('reset', { key }), { code: 'outcome_unknown', details: { key, reason: 'save_failed' } });
  assert.equal(fixture.prefs.getBoolPref(key), false);
  assert.deepEqual(fixture.writes, [['set', key, true], ['clear', key]]);
  assert.equal(fixture.saves, 1);
});

test('strict pipe result checking rejects malformed state, list and effect reports without exposing parent data', async t => {
  const { settings, pipe, fixture } = setup(t);
  pipe.reply = value => ({ ok: true, value: { setting: { ...value.setting, source: 'user' } } });
  await assert.rejects(settings('get', { key }), { code: 'browser_unavailable', details: { reason: 'reply_invalid' } });
  pipe.reply = () => ({ ok: true, value: fixture.native('get', { key: auto }) });
  await assert.rejects(settings('get', { key }), { code: 'browser_unavailable', details: { reason: 'reply_invalid' } });
  pipe.reply = value => ({ ok: true, value: { settings: value.settings.slice(1) } });
  await assert.rejects(settings('list', {}), { code: 'browser_unavailable', details: { reason: 'reply_invalid' } });
  pipe.reply = value => ({ ok: true, value: { setting: { ...value.setting, credential: 'fixture private' } } });
  await assert.rejects(settings('describe', { key }), { code: 'browser_unavailable', details: { reason: 'reply_invalid' } });
  pipe.reply = value => ({ ok: true, value: { ...value, changed: false } });
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'reply_invalid' } });
  pipe.reply = () => ({ ok: true, value: { error: 'setting_locked', details: 'fixture private' } });
  await assert.rejects(settings('reset', { key }), { code: 'outcome_unknown', details: { key, reason: 'reply_invalid' } });
  assert.deepEqual(fixture.writes, [['set', key, true], ['clear', key]]);
});

test('pipe loss after sending and generic parent failure remain unknown for effects', async t => {
  const { settings, pipe, fixture } = setup(t);
  pipe.reply = () => ({ ok: false });
  await assert.rejects(settings('set', { key, value: true }), { code: 'outcome_unknown', details: { key, reason: 'reply_lost' } });
  pipe.reply = () => { pipe.close(); return null; };
  await assert.rejects(settings('reset', { key }), { code: 'outcome_unknown', details: { key, reason: 'reply_lost' } });
  await assert.rejects(settings('set', { key, value: true }), { code: 'browser_unavailable', details: { reason: 'unsent' } });
  assert.deepEqual(fixture.writes, [['set', key, true], ['clear', key]]);
});

test('pre-dispatch cancellation and startup refuse changes; aborting after a send keeps the effect result', async t => {
  const { settings, pipe, fixture } = setup(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(settings('set', { key, value: true }, { signal: controller.signal }), { code: 'cancelled' });
  pipe.open = false;
  await assert.rejects(settings('set', { key, value: true }), { code: 'service_starting' });
  assert.deepEqual(pipe.sent, []);
  pipe.open = true;
  const live = new AbortController();
  const writing = settings('set', { key, value: true }, { signal: live.signal });
  live.abort();
  assert.equal((await writing).changed, true);
  assert.deepEqual(fixture.writes, [['set', key, true]]);
});
