// Registry-facing schemas for the first group of Firefox profile settings.
// The Firefox parent owns the live values and descriptions. The wire allowlist
// is checked against that module in control-settings.test.mjs.
export const SETTING_KEYS = Object.freeze([
  'general.smoothScroll',
  'general.autoScroll',
  'browser.tabs.warnOnClose',
  'browser.tabs.loadInBackground',
  'browser.download.useDownloadDir',
]);
export const SETTINGS_TIMEOUT = 5000;
export const SETTINGS_PROTOCOL_ERRORS = Object.freeze({
  setting_locked: Object.freeze({ exit: 6, retryable: false, message: 'Firefox 정책이 이 설정을 잠갔어요.' }),
});

const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const boolean = { type: 'boolean' };
const key = { type: 'string', enum: SETTING_KEYS };
const revision = { type: 'string', pattern: `^(?:${SETTING_KEYS.map(key => key.replaceAll('.', '\\.')).join('|')}):[01]{4}(?![\\s\\S])`, maxLength: 64 };
const state = object({
  key, type: { const: 'boolean' }, defaultValue: boolean, userValue: { type: ['boolean', 'null'] }, effectiveValue: boolean,
  hasUserValue: boolean, locked: boolean, source: { type: 'string', enum: ['default', 'user', 'policy'] }, revision,
});
const description = object({
  ...state.properties, description: { type: 'string', pattern: '\\S', maxLength: 180 }, uiInverted: boolean,
  platforms: { type: 'array', items: { type: 'string', enum: ['darwin', 'linux', 'win32'] }, maxItems: 3 },
  scope: { const: 'profile' }, restartRequired: { const: false },
});
const mutation = object({ before: state, after: state, changed: boolean });

export const SETTINGS_COMMANDS = Object.freeze({
  list: { effect: 'none', args: [], params: object({}), result: object({ settings: { type: 'array', items: description, maxItems: SETTING_KEYS.length } }) },
  describe: { effect: 'none', args: ['key'], params: object({ key }), result: object({ setting: description }) },
  get: { effect: 'none', args: ['key'], params: object({ key }), result: object({ setting: state }) },
  set: { effect: 'browser', args: ['key', 'value'], params: object({ key, value: boolean, ifRevision: revision }, ['key', 'value']), result: mutation },
  reset: { effect: 'browser', args: ['key'], params: object({ key, ifRevision: revision }, ['key']), result: mutation },
});

export const SETTINGS_REFUSALS = Object.freeze([
  'invalid_params', 'unsupported', 'setting_type', 'setting_read', 'stopping', 'deadline', 'setting_locked', 'setting_changed', 'busy',
]);
export const SETTINGS_UNKNOWN_REASONS = Object.freeze([
  'write_failed', 'readback_failed', 'save_failed', 'setting_changed', 'setting_locked', 'deadline', 'stopping',
]);

function stateMatches(row, key) {
  const { defaultValue, effectiveValue, hasUserValue, locked, userValue, source, revision } = row;
  return row.key === key && revision === `${key}:${+defaultValue}${+effectiveValue}${+hasUserValue}${+locked}` &&
    source === (locked ? 'policy' : hasUserValue ? 'user' : 'default') &&
    userValue === (hasUserValue && !locked ? effectiveValue : null) &&
    (!(locked || !hasUserValue) || effectiveValue === defaultValue);
}

function descriptionMatches(row, key) {
  return stateMatches(row, key) && row.platforms.length === 3 && new Set(row.platforms).size === 3 &&
    row.uiInverted === (key === 'browser.tabs.loadInBackground' || key === 'browser.download.useDownloadDir');
}

// Structural validation in the registry is shared. These checks tie the
// returned key and pre/post observations to the actual request.
export function settingsResultMatches(action, result, params) {
  if (action === 'list') return result.settings.length === SETTING_KEYS.length &&
    SETTING_KEYS.every((key, index) => descriptionMatches(result.settings[index], key));
  if (action === 'describe') return descriptionMatches(result.setting, params.key);
  if (action === 'get') return stateMatches(result.setting, params.key);
  const { before, after, changed } = result;
  if (!stateMatches(before, params.key) || !stateMatches(after, params.key) || before.locked || after.locked ||
      before.defaultValue !== after.defaultValue || (params.ifRevision !== undefined && before.revision !== params.ifRevision)) return false;
  if (action === 'set') {
    return after.effectiveValue === params.value && changed === (before.effectiveValue !== params.value) &&
      (changed || after.revision === before.revision);
  }
  return !after.hasUserValue && changed === before.hasUserValue;
}
