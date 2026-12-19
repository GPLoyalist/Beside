// Samples for the registry-wide socket and CLI tests. These adapters only
// describe successful wire replies. No file, browser, key or model is opened.
const tab = 't' + '0'.repeat(16), window = 'w' + 'b'.repeat(16);
const id = '00000001-1111-4111-8111-111111111111', runId = '00000002-1111-4111-8111-111111111111';
const origin = 'https://example.invalid', guid = 'abcdefgh1234', parentGuid = 'toolbar_____';
const output = '/tmp/fixture', extension = 'test@example.invalid';
const download = { id: id + ':1', private: false, state: 'succeeded', name: 'fixture', path: output,
  sourceURL: origin, currentBytes: 32, totalBytes: 32, progress: 100, succeeded: true, canceled: false, error: false,
  blocked: false, stopped: true, hasPartialData: false, target: { observation: 'cached', exists: true, size: 32 } };
const date = '2026-01-01T00:00:00.000Z';
const bookmark = { guid, parentGuid, title: 'Example', url: origin, dateAdded: date, lastModified: date };
const page = { tab, window, document: 'd2', private: false };
const model = { provider: 'openai', id: 'synthetic' };
const text = 'example';

export const additionalParams = {
  'page.dialog': { tab }, 'page.translate': { tab, action: 'status' }, 'page.reader': { tab },
  'ui.panel': { window }, 'ui.conversation': { window, view: 'history' },
  'site-data.clear': { site: 'example.invalid' }, 'network.set': { mode: 'direct' },
  'search-engines.add': { name: 'example', template: origin + '/?q={searchTerms}' },
  'search-engines.remove': { id: 'example' }, 'search-engines.default': { id: 'example' },
  'accounts.select': { profileId: id }, 'accounts.logout': { profileId: id },
  'keys.set': { provider: model.provider, key: 'synthetic' }, 'keys.remove': { provider: model.provider },
  'connections.add': { baseUrl: origin + '/v1', modelId: model.id }, 'connections.remove': { id },
  'models.defaults.set': { key: 'follow-up', value: 'queue' },
  'session.model': { id, provider: model.provider, model: model.id }, 'session.reasoning': { id, level: 'off' },
  'session.compact': { id }, 'session.branch': { id, revision: 1, index: 0 },
  'session.edit': { id, revision: 1, index: 0, text }, 'session.queue': { id, text }, 'session.steer': { id, text },
  'session.pending': { id, action: 'list' }, exec: { provider: model.provider, model: model.id, text, window },
  'session.resume': { id, text }, 'session.result': { id, runId },
  'page.print': { tab }, 'page.screenshot': { tab, output }, 'page.pdf': { tab, output }, 'page.save': { tab, output },
  'passwords.exclude': { host: 'example.invalid' }, 'passwords.include': { origin },
  'permissions.list': { tab }, 'permissions.set': { tab, permission: 'geo', state: 'block' },
  'permissions.reset': { tab, permission: 'geo' }, 'extensions.options': { id: extension, window },
  'containers.create': { name: text }, 'containers.update': { id: 1, name: text }, 'containers.remove': { id: 1 },
  'history.search': { text }, 'history.remove': { guid }, 'bookmarks.move': { guid, parentGuid, index: 1 },
  'bookmarks.import': { path: output }, 'bookmarks.export': { path: output },
  'bookmarks.add': { url: origin }, 'bookmarks.update': { guid, title: text }, 'bookmarks.remove': { guid },
};
for (const action of ['import', 'export', 'clear', 'unlock', 'settings']) additionalParams['passwords.' + action] = { window };
for (const action of ['enable', 'disable', 'remove']) additionalParams['extensions.' + action] = { id: extension };
for (const action of ['install', 'update']) additionalParams['extensions.' + action] = { id: extension, path: output, window };
for (const action of ['pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove', 'show', 'wait']) {
  additionalParams['downloads.' + action] = { id: download.id };
}

