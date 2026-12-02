import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { BrowserBridge } from '../src/browser-bridge.mjs';
import { settingsControl } from '../src/control/settings.mjs';

// Execute the product module's body, with only the Firefox services and its
// clock supplied here. The C++ branch behavior is modelled from the pinned
// Pref::SetUserValue, PrefWrapper::WantValueKind and Preferences::ClearUser.
const source = readFileSync(new URL('../browser/BesideSettings.sys.mjs', import.meta.url), 'utf8');
const load = new Function('Services', 'Date', source.replace(/^export (?=(?:async )?function )/gm, '') + '\nreturn handleSettings;');

export function prefsFixture(OS = 'Darwin') {
  const rows = new Map([
    ['general.smoothScroll', { defaultValue: true, sticky: true }],
    ['general.autoScroll', { defaultValue: OS !== 'Linux' }],
    ['browser.tabs.warnOnClose', { defaultValue: false }],
    ['browser.tabs.loadInBackground', { defaultValue: true }],
    ['browser.download.useDownloadDir', { defaultValue: true }],
  ]);
  const fixture = { rows, accesses: [], writes: [], saves: 0, clock: null, hooks: {}, effectObserver: null, quitting: false };
  const row = (key, method) => {
    fixture.accesses.push([method, key]);
    assert.ok(rows.has(key), 'only fixture preferences may be accessed');
    fixture.hooks[method]?.(key);
    return rows.get(key);
  };
  const prefs = {
    PREF_BOOL: 128,
    getPrefType(key) { return row(key, 'type').type ?? this.PREF_BOOL; },
    getDefaultBranch(root) {
      assert.equal(root, '');
      return { getBoolPref: key => row(key, 'default').defaultValue };
    },
    prefHasUserValue(key) { return Object.hasOwn(row(key, 'hasUser'), 'userValue'); },
    prefIsLocked(key) { return row(key, 'locked').locked === true; },
    getBoolPref(key) {
      const entry = row(key, 'effective');
      return !entry.locked && Object.hasOwn(entry, 'userValue') ? entry.userValue : entry.defaultValue;
    },
    setBoolPref(key, value) {
      assert.equal(typeof value, 'boolean');
      const entry = row(key, 'set');
      fixture.writes.push(['set', key, value]);
      if (!entry.sticky && value === entry.defaultValue) delete entry.userValue;
      else entry.userValue = value;
      if (!entry.locked) fixture.effectObserver?.(key, this.getBoolPref(key));
      fixture.hooks.afterSet?.(key);
    },
    clearUserPref(key) {
      const entry = row(key, 'clear');
      fixture.writes.push(['clear', key]);
      delete entry.userValue;
      fixture.effectObserver?.(key, this.getBoolPref(key));
    },
    savePrefFile(file) {
      assert.equal(file, null);
      fixture.saves++;
      fixture.hooks.save?.();
    },
  };
  const Services = { prefs, appinfo: { OS }, startup: { shuttingDown: false } };
  const now = () => fixture.clock ?? Date.now();
  const handle = load(Services, { now });
  Object.assign(fixture, { Services, prefs, handle,
    native: (action, args = {}) => handle(action, { deadline: now() + 100, ...args }, () => fixture.quitting) });
  return fixture;
}

export function settingsPipe(fixture) {
  const input = new PassThrough();
  const pipe = { open: true, sent: [], reply: value => ({ ok: true, value }) };
  const bridge = new BrowserBridge(input, request => {
    pipe.sent.push(request);
    if (!pipe.hold) setImmediate(() => pipe.deliver(request));
  });
  return Object.assign(pipe, { bridge, settings: settingsControl(bridge, () => pipe.open),
    deliver(request) {
      if (bridge.closed) return;
      assert.equal(request.scope, 'control');
      const action = request.op.slice('control-settings-'.length);
      assert.ok(request.op.startsWith('control-settings-'));
      pipe.beforeRequest?.(request);
      const value = fixture.handle(action, request.args, () => fixture.quitting);
      const reply = pipe.reply(value, request);
      if (reply) input.write(JSON.stringify({ type: 'browser-result', id: request.id, ...reply }) + '\n');
      return value;
    },
    close() { bridge.close(); input.destroy(); },
  });
}