export const additionalBrowser = {
  pageDialog: () => ({ tab, dialog: null, type: null, status: 'none', accepted: null }),
  batchControl(name) {
    const scope = 'base-domain-all-containers';
    if (name === 'site-data.list') return { scope, sites: [] };
    if (name === 'site-data.clear') return { scope, site: 'example.invalid', cleared: true };
    if (name === 'page.reader') return { tab, supported: false, active: false, delivery: 'observed' };
    if (name === 'page.translate') return { tab, state: 'original', from: null, to: null, engineReady: false,
      visibleChange: false, delivery: 'observed', completed: false };
    return { window, open: true, mode: 'side', width: 360, delivery: 'observed' };
  },
  network: () => ({ values: { mode: 'direct', http: '', httpPort: 0, ssl: '', sslPort: 0, socks: '', socksPort: 0,
    socksVersion: 5, bypass: '', pac: '' }, locked: [], shared: false, changed: [] }),
  searchEngines: () => ({ engines: [], defaultId: null, changed: false }),
  defaultBrowser: () => ({ requested: false, isDefault: false }),
  screenshotPage: () => ({ ...page, output, bytes: 128, width: 1, height: 1, format: 'png' }),
  pageFile: (_, action) => action === 'print' ? { ...page, status: 'requested', completed: false } :
    { ...page, output, bytes: 32, format: 'text', completed: true },
  pdfPage: () => ({ ...page, output, bytes: 512, format: 'pdf' }),
  passwords(action) {
    if (action === 'settings') return { window, settings: { enabled: false, autofill: false, autoSubmit: false,
      disableInPrivate: true, insecure: false, autoLock: 60, verifyDays: 14, agentAccess: 'never', match: 'host' } };
    if (action === 'unlock') return { window, unlocked: true };
    if (['import', 'export', 'clear'].includes(action)) return { window, status: action === 'import' ? 'requested' : 'completed' };
    return { count: 0, primaryPassword: false, locked: true, excluded: [] };
  },
  permissions: () => ({ tab, origin, private: false, items: [] }),
  management(domain, action, params) {
    if (action === 'list') return { items: [] };
    if (action === 'remove') return { id: params.id, status: 'removed' };
    if (domain === 'extensions') return { id: params.id, status: action === 'install' ? 'installed' : action + 'd' };
    return { item: { id: 1, name: text, icon: 'fingerprint', color: 'blue' }, status: action + 'd' };
  },
  extensionOptions: () => ({ id: extension, window, status: 'requested' }),
  history: action => action === 'search' ? { items: [], truncated: false } : { guid, removed: true },
  bookmarks(action) {
    if (action === 'list') return { items: [], truncated: false };
    if (action === 'move') return { guid, parentGuid, index: 1, moved: true };
    if (['import', 'export'].includes(action)) return { path: output, count: 0, completed: true };
    return { item: bookmark, ...(action === 'remove' ? { removed: true } : {}) };
  },
  downloads(action) {
    if (action === 'list') return { items: [download], total: 1, truncated: false };
    if (['show', 'wait'].includes(action)) return { item: download };
    return { id: download.id, action, status: ['pause', 'cancel', 'remove'].includes(action) ? 'completed' : 'accepted',
      ...(action === 'remove' ? { scope: 'session' } : {}) };
  },
};

// Keep the integrated read/store and new/prompt/stop fixtures on their original paths.
export const aiSamples = {
  'accounts.login': { status: 'started' }, 'accounts.cancel': { status: 'cancelled' },
  'accounts.select': { profileId: id, status: 'selected' },
  'accounts.logout': { profileId: id, status: 'signed_out', remoteRevocation: 'not_attempted' },
  'keys.set': { provider: model.provider, status: 'stored' }, 'keys.remove': { provider: model.provider, status: 'absent' },
  'connections.add': { id, status: 'added' }, 'connections.remove': { id, status: 'absent' },
  'models.defaults.set': { thinkingLevel: null, followUp: 'queue' },
  'session.model': { id, model, reasoning: 'off', omitted: {} },
  'session.reasoning': { id, model, reasoning: 'off', omitted: {} },
  'session.compact': { id, requestId: 'test-compact', outcome: 'completed' },
  'session.branch': { id: runId, parent: { id, index: 0, revision: 1 }, window: null },
  'session.edit': { id, runId, window, status: 'accepted' }, 'session.queue': { id, pendingId: 'test-queue', status: 'queue' },
  'session.steer': { id, pendingId: 'test-steer', status: 'steer' }, 'session.pending': { id, pending: [], held: null },
  exec: { id, runId, window, status: 'accepted' }, 'session.resume': { id, runId, window, status: 'accepted' },
  'session.result': { id, runId, outcome: 'completed', answer: text, truncated: false },
};
