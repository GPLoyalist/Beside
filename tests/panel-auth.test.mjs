import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { appendMessageText, appendMentionText, createEnterGuard, messageKey, shownText, shownMatches } from '../src/panel/message-format.mjs';
import { FILE_LIMITS, FILE_ACCEPT, FILE_ERRORS, checkFile } from '../src/panel/file-types.mjs';
import { LEVEL_LABELS, DEFAULT_LEVEL, isLevel, normalizeLevel, defaultLevel, menuLevels } from '../src/panel/thinking-levels.mjs';

const source = await readFile(new URL('../src/panel/panel.mjs', import.meta.url), 'utf8');
const html = await readFile(new URL('../src/panel/index.html', import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const profile = (id = 'synthetic-profile', epoch = 1) => ({ id, epoch, state: 'connected', displayName: 'Test account' });
const auth = (profiles = [], activeProfileId = profiles[0]?.id || null) => ({ profiles, activeProfileId, state: profiles.length ? 'connected' : 'disconnected' });
const catalog = [
  { provider: 'openai', id: 'api-one', name: 'API One' },
  { provider: 'openai', id: 'api-two', name: 'API Two' },
  { provider: 'anthropic', id: 'api-anthropic', name: 'API Anthropic' },
  ...Array.from({ length: 8 }, (_, i) => ({ provider: 'beside-chatgpt', id: 'sub-' + i, name: 'Subscription ' + i })),
];
const options = f => f.node('model-list').children.flatMap(group => group.children || []).filter(node => node.getAttribute?.('role') === 'menuitemradio');
const option = (f, provider, id) => options(f).find(node => node.dataset.provider === provider && node.dataset.id === id);
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

// `defaults` stands in for the service's stored default level; panels that
// share one are windows of the same app, or the same app after a restart.
function fixture({ initialAuth = auth([profile()]), initialModels = catalog, defaults = { value: null }, sessions = [{ id: 'old-session', title: 'Synthetic history' }] } = {}) {
  const nodes = new Map(), requests = [], sockets = [], shell = [];
  let authValue = initialAuth, modelsValue = initialModels, sessionGate = null, modelFailure = false, uploadHandler = null, defaultsHandler = null, searchHandler = null;
  // Timers wait until a test runs them.
  const timers = new Map(); let timerId = 0;
  class Node {
    constructor(tag = 'div') {
      this.tagName = tag; this.localName = tag; this._text = '';  this.children = []; this.listeners = {}; this.attributes = {}; this.dataset = {};
      this.hidden = false; this.disabled = false; this.open = false; this._value = ''; this.textContent = '';
      this.scrollHeight = 36; this.scrollTop = 0; this.clientHeight = 480;
      this.style = { setProperty(key, value) { this[key] = value; } };
    }
    get childNodes() { return this.children; }
    get lastChild() { return this.children.at(-1); }
    insertBefore(node, before) {
      if (node.parentNode) node.remove();
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, node); node.parentNode = this;
    }
    remove() { if (this.parentNode) { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } }
    scrollTo({ top }) { this.scrollTop = top; }
    get ownerDocument() { return document; }
    get textContent() { return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    set textContent(value) { this._text = value; this.children = []; }
    get options() { return this.children; }
    set value(v) { this._value = v; }
    get value() { return this.tagName === 'select' && !this.children.some(c => c.value === this._value) ? this.children[0]?.value || '' : this._value; }
    append(...children) { for (const c of children) { this.children.push(c); if (c.id) nodes.set(c.id, c); } }
    replaceChildren(...children) { this.children = []; this._value = ''; this.append(...children); }
    add(option) { this.append(option); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); }
    showModal() { this.open = true; }
    hidePopover() { this.popoverOpen = false; }
    close() { this.open = false; this.emit('close'); }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return { left: 12, right: 400, top: 620, bottom: 730 }; }
    requestSubmit() { this.submissions = (this.submissions || 0) + 1; }
    scrollIntoView(options) { this.scrolledInto = options; }
  }
  for (const match of html.matchAll(/<([a-z]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const node = new Node(match[1]); node.id = match[3]; node.hidden = /\bhidden\b/.test(match[2]); node.disabled = /\bdisabled\b/.test(match[2]); nodes.set(node.id, node);
  }
  const closes = [...html.matchAll(/data-close="([^"]+)"/g)].map(m => { const n = new Node('button'); n.dataset.close = m[1]; return n; });
  const document = { getElementById: id => { assert.ok(nodes.has(id), 'DOM ID exists: ' + id); return nodes.get(id); },
    createElement: tag => new Node(tag), querySelectorAll: selector => selector === '[data-close]' ? closes : [], activeElement: null,
    documentElement: new Node('html') };
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(wire) { this.sent.push(JSON.parse(wire)); }
    close() { this.closed = true; }
  }
  const context = {
    appendMessageText, appendMentionText, createEnterGuard, messageKey, shownText, shownMatches, FILE_LIMITS, FILE_ACCEPT, FILE_ERRORS, checkFile, document,
    LEVEL_LABELS, DEFAULT_LEVEL, isLevel, normalizeLevel, defaultLevel, menuLevels, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } }, Option: class { constructor(label, value) { this.textContent = label; this.value = value; this.disabled = false; } },
    WebSocket: Socket, URLSearchParams, AbortController, location: { hash: '#token=synthetic-session-token', pathname: '/', origin: 'http://127.0.0.1:9999' },
    createImageBitmap: async () => ({ close() {} }),
    history: { replaceState(...args) { context.removedHash = args[2]; } },
    window: { innerHeight: 760, addEventListener() {}, dispatchEvent: event => shell.push(JSON.parse(event.detail)), matchMedia: () => ({ matches: false }) }, setInterval() {},
    setTimeout(fn, delay = 0) { timers.set(++timerId, { fn, delay }); return timerId; }, clearTimeout(id) { timers.delete(id); },
    fetch: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer synthetic-session-token');
      const path = url.slice('/api/'.length);
      if (path.startsWith('files?')) { requests.push({ path: 'files', query: Object.fromEntries(new URLSearchParams(path.slice(6))), body: options.body }); return uploadHandler(options); }
      if (path.startsWith('search?')) {
        const query = Object.fromEntries(new URLSearchParams(path.slice(7)));
        requests.push({ path: 'search', method: options.method, query, signal: options.signal });
        const answer = await searchHandler(query);
        return answer?.fail ? { ok: false, json: async () => ({ error: 'synthetic search failure', code: answer.fail }) } : { ok: true, json: async () => plain(answer) };
      }
      const data = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ path, method: options.method, data });
      let result;
      if (path === 'auth') result = authValue;
      else if (path === 'connections') result = { available: true, persistent: false, local: [] };
      else if (path === 'models') result = modelsValue;
      else if (path === 'auth/models') {
        if (modelFailure) return { ok: false, json: async () => ({ error: 'synthetic catalog unavailable' }) };
        result = {};
      } else if (path === 'sessions' && data) result = sessionGate ? await sessionGate.promise : { id: 'new-session' };
      else if (path === 'sessions') result = sessions;
      else if (path === 'defaults') {
        // A handler can hold an answer back, or fail it.
        const answer = defaultsHandler ? await defaultsHandler(data) : undefined;
        if (answer === 'fail') return { ok: false, json: async () => ({ error: 'synthetic defaults unavailable', code: 'request_failed' }) };
        if (data?.followUp) defaults.followUp = data.followUp;
        else if (data) defaults.value = data.thinkingLevel;
        result = answer || (data?.followUp ? { followUp: data.followUp } : { thinkingLevel: defaults.value, ...(defaults.followUp ? { followUp: defaults.followUp } : {}) });
      }
      else if (['auth/logout', 'auth/select', 'auth/acknowledge', 'auth/login', 'auth/cancel', 'keys', 'files/release'].includes(path)) result = {};
      else assert.fail('unexpected endpoint: ' + path);
      return { ok: true, json: async () => plain(result) };
    },
  };
  const hooks = runInNewContext(source.replace(/^import .*;\n/gm, '').replace(/\nstart\(\);\s*$/, '') + '\n' +
    '({ start, handleShellCommand, refreshAuth, reloadModels, editLocal, authAction, selected, pickModel, startNewChat, openSession, packet, openLayer, closeLayer, growPrompt, render, appendMessageText, humanError,' +
    'state: () => ({ sessionId, sessionModel, draftModel, manualSelection, opening, connected }), ' +
    'set: value => { if ("sessionId" in value) sessionId=value.sessionId; if ("sessionModel" in value) sessionModel=value.sessionModel; if ("connected" in value) connected=value.connected; if ("messages" in value) messages=value.messages; if ("partial" in value) partial=value.partial; } })', context);
  return { hooks, nodes, requests, sockets, shell, Node, context, setAuth: v => { authValue = v; }, setModels: v => { modelsValue = v; },
    gateSession: d => { sessionGate = d; }, setUpload: fn => { uploadHandler = fn; }, failCatalog: v => { modelFailure = v; }, setDefaults: fn => { defaultsHandler = fn; },
    setSearch: fn => { searchHandler = fn; }, flushTimers() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } }, delays: () => [...timers.values()].map(timer => timer.delay),
    async boot() { await hooks.start(); hooks.packet({ op: 'ready' }); }, node: id => nodes.get(id) };
}

test('boot resolves connected subscription and eight models before enabling a fresh conversation', async () => {
  const f = fixture(); await f.boot();
  assert.deepEqual(plain(f.hooks.selected()), { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' });
  assert.equal(options(f).filter(o => o.dataset.provider === 'beside-chatgpt').length, 8); assert.equal(f.node('send').disabled, false);
  assert.equal(f.requests[0].path, 'auth'); assert.equal(f.context.removedHash, '/');
  assert.equal(f.context.document.documentElement.dataset.connectionState, 'ready');
  assert.match(f.node('model-origin').textContent, /ChatGPT 구독/);
  assert.ok(!f.requests.some(r => r.path === 'sessions' && r.data));
});
test('draft text follows its conversation instead of leaking into the next selected chat', async () => {
  const f = fixture(); await f.boot();
  f.node('prompt').value = '새 대화 초안';
  f.hooks.openSession('old-session');
  assert.equal(f.node('prompt').value, '');
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '첫 대화', model: { provider: 'openai', id: 'api-two' }, status: 'idle' }, messages: [], partial: null, runId: null, seq: 0 });
  f.node('prompt').value = '기존 대화 초안';
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.equal(f.node('prompt').value, '새 대화 초안');
  f.hooks.openSession('old-session');
  assert.equal(f.node('prompt').value, '기존 대화 초안');
});
test('a new ChatGPT connection fills an unconfigured draft without assuming an API provider', async () => {
  const f = fixture({ initialAuth: auth(), initialModels: catalog.filter(m => m.provider !== 'beside-chatgpt') }); await f.boot();
  assert.equal(f.hooks.selected().provider, '');
  assert.equal(f.node('send').disabled, true);
  f.setAuth(auth([profile()])); f.setModels(catalog); await f.hooks.refreshAuth();
  assert.equal(f.hooks.selected().provider, 'beside-chatgpt'); assert.match(f.node('model-origin').textContent, /ChatGPT 구독/);
});
test('manual provider and model choices survive same-account catalog and epoch refresh', async () => {
  const f = fixture(); await f.boot();
  option(f, 'openai', 'api-two').onclick();
  await f.hooks.refreshAuth(); f.setAuth(auth([profile('synthetic-profile', 2)])); await f.hooks.refreshAuth();
  assert.deepEqual(plain(f.hooks.selected()), { provider: 'openai', id: 'api-two' });
  assert.equal(f.hooks.state().manualSelection, true); assert.equal(f.node('key-provider').value, 'openai');
  assert.match(f.node('model-list').children.find(g => g.children.some(n => n.dataset?.provider === 'openai')).children[0].textContent, /API 키/);
  assert.equal(f.requests.filter(r => r.path === 'auth/models').length, 2);
});
test('manual subscription model survives reload without resetting to the first model', async () => {
  const f = fixture(); await f.boot(); option(f, 'beside-chatgpt', 'sub-7').onclick();
  await f.hooks.reloadModels(); assert.equal(f.hooks.selected().id, 'sub-7');
});
test('connecting ChatGPT keeps an existing API conversation on its model; the menu offers a change and the notice a subscription new chat', async () => {
  const f = fixture({ initialAuth: auth(), initialModels: catalog.filter(m => m.provider !== 'beside-chatgpt') }); await f.boot();
  f.hooks.set({ sessionId: 'old-session', sessionModel: { provider: 'openai', id: 'api-two' } });
  f.setAuth(auth([profile()])); f.setModels(catalog); await f.hooks.refreshAuth();
  assert.deepEqual(plain(f.hooks.selected()), { provider: 'openai', id: 'api-two' });
  assert.equal(f.node('connection-notice').hidden, false); assert.match(f.node('connection-notice-text').textContent, /모델 메뉴에서 바꿀 수 있어요/);
  assert.deepEqual(options(f).filter(o => o.getAttribute('aria-checked') === 'true').map(o => o.dataset.id), ['api-two']);
  assert.equal(options(f).length, catalog.length); assert.ok(options(f).every(o => !o.disabled));
  f.node('subscription-new').onclick(); f.hooks.packet({ op: 'ready' });
  assert.equal(f.hooks.state().sessionId, null); assert.equal(f.hooks.selected().provider, 'beside-chatgpt');
});
test('account switch cannot mutate the pinned profile; the new-chat action uses the new active account', async () => {
  const f = fixture(); await f.boot();
  f.hooks.set({ sessionId: 'old-session', sessionModel: { provider: 'beside-chatgpt', id: 'sub-2', profileId: 'synthetic-profile' } });
  f.setAuth(auth([profile(), profile('other-profile')], 'other-profile')); await f.hooks.refreshAuth();
  assert.equal(f.hooks.selected().profileId, 'synthetic-profile'); assert.equal(f.node('connection-notice').hidden, false);
  f.hooks.startNewChat(true); assert.equal(f.hooks.selected().profileId, 'other-profile');
});
test('ordinary new chat preserves an explicit manual API choice', async () => {
  const f = fixture(); await f.boot(); option(f, 'anthropic', 'api-anthropic').onclick();
  f.hooks.set({ sessionId: 'old-session', sessionModel: { provider: 'openai', id: 'api-one' } });
  f.node('new').onclick(); assert.deepEqual(plain(f.hooks.selected()), { provider: 'anthropic', id: 'api-anthropic' });
});
test('missing subscription catalog or logout never silently falls back to an API provider', async () => {
  const f = fixture({ initialModels: catalog.filter(m => m.provider !== 'beside-chatgpt') }); await f.boot();
  assert.equal(f.hooks.selected().provider, 'beside-chatgpt'); assert.equal(f.hooks.selected().id, ''); assert.equal(f.node('send').disabled, true);
  f.setModels(catalog); await f.hooks.reloadModels(); assert.equal(f.node('send').disabled, false);
  f.setAuth(auth()); f.setModels(catalog.filter(m => m.provider !== 'beside-chatgpt')); await f.hooks.refreshAuth();
  assert.equal(f.hooks.selected().provider, 'beside-chatgpt'); assert.equal(f.node('send').disabled, true);
});
test('catalog failure can be explicitly retried and does not consume a default API selection', async () => {
  const f = fixture(); f.failCatalog(true); await f.hooks.start();
  assert.equal(f.node('send').disabled, true);
  f.failCatalog(false); await f.hooks.authAction('models'); f.hooks.packet({ op: 'ready' });
  assert.equal(f.hooks.selected().provider, 'beside-chatgpt');
  assert.equal(f.requests.filter(r => r.path === 'auth/models').length, 2);
});
test('model menu picks and closes; history/settings are exclusive dialogs with retained IDs', async () => {
  const f = fixture(); await f.boot();
  f.node('settings-toggle').onclick(); assert.equal(f.node('settings-dialog').open, true); assert.equal(f.node('settings').hidden, false);
  await tick(); f.node('model-toggle').onclick();
  assert.equal(f.node('settings-dialog').open, false); assert.equal(f.node('settings').hidden, true); assert.equal(f.node('model-picker').open, true);
  option(f, 'openai', 'api-one').onclick(); assert.equal(f.hooks.selected().provider, 'openai'); assert.equal(f.node('model-picker').open, false);
  f.node('history-toggle').onclick(); await tick(); assert.equal(f.node('history-dialog').open, true);
  assert.equal(f.node('history').children.find(n => n.tagName === 'button').textContent, 'Synthetic history');
  f.node('history-dialog').emit('cancel', { preventDefault() {} }); assert.equal(f.node('history').hidden, true);
  assert.equal(f.node('history-toggle').getAttribute('aria-expanded'), 'false');
});
test('created session pins the captured model even if a new connection arrives during the create request', async () => {
  const f = fixture({ initialAuth: auth(), initialModels: catalog.filter(m => m.provider !== 'beside-chatgpt') }); await f.boot();
  option(f, 'openai', 'api-two').onclick(); f.node('prompt').value = 'synthetic test text';
  const gate = deferred(); f.gateSession(gate); const submitted = f.node('composer').onsubmit({ preventDefault() {} });
  await tick(); f.setAuth(auth([profile()])); f.setModels(catalog); await f.hooks.refreshAuth();
  gate.resolve({ id: 'created-session' }); await submitted;
  assert.deepEqual(plain(f.hooks.selected()), { provider: 'openai', id: 'api-two' });
  assert.deepEqual(f.requests.find(r => r.path === 'sessions' && r.data).data.model, { provider: 'openai', id: 'api-two' });
  assert.deepEqual(f.sockets[0].sent.slice(-2), [{ type: 'subscribe', sessionId: 'created-session' }, { type: 'prompt', text: 'synthetic test text' }]);
});
test('snapshot preserves old model identity even when it is no longer in the catalog', async () => {
  const f = fixture(); await f.boot(); f.hooks.set({ sessionId: 'old-session' });
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', model: { provider: 'openai', id: 'retired-model' }, status: 'idle' }, messages: [], partial: null, seq: 0 });
  assert.equal(f.hooks.selected().id, 'retired-model');
  const pinned = option(f, 'openai', 'retired-model'); assert.equal(pinned.disabled, true); assert.equal(pinned.getAttribute('aria-checked'), 'true');
});
test('auto-growing input caps height, resets after submit, and preserves IME/Shift+Enter', async () => {
  const f = fixture(); await f.boot(); const prompt = f.node('prompt');
  prompt.scrollHeight = 450; prompt.oninput(); assert.equal(prompt.style.height, '180px'); assert.equal(prompt.style.overflowY, 'auto');
  const event = options => ({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() {}, ...options });
  prompt.onkeydown(event({ isComposing: true })); prompt.onkeydown(event({ shiftKey: true })); assert.equal(f.node('composer').submissions, undefined);
  prompt.onkeydown(event()); assert.equal(f.node('composer').submissions, 1);
  prompt.value = 'synthetic text'; prompt.scrollHeight = 36; await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(prompt.value, ''); assert.equal(prompt.style.height, '36px');
});
test('message text/code are inert nodes, and raw provider diagnostics never appear in human error text', async () => {
  const f = fixture(); await f.boot(); const row = new f.Node('article');
  const fence = String.fromCharCode(96).repeat(3), payload = '<img src=x onerror=synthetic>';
  f.hooks.appendMessageText(row, payload + '\n' + fence + 'js\n' + payload + '\n' + fence);
  assert.equal(row.children[0].textContent.includes(payload), true); assert.equal(row.children[0].children[1].tagName, 'div');
  assert.equal(row.children[0].children[1].children[1].children[0].textContent.includes(payload), true); assert.equal(row.children.some(n => n.tagName === 'img'), false);
  assert.ok(!f.hooks.humanError({ message: 'SYNTHETIC_PROVIDER_SECRET' }).includes('SYNTHETIC_PROVIDER_SECRET'));
  assert.match(f.hooks.humanError({ message: 'explicit API key required' }), /API 키.*ChatGPT 구독/);
});
test('an API model without an entered key asks for the key instead of sending', async () => {
  const f = fixture({ initialModels: catalog.map(m => m.provider === 'beside-chatgpt' ? m : { ...m, keyEntered: false }) }); await f.boot();
  option(f, 'openai', 'api-one').onclick();
  assert.equal(f.node('send').disabled, true); assert.equal(f.node('connection-notice').hidden, false);
  assert.equal(f.context.document.documentElement.dataset.connectionState, 'ready');
  assert.equal(f.node('notice-action').textContent, '키 입력'); assert.equal(f.node('key-provider').value, 'openai');
});
test('model search narrows the menu without changing the selection', async () => {
  const f = fixture(); await f.boot(); f.node('model-toggle').onclick();
  f.node('model-search').value = 'two'; f.node('model-search').oninput();
  assert.deepEqual(options(f).map(o => o.dataset.id), ['api-two']); assert.equal(f.hooks.selected().id, 'sub-0');
});

test('stream rendering preserves settled nodes and reading position; return button follows the bottom', async () => {
  const f = fixture(); await f.boot();
  const message = { role: 'assistant', content: [{ type: 'text', text: 'Saved answer' }], stopReason: 'stop' };
  f.hooks.set({ messages: [message] }); f.hooks.render();
  const list = f.node('messages'), first = list.children[0];
  list.scrollHeight = 2000; list.clientHeight = 500; list.scrollTop = 350;
  f.hooks.set({ messages: [message, { role: 'assistant', content: [{ type: 'text', text: 'More text' }] }] }); f.hooks.render();
  assert.equal(list.children[0], first); assert.equal(list.scrollTop, 350);
  assert.equal(f.node('jump-latest').hidden, false);
  f.node('jump-latest').onclick(); assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(f.node('jump-latest').hidden, true);
});

test('expanded streaming thoughts survive a text update and the final message', async () => {
  const f = fixture(); await f.boot();
  const partial = { role: 'assistant', content: [{ type: 'thinking', thinking: 'Inspecting' }] };
  f.hooks.set({ partial }); f.hooks.render();
  const thought = f.node('messages').children[0].children[0];
  assert.equal(thought.tagName, 'details'); thought.open = true; thought.ontoggle();
  partial.content.push({ type: 'text', text: 'Answer' }); f.hooks.render();
  assert.equal(f.node('messages').children[0].children[0].open, true);
  f.hooks.set({ partial: null, messages: [{ ...partial, stopReason: 'stop' }] }); f.hooks.render();
  assert.equal(f.node('messages').children[0].children[0].open, true);
});

test('native history composer starts a fresh chat while preserving the previous draft', async () => {
  const f = fixture(); await f.boot();
  f.hooks.set({sessionId:'old-session',sessionModel:{provider:'openai',id:'api-two'}});
  f.node('prompt').value = '이전 대화의 초안';
  f.hooks.handleShellCommand({type:'history'}); await tick();
  assert.equal(f.context.document.documentElement.dataset.view, 'hub');
  assert.equal(f.hooks.state().sessionId, null);
  assert.equal(f.node('prompt').value, '');
  f.hooks.packet({op:'ready'}); f.hooks.openSession('old-session');
  assert.equal(f.node('prompt').value, '이전 대화의 초안');
});

test('new-tab Ask waits for the fresh connection and dispatches one composer action', async () => {
  const f = fixture(); await f.boot();
  f.hooks.handleShellCommand({type:'ask',text:'새 탭의 명시적 질문'});
  assert.equal(f.node('composer').submissions, undefined);
  f.hooks.packet({op:'ready'});
  assert.equal(f.node('prompt').value, '새 탭의 명시적 질문');
  assert.equal(f.node('composer').submissions, 1);
  f.hooks.packet({op:'ready'});
  assert.equal(f.node('composer').submissions, 1);
});

test('@ chooser attaches the picked tab, keeps it with its own draft, and sends only fresh references', async () => {
  const f = fixture(); await f.boot(); f.hooks.handleShellCommand({ type: 'init', mode: 'side' });
  const prompt = f.node('prompt'), menu = f.node('tab-menu'), chips = f.node('composer-attachments');
  const tabsOf = action => f.shell.filter(request => request.type === 'tabs' && request.action === action);
  const reply = (request, value) => f.hooks.handleShellCommand({ type: 'tabs', reply: request.nonce, ...value });
  const key = (name, extra = {}) => ({ key: name, shiftKey: false, isComposing: false, preventDefault() { this.prevented = true; }, ...extra });
  const names = () => menu.children.filter(node => node.className === 'tab-option').map(node => node.children[0].textContent);
  const prompts = () => f.sockets.at(-1).sent.filter(message => message.type === 'prompt');
  const listing = [
    { ref: 'r-active', name: 'Active news', host: 'news.example', url: 'https://news.example/', active: true },
    { ref: 'r-example', name: 'Example Domain', host: 'example.com', url: 'https://example.com/', active: false }];
  const listed = async () => { reply(tabsOf('list').at(-1), { tabs: listing }); await tick(); };
  assert.match(prompt.placeholder, /@로 탭 첨부/);
  prompt.value = '메일 user@example.com'; prompt.oninput();
  assert.equal(tabsOf('list').length, 0); assert.equal(menu.hidden, true);
  prompt.value = '비교 @ex'; prompt.oninput();
  assert.equal(menu.hidden, false); assert.equal(prompt.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.children[1].textContent, '탭을 불러오는 중');
  await listed();
  assert.deepEqual(names(), ['Example Domain', 'Active news']);
  // The Enter that commits Korean IME text neither picks a tab nor sends.
  prompt.onkeydown(key('Enter', { isComposing: true })); prompt.onkeydown(key('Enter', { keyCode: 229 }));
  assert.equal(tabsOf('attach').length, 0); assert.equal(f.node('composer').submissions, undefined);
  prompt.onkeydown(key('ArrowDown')); assert.deepEqual(menu.children.filter(n => n.className === 'tab-option').map(n => n.getAttribute('aria-selected')), ['false', 'true']);
  prompt.onkeydown(key('ArrowUp')); prompt.onkeydown(key('Enter'));
  const attach = tabsOf('attach')[0];
  assert.deepEqual([attach.ref, attach.owner], ['r-example', 'new']);
  assert.equal(menu.hidden, true);
  reply(attach, { tab: { id: 'm-1', name: 'Example Domain', host: 'example.com' } }); await tick();
  assert.equal(prompt.value, '비교 @Example Domain ');
  assert.equal(chips.hidden, false); assert.equal(chips.children[0].children[0].children[1].textContent, 'example.com');
  prompt.onkeydown(key('Enter')); assert.equal(f.node('composer').submissions, undefined); // Enter that picked does not also send.
  // Escape closes the menu and it stays closed for that @ token.
  // A newly opened menu asks for the tabs again instead of showing an old title.
  prompt.value += '@'; prompt.oninput(); assert.equal(menu.hidden, false); assert.equal(tabsOf('list').length, 2);
  assert.deepEqual(names(), []); await listed();
  prompt.onkeydown(key('Escape')); assert.equal(menu.hidden, true);
  prompt.value += 'e'; prompt.oninput(); assert.equal(menu.hidden, true);
  prompt.value = '비교 @Example Domain '; prompt.oninput();
  // Another conversation has its own draft and attachments; returning restores both.
  f.hooks.openSession('old-session');
  assert.equal(prompt.value, ''); assert.equal(chips.hidden, true);
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '첫 대화', model: { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' }, status: 'idle' }, messages: [], partial: null, runId: null, seq: 0 });
  prompt.value = '@'; prompt.oninput(); await listed();
  menu.children.find(n => n.className === 'tab-option' && n.children[0].textContent === 'Active news').onclick();
  assert.equal(tabsOf('attach').at(-1).owner, 'old-session');
  reply(tabsOf('attach').at(-1), { tab: { id: 'm-old', name: 'Active news', host: 'news.example' } }); await tick();
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.equal(prompt.value, '비교 @Example Domain '); assert.equal(chips.children.length, 1);
  // A tab that navigated or closed blocks the send instead of being replaced.
  f.hooks.handleShellCommand({ type: 'tabs', stale: ['m-1', 'm-old'] });
  assert.equal(chips.children[0].dataset.state, 'stale');
  let submitted = f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual([tabsOf('check')[0].ids, tabsOf('check')[0].owner], [['m-1'], 'new']);
  reply(tabsOf('check')[0], { stale: ['m-1'] }); await submitted;
  assert.equal(prompts().length, 0); assert.match(f.node('status').textContent, /다시 선택/);
  assert.ok(!f.requests.some(request => request.path === 'sessions' && request.data));
  // Removing the chip removes its token and releases the reference.
  chips.children[0].children[1].onclick();
  assert.deepEqual(tabsOf('release').at(-1).ids, ['m-1']); assert.equal(prompt.value, '비교 '); assert.equal(chips.hidden, true);
  // With the last stale tab gone, its reselect notice goes too.
  assert.equal(f.node('status').textContent, '');
  prompt.value = '비교 @'; prompt.oninput(); await listed();
  menu.children.find(n => n.className === 'tab-option' && n.children[0].textContent === 'Example Domain').onclick();
  reply(tabsOf('attach').at(-1), { tab: { id: 'm-2', name: 'Example Domain', host: 'example.com' } }); await tick();
  submitted = f.node('composer').onsubmit({ preventDefault() {} });
  reply(tabsOf('check').at(-1), { stale: [] });
  for (let i = 0; i < 10 && !tabsOf('adopt').length; i++) await tick();
  assert.deepEqual([tabsOf('adopt')[0].ids, tabsOf('adopt')[0].owner], [['m-2'], 'new-session']);
  reply(tabsOf('adopt')[0], { stale: [] }); await submitted;
  assert.deepEqual(prompts().at(-1), { type: 'prompt', text: '비교 @Example Domain', tabs: ['m-2'] });
  assert.equal(prompt.value, ''); assert.equal(chips.hidden, true);
  // Backspace after a token removes the whole token and its tab.
  prompt.value = '@'; prompt.oninput(); await listed();
  menu.children.find(n => n.className === 'tab-option' && n.children[0].textContent === 'Example Domain').onclick();
  reply(tabsOf('attach').at(-1), { tab: { id: 'm-3', name: 'Example Domain', host: 'example.com' } }); await tick();
  const back = key('Backspace'); prompt.onkeydown(back);
  assert.equal(back.prevented, true); assert.equal(prompt.value, ''); assert.deepEqual(tabsOf('release').at(-1).ids, ['m-3']);
});

test('sent messages show their attached tabs and link @ tokens only to pages that were read', async () => {
  const f = fixture(); await f.boot();
  f.hooks.set({ messages: [
    { role: 'user', content: [{ type: 'text', text: '@Example Domain 와 @Gone 비교' }], attachments: [
      { page: '1', name: 'Example Domain', host: 'example.com', url: 'https://example.com/', available: true },
      { page: '2', name: 'Gone', host: 'gone.example', available: false }] },
    { role: 'toolResult', toolName: 'read_attached_tab', details: { title: 'Example Domain', url: 'https://example.com/' } },
    { role: 'user', content: 'plain' }] });
  f.hooks.render();
  const [turn, source, plainRow] = f.node('messages').children;
  assert.equal(turn.className, 'user-turn');
  assert.deepEqual(turn.children[0].children.map(card => [card.tagName, card.href || null, card.dataset.state]), [['a', 'https://example.com/', 'ready'], ['div', null, 'stale']]);
  const mentions = turn.children[1].children[0].children.filter(node => node.className === 'mention');
  assert.deepEqual(mentions.map(node => [node.tagName, node.textContent, node.href || null]), [['a', '@Example Domain', 'https://example.com/'], ['span', '@Gone', null]]);
  assert.equal(source.children[0].textContent, '첨부한 탭 읽기 · Example Domain');
  // Every sent question sits in a turn: bubble, then its time/Copy/Edit row.
  assert.deepEqual(plainRow.children.map(node => node.className), ['message user', 'message-actions user-actions']);
});

async function mentionReviewFixture() {
  const f=fixture(); await f.boot(); f.hooks.handleShellCommand({type:'init',mode:'side'});
  f.hooks.set({sessionId:'old-session',sessionModel:{provider:'beside-chatgpt',id:'sub-0',profileId:'synthetic-profile'}});
  const requests=action=>f.shell.filter(x=>x.type==='tabs'&&x.action===action);
  const reply=(request,value)=>f.hooks.handleShellCommand({type:'tabs',reply:request.nonce,...value});
  const p=f.node('prompt');
  const pick=async(name,id)=>{p.value+='@';p.oninput();reply(requests('list').at(-1),{tabs:[{ref:'r-'+id,name,host:id+'.example',url:'https://'+id+'.example/'}]});await tick();f.node('tab-menu').children.find(x=>x.className==='tab-option').onclick();reply(requests('attach').at(-1),{tab:{id,name,host:id+'.example'}});await tick();};
  return {f,p,requests,reply,pick};
}
test('@ Backspace removes the last picked tab when titles match',async()=>{
 const {f,p,requests,pick}=await mentionReviewFixture(); await pick('Same title','first');await pick('Same title','second');
 p.onkeydown({key:'Backspace',isComposing:false,preventDefault(){}});
 assert.deepEqual(requests('release').at(-1).ids,['second']);
});
test('@ changing draft during tab validation does not lose the edit',async()=>{
 const {f,p,requests,reply,pick}=await mentionReviewFixture();await pick('Example','first');
 const submitted=f.node('composer').onsubmit({preventDefault(){}});
 p.value+='new unsent text';p.oninput();
 reply(requests('check').at(-1),{stale:[]});await submitted;
 assert.match(p.value,/new unsent text/);
 assert.equal(f.sockets.at(-1).sent.filter(message=>message.type==='prompt').length,0);
});

test('@ removing the first identical chip keeps the second reference and its position', async () => {
  const { f, p, requests, pick } = await mentionReviewFixture();
  await pick('Same title', 'first'); await pick('Same title', 'second');
  f.node('composer-attachments').children[0].children[1].onclick();
  assert.deepEqual(requests('release').at(-1).ids, ['first']);
  assert.equal(p.value, '@Same title ');
  p.onkeydown({ key: 'Backspace', isComposing: false, preventDefault() {} });
  assert.deepEqual(requests('release').at(-1).ids, ['second']);
  assert.equal(p.value, '');
});

test('@ deleting a selected identical token or a prefix title releases only that reference', async () => {
  const { f, p, requests, pick } = await mentionReviewFixture();
  await pick('Same title', 'first'); await pick('Same title', 'second');
  p.selectionStart = 0; p.selectionEnd = '@Same title '.length;
  p.emit('beforeinput', { inputType: 'deleteContentBackward' });
  p.value = '@Same title '; p.oninput();
  assert.deepEqual(requests('release').at(-1).ids, ['first']);
  assert.equal(f.node('composer-attachments').children.length, 1);
  p.selectionStart = p.selectionEnd = p.value.length;
  p.onkeydown({ key: 'Backspace', isComposing: false, preventDefault() {} });
  p.selectionStart = p.selectionEnd = undefined;
  await pick('News', 'short'); await pick('Newsletter', 'long');
  p.selectionStart = 0; p.selectionEnd = '@News '.length;
  p.emit('beforeinput', { inputType: 'deleteContentBackward' });
  p.value = '@Newsletter '; p.oninput();
  assert.deepEqual(requests('release').at(-1).ids, ['short']);
  assert.equal(f.node('composer-attachments').children.length, 1);
});

test('@ a failed new-conversation adoption preserves the draft without sending', async () => {
  const { f, p, requests, reply, pick } = await mentionReviewFixture();
  f.hooks.set({ sessionId: null, sessionModel: null });
  await pick('Example', 'first');
  const submitted = f.node('composer').onsubmit({ preventDefault() {} });
  reply(requests('check').at(-1), { stale: [] });
  for (let i = 0; i < 10 && !requests('adopt').length; i++) await tick();
  reply(requests('adopt').at(-1), { error: 'unavailable' }); await submitted;
  assert.equal(p.value, '@Example ');
  assert.equal(f.sockets.at(-1).sent.filter(message => message.type === 'prompt').length, 0);
  assert.equal(f.node('composer-attachments').children[0].dataset.state, 'stale');
});

test('files: checked, uploaded for their own draft, sent only when ready and readable, and restored when refused', async () => {
  const f = fixture(); await f.boot(); f.hooks.handleShellCommand({ type: 'init', mode: 'side' });
  const pending = [];
  f.setUpload(options => { const d = deferred(); pending.push({ d, signal: options.signal }); return d.promise; });
  const answer = (index, value, ok = true) => pending[index].d.resolve({ ok, json: async () => plain(value) });
  const chips = f.node('composer-attachments'), prompt = f.node('prompt');
  const fileChips = () => chips.children.filter(node => node.className === 'attachment-chip file-chip');
  const detail = chip => chip.children.find(node => node.className === 'attachment-text').children[1].textContent;
  const uploads = () => f.requests.filter(request => request.path === 'files');
  const releases = () => f.requests.filter(request => request.path === 'files/release').flatMap(request => request.data.ids);
  const prompts = () => f.sockets.at(-1).sent.filter(message => message.type === 'prompt');
  const pick = list => { f.node('file-input').files = list; f.node('file-input').onchange(); return tick(); };
  assert.ok(f.node('file-input').accept.includes('.pdf') && f.node('file-input').accept.includes('.png') && !f.node('file-input').accept.includes('.docx'));
  // Unsupported and oversized files are named and refused before any upload.
  await pick([{ name: 'report.docx', type: '', size: 10 }]);
  assert.match(f.node('status').textContent, /report\.docx.*지원하지 않는 파일 형식.*PDF/);
  await pick([{ name: 'huge.pdf', type: 'application/pdf', size: 30 * 1024 * 1024 }]);
  assert.match(f.node('status').textContent, /huge\.pdf.*너무 커요/);
  assert.equal(uploads().length, 0);
  await pick([{ name: 'notes.md', type: 'text/markdown', size: 12 }]);
  assert.deepEqual([uploads()[0].query.owner, uploads()[0].query.name], ['new', 'notes.md']);
  assert.equal(detail(fileChips()[0]), '올리는 중…'); assert.equal(f.node('send').disabled, true);
  prompt.value = '요약해 줘'; await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(prompts().length, 0);
  answer(0, { id: 'a'.repeat(32), kind: 'text', name: 'notes.md', mimeType: 'text/markdown', size: 12, chars: 1234, truncated: false }); await tick(); await tick();
  assert.equal(detail(fileChips()[0]), 'MD · 1,234자'); assert.equal(f.node('send').disabled, false);
  // The service's verdict on the bytes is shown, and sending waits until it is removed.
  await pick([{ name: 'broken.txt', type: 'text/plain', size: 3 }]);
  answer(1, { code: 'not_utf8', error: 'x' }, false); await tick(); await tick();
  assert.equal(fileChips()[1].dataset.state, 'stale'); assert.equal(detail(fileChips()[1]), FILE_ERRORS.not_utf8);
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(prompts().length, 0); assert.match(f.node('status').textContent, /첨부하지 못한 파일/);
  fileChips()[1].children.at(-1).onclick();
  assert.equal(f.node('status').textContent, '');
  // An image for a model that cannot read images is refused, not silently dropped.
  await pick([{ name: 'shot.png', type: 'image/png', size: 100 }]);
  answer(2, { id: 'b'.repeat(32), kind: 'image', name: 'shot.png', mimeType: 'image/png', size: 100 }); await tick(); await tick();
  assert.equal(detail(fileChips()[1]), 'PNG 이미지');
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(prompts().length, 0); assert.equal(f.node('status').textContent, FILE_ERRORS.images_unsupported);
  fileChips()[1].children.at(-1).onclick();
  assert.deepEqual(releases(), ['b'.repeat(32)]); assert.equal(f.node('status').textContent, '');
  // Removing a file mid-upload aborts it; a late answer is released, never attached.
  await pick([{ name: 'slow.pdf', type: 'application/pdf', size: 50 }]);
  assert.equal(detail(fileChips()[1]), 'PDF 읽는 중…');
  fileChips()[1].children.at(-1).onclick();
  assert.equal(pending[3].signal.aborted, true);
  answer(3, { id: 'c'.repeat(32), kind: 'pdf', name: 'slow.pdf', mimeType: 'application/pdf', size: 50, chars: 5 }); await tick(); await tick();
  assert.deepEqual(releases(), ['b'.repeat(32), 'c'.repeat(32)]); assert.equal(fileChips().length, 1);
  // Each conversation keeps its own files.
  f.hooks.openSession('old-session');
  assert.equal(chips.hidden, true);
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '첫 대화', model: { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' }, status: 'idle' }, messages: [], partial: null, runId: null, seq: 0 });
  await pick([{ name: 'other.txt', type: 'text/plain', size: 5 }]);
  assert.equal(uploads().at(-1).query.owner, 'old-session');
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.deepEqual(fileChips().map(chip => chip.children.find(node => node.className === 'attachment-text').children[0].textContent), ['notes.md']);
  // A file finishing while its conversation is in the background lands in that draft.
  answer(4, { id: 'd'.repeat(32), kind: 'text', name: 'other.txt', mimeType: 'text/plain', size: 5, chars: 5 }); await tick(); await tick();
  assert.equal(fileChips().length, 1);
  // Files without text can be sent; only service references travel.
  prompt.value = '';
  const submitted = f.node('composer').onsubmit({ preventDefault() {} }); await submitted;
  assert.deepEqual(prompts().at(-1), { type: 'prompt', text: '', files: ['a'.repeat(32)] });
  assert.equal(chips.hidden, true);
  // A refused prompt gives its draft back, naming the problem.
  f.hooks.packet({ op: 'error', message: 'refused', code: 'file_unavailable' });
  assert.equal(fileChips().length, 1); assert.equal(fileChips()[0].dataset.state, 'stale');
  assert.equal(f.node('status').textContent, FILE_ERRORS.file_unavailable);
});

test('an undecodable image is refused before upload even when its extension and signature appear valid', async () => {
  const f = fixture(); await f.boot();
  f.context.createImageBitmap = async () => { throw new Error('corrupt image'); };
  f.node('file-input').files = [{ name: 'broken.png', type: 'image/png', size: 8 }];
  f.node('file-input').onchange(); await tick();
  assert.equal(f.requests.filter(request => request.path === 'files').length, 0);
  assert.match(f.node('status').textContent, /broken\.png/);
  assert.ok(f.node('composer-attachments').textContent.includes(FILE_ERRORS.image_unreadable));
  assert.equal(f.node('send').disabled, true);
});

test('sent files show as cards; a message of files alone has no empty bubble', async () => {
  const f = fixture(); await f.boot();
  f.hooks.set({ sessionId: 'old-session', messages: [
    { role: 'user', content: [], files: [{ id: 'a'.repeat(32), kind: 'pdf', name: 'paper.pdf', mimeType: 'application/pdf', size: 9, chars: 120000, truncated: true }] },
    { role: 'user', content: [{ type: 'text', text: '이 표 봐줘' }], files: [{ id: 'b'.repeat(32), kind: 'text', name: 'data.csv', mimeType: 'text/csv', size: 9, chars: 9 }] }] });
  f.hooks.render();
  const [onlyFiles, withText] = f.node('messages').children;
  assert.equal(onlyFiles.className, 'user-turn');
  assert.deepEqual(onlyFiles.children.map(node => node.className), ['message-attachments', 'message-actions user-actions']);
  const card = onlyFiles.children[0].children[0];
  assert.equal(card.children[0].children[1].textContent, 'PDF · 120,000자 · 앞부분만 전달');
  assert.ok(!card.children.some(node => node.className?.includes('attachment-remove')));
  assert.deepEqual(withText.children.map(node => node.className), ['message-attachments', 'message user', 'message-actions user-actions']);
  assert.equal(withText.children[0].children[0].children[0].children[1].textContent, 'CSV · 9자');
});

function editFixture(f, { revision = 3, messages: list } = {}) {
  const model = { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' };
  f.hooks.openSession('old-session');
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '대화', model, status: 'idle', revision }, partial: null, runId: null, seq: 0, messages: list || [
    { role: 'user', content: '첫 질문', timestamp: 1 }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: [{ type: 'text', text: '둘째 @Tab 질문' }], timestamp: 2,
      files: [{ id: 'a'.repeat(32), kind: 'text', name: 'notes.md', mimeType: 'text/markdown', size: 4, chars: 4 }],
      attachments: [{ page: '1', name: 'Tab', host: 'a.example', url: 'https://a.example/', available: true }] },
    { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' }] });
  const turns = () => f.node('messages').children.filter(node => node.className?.startsWith('user-turn'));
  const editButton = turn => turn.children.find(node => node.className?.includes('user-actions')).children.find(node => node.className?.includes('edit-action'));
  const editor = () => turns().find(node => node.className === 'user-turn editing');
  const box = () => editor()?.children.find(node => node.className === 'message-editor');
  const input = () => box()?.children[0], send = () => box()?.children.at(-1).children[1];
  const edits = () => f.sockets.at(-1).sent.filter(message => message.type === 'edit');
  return { turns, editButton, editor, box, input, send, edits };
}
const keyEvent = (name, extra = {}) => ({ key: name, shiftKey: false, isComposing: false, preventDefault() { this.prevented = true; }, ...extra });

test('edit: inline editor, Escape keeps everything, Enter sends once for its revision, a refusal keeps the text', async () => {
  const f = fixture(); await f.boot();
  const e = editFixture(f);
  f.node('prompt').value = '메인 초안';
  e.editButton(e.turns()[1]).onclick();
  assert.equal(e.input().value, '둘째 @Tab 질문'); assert.equal(e.input().getAttribute('aria-label'), '수정할 질문');
  assert.ok(e.box().children.some(node => node.className === 'edit-note'));
  assert.match(e.editor().children[0].children[0].children.find(node => node.className === 'attachment-text').children[1].textContent, /다시 읽지 않아요/);
  e.input().onkeydown(keyEvent('Escape'));
  assert.equal(e.editor(), undefined); assert.equal(f.node('prompt').value, '메인 초안'); assert.equal(e.edits().length, 0);
  assert.equal(e.turns()[1].children.find(node => node.className === 'message user').children[0].textContent, '둘째 @Tab 질문');
  e.editButton(e.turns()[1]).onclick();
  e.input().value = '고친 질문'; e.input().oninput();
  e.input().onkeydown(keyEvent('Enter', { isComposing: true })); e.input().onkeydown(keyEvent('Enter', { keyCode: 229 }));
  e.input().onkeydown(keyEvent('Enter', { shiftKey: true }));
  assert.equal(e.edits().length, 0);
  e.input().onkeydown(keyEvent('Enter')); e.input().onkeydown(keyEvent('Enter')); e.send().onclick();
  assert.deepEqual(e.edits(), [{ type: 'edit', revision: 3, index: 2, text: '고친 질문' }]);
  assert.equal(e.send().disabled, true); assert.equal(e.send().textContent, '보내는 중…'); assert.equal(e.input().readOnly, true);
  // Refused: the editor stays with the user's text and can send again.
  f.hooks.packet({ op: 'error', message: 'refused', code: 'model_not_ready' });
  assert.equal(e.input().value, '고친 질문'); assert.equal(e.send().disabled, false); assert.match(f.node('status').textContent, /모델 연결/);
  e.input().onkeydown(keyEvent('Enter'));
  assert.equal(e.edits().length, 2);
  // Applied: the service's history replaces the shown one and the editor closes.
  f.hooks.packet({ op: 'event', seq: 1, runId: null, event: { type: 'revised', session: { revision: 4 },
    messages: [{ role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' }, { role: 'user', content: [{ type: 'text', text: '고친 질문' }] }] } });
  assert.equal(e.editor(), undefined); assert.equal(e.turns().length, 2);
  assert.equal(f.node('prompt').value, '메인 초안');
  // While an answer runs, questions cannot be edited.
  f.hooks.packet({ op: 'event', seq: 2, runId: 'run', event: { type: 'run_start', session: {} } });
  assert.equal(f.context.document.documentElement.dataset.run, 'busy');
  e.editButton(e.turns()[0]).onclick();
  assert.equal(e.editor(), undefined); assert.match(f.node('status').textContent, /응답.*끝난 뒤/);
  f.hooks.packet({ op: 'event', seq: 3, runId: 'run', event: { type: 'run_end', status: 'idle' } });
  e.editButton(e.turns()[0]).onclick();
  e.input().onkeydown(keyEvent('Enter'));
  assert.deepEqual(e.edits().at(-1), { type: 'edit', revision: 4, index: 0, text: '첫 질문' });
});

test('edit: stays with its conversation, closes on a newer revision, and a lost send can be retried', async () => {
  const f = fixture(); await f.boot();
  const e = editFixture(f);
  e.editButton(e.turns()[0]).onclick();
  e.input().value = '수정 중인 글'; e.input().oninput();
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.equal(e.editor(), undefined);
  // Back in the conversation at the same revision, the unsent edit returns.
  editFixture(f);
  assert.equal(e.input().value, '수정 중인 글');
  // Another window edited first: this editor's revision is gone.
  editFixture(f, { revision: 4 });
  assert.equal(e.editor(), undefined); assert.match(f.node('status').textContent, /대화가 바뀌어/);
  // A reconnect while sending: same revision means it did not land, so it can be sent again.
  e.editButton(e.turns()[0]).onclick(); e.input().onkeydown(keyEvent('Enter'));
  f.hooks.packet({ op: 'ready' });
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '대화', model: { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' }, status: 'idle', revision: 4 },
    messages: f.hooks.state().messages || [{ role: 'user', content: '첫 질문' }], partial: null, runId: null, seq: 0 });
  assert.equal(e.send().disabled, false); assert.match(f.node('status').textContent, /보내지 못했어요/);
  // A files-only question can be sent with no text; an image needs a model that reads images.
  const files = [{ role: 'user', content: [], files: [{ id: 'b'.repeat(32), kind: 'image', name: 'a.png', mimeType: 'image/png', size: 4 }] }];
  editFixture(f, { revision: 5, messages: files });
  e.editButton(e.turns()[0]).onclick();
  assert.equal(e.input().value, ''); assert.equal(e.send().disabled, false);
  const sent = e.edits().length;
  e.send().onclick();
  assert.equal(e.edits().length, sent); assert.equal(f.node('status').textContent, FILE_ERRORS.images_unsupported);
});

test('edit: an asynchronous preparation failure keeps the edit retryable and the composer draft intact', async () => {
  const f = fixture(); await f.boot(); const e = editFixture(f);
  f.node('prompt').value = '메인 초안';
  e.editButton(e.turns()[0]).onclick(); e.input().value = '재시도할 수정'; e.input().oninput(); e.send().onclick();
  f.hooks.packet({ op: 'event', seq: 1, runId: 'prepare', event: { type: 'run_start', session: {} } });
  f.hooks.packet({ op: 'event', seq: 2, runId: 'prepare', event: { type: 'error' } });
  f.hooks.packet({ op: 'event', seq: 3, runId: 'prepare', event: { type: 'run_end', status: 'errored' } });
  assert.equal(e.input().value, '재시도할 수정'); assert.equal(e.input().readOnly, false); assert.equal(e.send().disabled, false);
  assert.equal(f.node('prompt').value, '메인 초안');
  e.send().onclick(); assert.equal(e.edits().length, 2);
});

test('compaction: + menu and /compact ask the service, progress can be stopped, and the result fades what is no longer sent', async () => {
  const f = fixture(); await f.boot();
  const model = { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' };
  const list = [{ role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: '둘째 질문' }, { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' }];
  // A new chat has nothing to compact.
  f.node('composer-compact').onclick();
  assert.match(f.node('status').textContent, /대화를 시작한 뒤/);
  f.hooks.openSession('old-session');
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '대화', model, status: 'idle', revision: 2 }, messages: list, partial: null, runId: null, seq: 0 });
  const compacts = () => f.sockets.at(-1).sent.filter(message => message.type === 'compact');
  f.node('composer-compact').onclick();
  assert.deepEqual(compacts(), [{ type: 'compact', revision: 2 }]);
  // A refusal says why and gives a typed command back.
  f.hooks.packet({ op: 'error', message: 'refused', code: 'too_short' });
  assert.equal(f.node('status').textContent, '아직 요약할 만큼 대화가 길지 않아요.');
  f.node('prompt').value = '/compact 결정만 남겨줘';
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual(compacts().at(-1), { type: 'compact', revision: 2, instructions: '결정만 남겨줘' });
  assert.equal(f.node('prompt').value, '');
  assert.equal(f.sockets.at(-1).sent.filter(message => message.type === 'prompt').length, 0);
  f.hooks.packet({ op: 'error', message: 'refused', code: 'model_not_ready' });
  assert.equal(f.node('prompt').value, '/compact 결정만 남겨줘'); assert.match(f.node('status').textContent, /대화는 그대로/);
  // Running: the stop button cancels it; sending and editing wait.
  f.node('prompt').value = '';
  f.node('composer-compact').onclick();
  f.hooks.packet({ op: 'event', seq: 1, runId: null, event: { type: 'compaction_start' } });
  assert.equal(f.node('stop').hidden, false); assert.equal(f.node('send').hidden, true); assert.equal(f.node('composer-compact').disabled, true);
  assert.equal(f.context.document.documentElement.dataset.run, 'busy');
  assert.ok(f.node('messages').children.some(node => node.className === 'pending compaction-pending'));
  f.node('stop').onclick();
  assert.equal(f.sockets.at(-1).sent.at(-1).type, 'interrupt');
  f.hooks.packet({ op: 'event', seq: 2, runId: null, event: { type: 'compaction_end', ok: false, code: 'cancelled' } });
  assert.equal(f.node('status').textContent, '요약을 취소했어요. 기존 대화를 그대로 사용해요.');
  assert.equal(f.node('stop').hidden, true);
  // Done: the record joins the transcript; messages before its boundary fade.
  f.node('composer-compact').onclick();
  const record = { role: 'compaction', summary: '## Goal\n- 핵심 사실', firstKept: 2, tokensBefore: 5000, tokensAfter: 900, timestamp: 9 };
  f.hooks.packet({ op: 'event', seq: 3, runId: null, event: { type: 'compaction_start' } });
  f.hooks.packet({ op: 'event', seq: 4, runId: null, event: { type: 'compacted', message: record, index: 4 } });
  f.hooks.packet({ op: 'event', seq: 5, runId: null, event: { type: 'compaction_end', ok: true } });
  const rows = f.node('messages').children;
  const row = rows.find(node => node.className === 'compaction-row');
  assert.match(row.children[0].children[0].textContent, /대화를 요약했어요 · 약 5,000 → 900 토큰\(추정\)/);
  assert.equal(row.children[0].children[2].className, 'compaction-summary');
  assert.deepEqual(rows.filter(node => node.className !== 'compaction-row').map(node => node.dataset.context || ''), ['summarized', 'summarized', '', '']);
  assert.match(f.node('status').textContent, /요약과 최근 대화를 보내요/);
  // A panel opening mid-compaction shows it running.
  f.hooks.openSession('old-session');
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '대화', model, status: 'idle', revision: 2 }, messages: [...list, record], partial: null, runId: null, seq: 0, compacting: true });
  assert.equal(f.node('stop').hidden, false);
});

test('compaction in one conversation does not disable a new conversation', async () => {
  const f = fixture(); await f.boot(); editFixture(f);
  f.hooks.packet({ op: 'event', seq: 1, runId: null, event: { type: 'compaction_start' } });
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.equal(f.node('send').hidden, false);
  assert.equal(f.node('send').disabled, false);
  assert.equal(f.node('stop').hidden, true);
  assert.ok(!f.node('messages').children.some(node => node.className === 'pending compaction-pending'));
});

test('an inline edit stays disabled while compaction is running', async () => {
  const f = fixture(); await f.boot(); const e = editFixture(f);
  e.editButton(e.turns()[0]).onclick();
  f.hooks.packet({ op: 'event', seq: 1, runId: null, event: { type: 'compaction_start' } });
  assert.equal(e.send().disabled, true);
  e.send().onclick(); assert.equal(e.edits().length, 0);
});

test('branch: finished answers offer it, one request opens the new conversation, and the branch links back', async () => {
  const f = fixture(); await f.boot();
  const model = { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' };
  const source = '0123abcd-0000-4000-8000-0123456789ab', branch = '0123abcd-0000-4000-8000-ffffffffffff';
  const list = [{ role: 'user', content: '페이지 읽어줘' },
    { role: 'assistant', content: [{ type: 'text', text: '읽을게요' }, { type: 'toolCall', id: 'c', name: 'read_current_page', arguments: {} }], stopReason: 'toolUse' },
    { role: 'toolResult', toolName: 'read_current_page', details: { title: '문서', url: 'https://example.com/' }, content: [] },
    { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: '둘째' }, { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' }];
  f.hooks.openSession(source);
  f.hooks.packet({ op: 'snapshot', session: { id: source, title: '원래 대화', model, status: 'idle', revision: 2, parent: null }, messages: list, partial: null, runId: null, seq: 0 });
  const answers = () => f.node('messages').children.filter(node => node.className?.startsWith('message assistant'));
  const branchButton = row => row.children.find(node => node.className === 'message-actions')?.children.find(node => node.className?.includes('branch-action'));
  // A turn that stopped for a tool call has no branch point; finished answers do.
  assert.deepEqual(answers().map(row => Boolean(branchButton(row))), [false, true, true]);
  const sent = () => f.sockets.at(-1).sent;
  branchButton(answers()[1]).onclick(); branchButton(answers()[2]).onclick();
  const requests = sent().filter(message => message.type === 'branch');
  assert.equal(requests.length, 1);
  assert.deepEqual([requests[0].revision, requests[0].index, typeof requests[0].requestId], [2, 3, 'string']);
  // Another request's answer is ignored; this one's opens the branch.
  f.hooks.packet({ op: 'branched', requestId: 'someone-else', session: { id: branch } });
  assert.equal(f.hooks.state().sessionId, source);
  f.hooks.packet({ op: 'branched', requestId: requests[0].requestId, session: { id: branch } });
  assert.equal(f.hooks.state().sessionId, branch);
  assert.deepEqual(sent().at(-1), { type: 'subscribe', sessionId: branch });
  assert.match(f.node('status').textContent, /원래 대화는 그대로/);
  // In the branch: the divider names the source and opens it; branching again is not offered.
  f.hooks.packet({ op: 'snapshot', session: { id: branch, title: '원래 대화', model, status: 'idle', revision: 0, parent: { id: source, revision: 2, index: 3 } },
    // Snapshots arrive as freshly parsed records, as over the socket.
    messages: plain([...list.slice(0, 4), { role: 'branch', parent: { id: source, title: '원래 대화' }, timestamp: 1 }]), partial: null, runId: null, seq: 0 });
  assert.match(f.node('status').textContent, /원래 대화는 그대로/);
  const divider = f.node('messages').children.find(node => node.className === 'branch-row');
  assert.equal(divider.children[1].textContent, '원래 대화');
  assert.ok(answers().every(row => !branchButton(row)));
  divider.children[1].onclick();
  assert.deepEqual(sent().at(-1), { type: 'subscribe', sessionId: source });
  // A refused branch says why.
  f.hooks.packet({ op: 'snapshot', session: { id: source, title: '원래 대화', model, status: 'idle', revision: 3, parent: null }, messages: plain(list), partial: null, runId: null, seq: 0 });
  branchButton(answers()[2]).onclick();
  f.hooks.packet({ op: 'error', command: 'branch', requestId: sent().at(-1).requestId, message: 'refused', code: 'stale_revision' });
  assert.match(f.node('status').textContent, /다시 분기해 주세요/);
  // An edit in the branch that removed its marker still shows where it came from.
  f.hooks.openSession(branch);
  f.hooks.packet({ op: 'snapshot', session: { id: branch, title: '원래 대화', model, status: 'idle', revision: 1, parent: { id: source, revision: 2, index: 3 } },
    messages: [{ role: 'user', content: '고친 질문' }], partial: null, runId: null, seq: 0 });
  assert.equal(f.node('messages').children[0].className, 'branch-row');
});

test('leaving a pending branch for a new chat does not block later branching or apply an old reply', async () => {
  const f = fixture(); await f.boot();
  const source = '0123abcd-0000-4000-8000-0123456789ab';
  const model = { provider: 'openai', id: 'api-one' };
  const open = () => {
    f.hooks.openSession(source);
    f.hooks.packet({ op: 'snapshot', session: { id: source, title: '원본', model, status: 'idle', revision: 0 },
      messages: [{ role: 'user', content: '질문' }, { role: 'assistant', content: [{ type: 'text', text: '답변' }], stopReason: 'stop' }], partial: null, runId: null, seq: 0 });
  };
  const branch = () => f.node('messages').children.find(n => n.className?.startsWith('message assistant')).children
    .find(n => n.className === 'message-actions').children.find(n => n.className?.includes('branch-action')).onclick();
  open(); branch();
  const old = f.sockets.at(-1).sent.at(-1);
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  open(); branch();
  assert.equal(f.sockets.at(-1).sent.filter(m => m.type === 'branch').length, 1);
  const pending = f.sockets.at(-1).sent.at(-1);
  f.hooks.packet({ op: 'branched', requestId: old.requestId, session: { id: '0123abcd-0000-4000-8000-ffffffffffff' } });
  assert.equal(f.hooks.state().sessionId, source);
  f.hooks.packet({ op: 'error', command: 'branch', requestId: old.requestId, code: 'branch_failed' });
  f.hooks.packet({ op: 'branched', requestId: pending.requestId, session: { id: '0123abcd-0000-4000-8000-ffffffffffff' } });
  assert.equal(f.hooks.state().sessionId, '0123abcd-0000-4000-8000-ffffffffffff');
});

const reasoningCatalog = [
  { provider: 'openai', id: 'reasoner', name: 'Reasoner', keyEntered: true, thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
  { provider: 'openai', id: 'no-off', name: 'No off', keyEntered: true, thinkingLevels: ['low', 'medium', 'high'] },
  { provider: 'openai', id: 'plain', name: 'Plain', keyEntered: true, thinkingLevels: ['off'] },
  { provider: 'beside-local', id: 'local-1', name: 'local', keyEntered: true, thinkingLevels: ['off'] },
  { provider: 'beside-chatgpt', id: 'sub-think', name: 'Sub think', thinkingLevels: ['low', 'medium', 'high'] },
  { provider: 'beside-chatgpt', id: 'sub-plain', name: 'Sub plain', thinkingLevels: ['off'] },
];
const levelItems = f => f.node('reasoning-list').children.map(node => [node.dataset.level, node.textContent, node.getAttribute('aria-checked')]);

test('reasoning: only the model’s own levels are offered, a picked model starts at high, and a new conversation stores the level shown', async () => {
  const f = fixture({ initialAuth: auth(), initialModels: reasoningCatalog }); await f.boot();
  // A fresh draft starts at medium where the model takes it (Aside's default).
  assert.equal(f.hooks.selected().id, 'reasoner');
  assert.equal(f.node('reasoning-toggle').hidden, false);
  assert.equal(f.node('reasoning-label').textContent, '중간');
  f.hooks.openLayer('reasoning-picker');
  assert.equal(f.node('reasoning-picker').open, true);
  // Off and minimal are not offered, as in Aside.
  assert.deepEqual(levelItems(f), [['low', '낮음', 'false'], ['medium', '중간', 'true'], ['high', '높음', 'false'], ['xhigh', '매우 높음', 'false']]);
  f.hooks.closeLayer('reasoning-picker');
  // Models without levels to choose from have no button; the model menu says why.
  for (const [provider, id, note] of [['openai', 'plain', '이 모델은 추론 강도를 고를 수 없어요.'],
    ['beside-local', 'local-1', '이 연결에 지정한 추론 강도가 없어요. 모델 세부 설정에서 지정할 수 있어요.']]) {
    f.hooks.pickModel(provider, id);
    assert.equal(f.node('reasoning-toggle').hidden, true);
    assert.deepEqual([f.node('reasoning-note').hidden, f.node('reasoning-note').textContent], [false, note]);
  }
  // A picked model starts at high, or the highest level it takes.
  f.hooks.pickModel('openai', 'no-off');
  assert.equal(f.node('reasoning-label').textContent, '높음');
  f.hooks.pickModel('openai', 'reasoner');
  assert.deepEqual([f.node('reasoning-label').textContent, f.node('reasoning-note').hidden], ['높음', true]);
  // A number key picks that level from the menu.
  f.hooks.openLayer('reasoning-picker');
  f.node('reasoning-picker').emit('keydown', { key: '1', preventDefault() {} });
  assert.equal(f.node('reasoning-picker').open, false);
  assert.equal(f.node('reasoning-label').textContent, '낮음');
  f.node('prompt').value = 'synthetic question';
  await f.node('composer').onsubmit({ preventDefault() {} });
  const created = f.requests.find(r => r.path === 'sessions' && r.data).data;
  assert.deepEqual(created, { model: { provider: 'openai', id: 'reasoner' }, thinkingLevel: 'low' });
});

test('reasoning in a conversation: the stored level shows, a change goes to the service, and a refusal keeps it', async () => {
  const f = fixture({ initialAuth: auth([profile()]), initialModels: reasoningCatalog }); await f.boot();
  const model = { provider: 'beside-chatgpt', id: 'sub-think', profileId: 'synthetic-profile' };
  const id = '0123abcd-0000-4000-8000-0123456789ab';
  f.hooks.openSession(id);
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'idle', revision: 0, thinkingLevel: null }, messages: [], partial: null, runId: 'run-1', seq: 0 });
  // Never chosen: off, which this model does not take, so its lowest level.
  assert.equal(f.node('reasoning-label').textContent, '낮음');
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'running', revision: 0, thinkingLevel: 'medium' }, messages: [], partial: null, runId: 'run-1', seq: 0 });
  assert.equal(f.node('reasoning-label').textContent, '중간');
  const sent = () => f.sockets.at(-1).sent.filter(message => message.type === 'reasoning');
  f.hooks.openLayer('reasoning-picker');
  f.node('reasoning-list').children.find(node => node.dataset.level === 'high').onclick();
  assert.deepEqual(sent().map(({ type, level }) => ({ type, level })), [{ type: 'reasoning', level: 'high' }]);
  assert.match(sent()[0].requestId, /^[\w-]{8,64}$/);
  // Shown once the service has stored it; the running answer keeps its own.
  assert.equal(f.node('reasoning-label').textContent, '중간');
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 1, event: { type: 'settings', session: { id, model, thinkingLevel: 'high' }, requestId: sent()[0].requestId } });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  assert.match(f.node('status').textContent, /진행 중인 응답은 그대로이고 다음 요청부터/);
  // Another window's change arrives the same way; another conversation's is ignored.
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 2, event: { type: 'settings', session: { id: 'ffffffff-0000-4000-8000-0123456789ab', model, thinkingLevel: 'low' } } });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  // Picking the level already in use sends nothing.
  f.hooks.openLayer('reasoning-picker');
  f.node('reasoning-list').children.find(node => node.dataset.level === 'high').onclick();
  assert.equal(sent().length, 1);
  f.hooks.openLayer('reasoning-picker');
  f.node('reasoning-list').children.find(node => node.dataset.level === 'low').onclick();
  f.hooks.packet({ op: 'error', command: 'reasoning', code: 'reasoning_unsupported', message: 'x', requestId: sent().at(-1).requestId });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  assert.equal(f.node('status').textContent, '이 모델은 고른 추론 강도를 지원하지 않아요. 다른 강도를 골라 주세요.');
  // A reconnect drops a change it never saw stored; the snapshot shows what the service has.
  f.hooks.openLayer('reasoning-picker');
  f.node('reasoning-list').children.find(node => node.dataset.level === 'medium').onclick();
  const dropped = sent().at(-1);
  assert.deepEqual([dropped.type, dropped.level], ['reasoning', 'medium']);
  f.sockets.at(-1).onclose({ code: 1006 });
  f.hooks.packet({ op: 'ready' });
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'idle', revision: 0, thinkingLevel: 'high' }, messages: [], partial: null, runId: null, seq: 0 });
  f.hooks.packet({ op: 'error', command: 'reasoning', code: 'model_not_ready', message: 'x', requestId: dropped.requestId });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  assert.notEqual(f.node('status').textContent, '모델 연결을 확인한 뒤 추론 강도를 바꿀 수 있어요. 지금 강도는 그대로예요.');
  // As in Aside, the last stored choice (not the refused one) is where the next new conversation starts.
  f.hooks.startNewChat(true); f.hooks.packet({ op: 'ready' });
  assert.deepEqual([f.hooks.selected().id, f.node('reasoning-label').textContent], ['sub-think', '높음']);
  f.hooks.pickModel('beside-chatgpt', 'sub-plain');
  assert.deepEqual([f.node('reasoning-toggle').hidden, f.node('reasoning-note').textContent],
    [true, 'ChatGPT 계정 모델 목록에 이 모델의 추론 강도가 없어서 강도 설정 없이 보내요.']);
  // A request refused at dispatch says why on its answer row.
  f.hooks.openSession(id);
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'idle', revision: 0, thinkingLevel: 'high' },
    messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: [], stopReason: 'error', errorCode: 'reasoning_unsupported', errorMessage: 'x' }], partial: null, runId: null, seq: 0 });
  assert.match(f.node('messages').textContent, /이 추론 강도를 받지 않아서 보내지 않았어요/);
});

const pickFromMenu = (f, level) => { f.hooks.openLayer('reasoning-picker'); f.node('reasoning-list').children.find(node => node.dataset.level === level).onclick(); };
const savedDefaults = f => f.requests.filter(r => r.path === 'defaults' && r.data).map(r => r.data.thinkingLevel);

test('reasoning default: a level picked in a draft is where a new panel, another window and a restarted app start; a picked model and a conversation keep their own', async () => {
  const defaults = { value: null };
  const first = fixture({ initialAuth: auth(), initialModels: reasoningCatalog, defaults }); await first.boot();
  assert.deepEqual([first.node('reasoning-label').textContent, savedDefaults(first)], ['중간', []]);
  pickFromMenu(first, 'xhigh'); await tick();
  assert.deepEqual([first.node('reasoning-label').textContent, defaults.value], ['매우 높음', 'xhigh']);
  // A second window opened now, or the app after a restart, starts at the stored choice.
  const second = fixture({ initialAuth: auth(), initialModels: reasoningCatalog, defaults }); await second.boot();
  assert.equal(second.node('reasoning-label').textContent, '매우 높음');
  // Kept within the model's levels: a model without it gets its nearest lower one, and the choice stays stored.
  const restarted = fixture({ initialAuth: auth([profile()]), initialModels: reasoningCatalog, defaults }); await restarted.boot();
  assert.deepEqual([restarted.hooks.selected().id, restarted.node('reasoning-label').textContent], ['sub-think', '높음']);
  restarted.node('prompt').value = 'synthetic question';
  await restarted.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(restarted.requests.find(r => r.path === 'sessions' && r.data).data.thinkingLevel, 'high');
  assert.deepEqual([savedDefaults(second), savedDefaults(restarted), defaults.value], [[], [], 'xhigh']);
  // Picking a model starts its draft at high but leaves the stored default.
  second.hooks.pickModel('openai', 'no-off');
  assert.deepEqual([second.node('reasoning-label').textContent, savedDefaults(second), defaults.value], ['높음', [], 'xhigh']);
  // A conversation shows its own stored level; the default is not sent to it.
  const id = '0123abcd-0000-4000-8000-0123456789ab';
  second.hooks.openSession(id);
  second.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model: { provider: 'openai', id: 'reasoner' }, status: 'idle', revision: 0, thinkingLevel: 'low' }, messages: [], partial: null, runId: null, seq: 0 });
  assert.equal(second.node('reasoning-label').textContent, '낮음');
  assert.equal(second.sockets.at(-1).sent.filter(message => message.type === 'reasoning').length, 0);
});

test('reasoning default: a pick made while it loads wins, an unreadable one changes nothing, saves go one at a time ending at the latest, and a failed save keeps the choice', async () => {
  const defaults = { value: 'low' };
  const f = fixture({ initialAuth: auth(), initialModels: reasoningCatalog, defaults });
  // The stored default answers late, with what was stored when it was asked.
  const held = deferred();
  f.setDefaults(async data => { if (!data) { const old = { thinkingLevel: defaults.value }; await held.promise; return old; } });
  const booting = f.boot();
  for (let i = 0; i < 50 && f.node('reasoning-toggle').hidden; i++) await tick();
  assert.equal(f.node('reasoning-label').textContent, '중간');
  pickFromMenu(f, 'high'); await tick();
  held.resolve(); await booting;
  assert.deepEqual([f.node('reasoning-label').textContent, defaults.value], ['높음', 'high']);
  // An unreadable default leaves the built-in start and writes nothing back.
  const unread = fixture({ initialAuth: auth(), initialModels: reasoningCatalog, defaults });
  unread.setDefaults(async data => data ? undefined : 'fail'); await unread.boot();
  assert.deepEqual([unread.node('reasoning-label').textContent, savedDefaults(unread), defaults.value], ['중간', [], 'high']);
  // One save at a time: picks made meanwhile collapse into the latest, sent last.
  const posts = [];
  f.setDefaults(async data => { if (data) { const gate = deferred(); posts.push({ level: data.thinkingLevel, gate }); await gate.promise; } });
  pickFromMenu(f, 'low'); pickFromMenu(f, 'medium'); pickFromMenu(f, 'xhigh'); await tick();
  assert.deepEqual(posts.map(post => post.level), ['low']);
  posts[0].gate.resolve(); for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(posts.map(post => post.level), ['low', 'xhigh']);
  posts[1].gate.resolve(); for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual([defaults.value, f.node('reasoning-label').textContent], ['xhigh', '매우 높음']);
  // A failed save says so and keeps the choice in this window.
  f.setDefaults(async data => data ? 'fail' : undefined);
  pickFromMenu(f, 'low'); for (let i = 0; i < 5; i++) await tick();
  assert.equal(f.node('status').textContent, '추론 강도를 기본값으로 저장하지 못했어요. 이 창에서만 유지돼요.');
  assert.deepEqual([defaults.value, f.node('reasoning-label').textContent], ['xhigh', '낮음']);
  f.hooks.startNewChat(); f.hooks.packet({ op: 'ready' });
  assert.equal(f.node('reasoning-label').textContent, '낮음');
});

test('reasoning default from a conversation: the service stores an accepted change; this window adopts its own, in order, and not a refused one or another window’s', async () => {
  const f = fixture({ initialAuth: auth([profile()]), initialModels: reasoningCatalog }); await f.boot();
  const model = { provider: 'beside-chatgpt', id: 'sub-think', profileId: 'synthetic-profile' };
  const id = '0123abcd-0000-4000-8000-0123456789ab';
  const sent = () => f.sockets.at(-1).sent.filter(message => message.type === 'reasoning');
  const settings = (seq, thinkingLevel, requestId) => f.hooks.packet({ op: 'event', runId: null, seq, event: { type: 'settings', session: { id, model, thinkingLevel }, ...(requestId ? { requestId } : {}) } });
  f.hooks.openSession(id);
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'idle', revision: 0, thinkingLevel: 'medium' }, messages: [], partial: null, runId: null, seq: 0 });
  // Two changes before either is answered: the first is stored, the second refused.
  pickFromMenu(f, 'high'); pickFromMenu(f, 'low');
  const [accepted, refused] = sent();
  assert.deepEqual([accepted.level, refused.level], ['high', 'low']);
  assert.notEqual(accepted.requestId, refused.requestId);
  settings(1, 'high', accepted.requestId);
  assert.match(f.node('reasoning-toggle').title, /바꾸는 중/);
  f.hooks.packet({ op: 'error', command: 'reasoning', code: 'reasoning_unsupported', message: 'x', requestId: refused.requestId });
  assert.deepEqual([f.node('reasoning-label').textContent, f.node('reasoning-toggle').title], ['높음', '추론 강도 · 높음']);
  // Another window's change shows here but is that window's choice.
  settings(2, 'medium', 'other-window-request-1');
  assert.equal(f.node('reasoning-label').textContent, '중간');
  f.hooks.startNewChat(true); f.hooks.packet({ op: 'ready' });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  // Both answered in order: the later one is where the next draft starts.
  f.hooks.openSession(id);
  f.hooks.packet({ op: 'snapshot', session: { id, title: '대화', model, status: 'idle', revision: 0, thinkingLevel: 'medium' }, messages: [], partial: null, runId: null, seq: 0 });
  pickFromMenu(f, 'low'); pickFromMenu(f, 'high');
  const [earlier, later] = sent();
  settings(1, 'low', earlier.requestId); settings(2, 'high', later.requestId);
  f.hooks.startNewChat(true); f.hooks.packet({ op: 'ready' });
  assert.equal(f.node('reasoning-label').textContent, '높음');
  // The service stores these with the change; the panel sends no separate save.
  assert.deepEqual(savedDefaults(f), []);
});

// Aside's follow-ups: a conversation whose response is running.
const followModel = { provider: 'beside-chatgpt', id: 'sub-0', profileId: 'synthetic-profile' };
const followId = '0123abcd-0000-4000-8000-00000000f011';
function running(f, extra = {}) {
  f.hooks.openSession(followId);
  f.hooks.packet({ op: 'snapshot', session: { id: followId, title: '대화', model: followModel, status: 'running', revision: 0 }, messages: [{ role: 'user', content: '첫 질문' }],
    partial: null, runId: 'run-1', seq: 0, pending: [], held: null, ...extra });
}
const queueRows = f => f.node('queue-list').children;
const rowText = row => row.children.find(node => node.className === 'queue-text').textContent;
const rowDetail = row => row.children.find(node => node.className === 'queue-detail')?.textContent ?? '';
const rowButton = (row, label) => row.children.find(node => node.tagName === 'button' && (node.textContent === label || node.getAttribute('aria-label') === label));
const followUps = f => f.sockets.at(-1).sent.filter(message => ['queue', 'steer', 'pending', 'prompt'].includes(message.type));
const typed = (f, value) => { f.node('prompt').value = value; f.node('prompt').oninput(); };

test('follow-ups: Stop shows until there is something to send; Enter then queues it, shown until it is delivered, with Steer and remove', async () => {
  const f = fixture(); await f.boot(); running(f);
  assert.deepEqual([f.node('stop').hidden, f.node('send').hidden, f.node('queue').hidden], [false, true, true]);
  typed(f, '끝나면 이것도 해 줘');
  assert.deepEqual([f.node('stop').hidden, f.node('send').hidden, f.node('send').disabled, f.node('send').title], [true, false, false, '대기열에 추가 (↵)']);
  await f.node('composer').onsubmit({ preventDefault() {} });
  const [sent] = followUps(f);
  assert.deepEqual({ ...sent, requestId: undefined }, { type: 'queue', text: '끝나면 이것도 해 줘', requestId: undefined });
  assert.match(sent.requestId, /^[\w-]{8,64}$/);
  // The input is free again; the message waits above it until the service has it.
  assert.equal(f.node('prompt').value, '');
  assert.deepEqual([f.node('queue').hidden, queueRows(f).length, rowDetail(queueRows(f)[0])], [false, 1, '보내는 중']);
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 1, event: { type: 'pending', held: null, pending: [{ id: sent.requestId, mode: 'queue', text: '끝나면 이것도 해 줘', files: [], tabs: 0 }] } });
  f.hooks.packet({ op: 'accepted', requestId: sent.requestId, mode: 'queue' });
  const [row] = queueRows(f);
  assert.deepEqual([rowText(row), row.dataset.state, rowDetail(row)], ['끝나면 이것도 해 줘', 'queue', '']);
  rowButton(row, '방향 전환').onclick();
  rowButton(row, '대기 메시지 지우기').onclick();
  assert.deepEqual(followUps(f).slice(1), [{ type: 'pending', action: 'steer', id: sent.requestId }, { type: 'pending', action: 'cancel', id: sent.requestId }]);
  // Stopped: the queue says it is paused, and Resume waits for the stop to finish.
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 2, event: { type: 'run_end', status: 'interrupted' } });
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 3, event: { type: 'pending', held: 'interrupted', pending: [{ id: sent.requestId, mode: 'queue', text: '끝나면 이것도 해 줘', files: [], tabs: 0 }] } });
  assert.deepEqual([f.node('queue-held').hidden, f.node('queue-held-text').textContent, f.node('queue-resume').disabled], [false, '응답을 중단해서 대기 목록을 멈췄어요.', false]);
  assert.equal(rowButton(queueRows(f)[0], '방향 전환'), undefined);
  f.node('queue-resume').onclick();
  assert.deepEqual(followUps(f).at(-1), { type: 'pending', action: 'resume' });
  // Delivered: it leaves the list and shows as an ordinary message.
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 4, event: { type: 'pending', held: null, pending: [] } });
  assert.equal(f.node('queue').hidden, true);
});

test('follow-ups: Steer is the stored setting; what cannot be steered now is refused with its reason and the message stays, files and all', async () => {
  const defaults = { value: null };
  const f = fixture({ defaults }); await f.boot(); running(f);
  f.node('follow-up').value = 'steer'; f.node('follow-up').onchange();
  assert.deepEqual(f.requests.filter(request => request.path === 'defaults' && request.data).map(request => request.data), [{ followUp: 'steer' }]);
  assert.equal(defaults.followUp, 'steer');
  f.setUpload(async () => ({ ok: true, json: async () => ({ id: 'b'.repeat(32), kind: 'text', name: 'notes.md', mimeType: 'text/markdown', size: 12, chars: 10, truncated: false }) }));
  f.node('file-input').files = [{ name: 'notes.md', type: 'text/markdown', size: 12 }]; f.node('file-input').onchange(); await tick(); await tick();
  const fileChips = () => f.node('composer-attachments').children.filter(node => node.className === 'attachment-chip file-chip');
  assert.equal(fileChips().length, 1);
  typed(f, '다른 사이트로 바꿔 줘');
  assert.equal(f.node('send').title, '방향 전환으로 보내기 (↵)');
  await f.node('composer').onsubmit({ preventDefault() {} });
  const steer = followUps(f).at(-1);
  assert.deepEqual([steer.type, steer.text, steer.files], ['steer', '다른 사이트로 바꿔 줘', ['b'.repeat(32)]]);
  assert.deepEqual([fileChips().length, queueRows(f).length, rowDetail(queueRows(f)[0])], [0, 1, '보내는 중 · 파일 1']);
  assert.match(f.node('status').textContent, /다음 단계 전에 전달해요/);
  // The service refused it (the response had just ended): it comes back.
  f.hooks.packet({ op: 'error', command: 'steer', requestId: steer.requestId, code: 'steer_unavailable', message: 'refused' });
  assert.deepEqual([f.node('prompt').value, fileChips().length, f.node('queue').hidden], ['다른 사이트로 바꿔 줘', 1, true]);
  assert.match(f.node('status').textContent, /진행 중인 응답이 없어서 방향 전환으로 보내지 못했어요/);
  // Refused while another draft is in the input: it waits in the list instead.
  await f.node('composer').onsubmit({ preventDefault() {} });
  const again = followUps(f).at(-1);
  typed(f, '새로 쓰던 글');
  f.hooks.packet({ op: 'error', command: 'steer', requestId: again.requestId, code: 'queue_full', message: 'refused' });
  assert.equal(f.node('prompt').value, '새로 쓰던 글');
  const [failed] = queueRows(f);
  assert.deepEqual([failed.dataset.state, rowText(failed), rowButton(failed, '입력창으로').disabled], ['failed', '다른 사이트로 바꿔 줘', true]);
  typed(f, '');
  rowButton(queueRows(f)[0], '입력창으로').onclick();
  assert.deepEqual([f.node('prompt').value, fileChips().length, f.node('queue').hidden], ['다른 사이트로 바꿔 줘', 1, true]);
  // A summary is no response to steer: refused here, nothing sent, the text stays.
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 1, event: { type: 'run_end', status: 'idle' } });
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 2, event: { type: 'compaction_start' } });
  const count = followUps(f).length;
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(followUps(f).length, count);
  assert.equal(f.node('prompt').value, '다른 사이트로 바꿔 줘');
  assert.match(f.node('status').textContent, /요약하는 중에는 방향 전환으로 보낼 수 없어요/);
  // A new panel starts with the stored setting.
  const next = fixture({ defaults }); await next.boot(); running(next); typed(next, 'x');
  assert.equal(next.node('send').title, '방향 전환으로 보내기 (↵)');
});

test('follow-ups: a request lost with the connection comes back unless the service has it; a paused queue asks before a message goes ahead of it', async () => {
  const f = fixture(); await f.boot(); running(f);
  typed(f, '연결이 끊긴 질문'); await f.node('composer').onsubmit({ preventDefault() {} });
  const lost = followUps(f).at(-1);
  typed(f, '도착한 질문'); await f.node('composer').onsubmit({ preventDefault() {} });
  const arrived = followUps(f).at(-1);
  f.sockets.at(-1).onclose({ code: 1006 });
  f.hooks.packet({ op: 'ready' });
  f.hooks.packet({ op: 'snapshot', session: { id: followId, title: '대화', model: followModel, status: 'idle', revision: 0 }, partial: null, runId: 'run-1', seq: 5,
    messages: [{ role: 'user', content: '첫 질문' }, { role: 'user', content: [{ type: 'text', text: '도착한 질문' }], delivery: { id: arrived.requestId, mode: 'queue' } }],
    pending: [{ id: 'other-window-1', mode: 'queue', text: '다른 창의 질문', files: [], tabs: 1 }], held: 'restart' });
  assert.equal(f.node('prompt').value, '연결이 끊긴 질문');
  assert.match(f.node('status').textContent, /연결이 끊겨 보내지 못한 메시지를 되돌렸어요/);
  assert.notEqual(lost.requestId, arrived.requestId);
  assert.deepEqual([queueRows(f).length, rowText(queueRows(f)[0]), rowDetail(queueRows(f)[0])], [1, '다른 창의 질문', '탭 1']);
  assert.match(f.node('queue-held-text').textContent, /앱을 다시 시작해서 대기 목록을 멈췄어요/);
  // Sending now asks first; cancelling sends nothing and keeps the text.
  const before = followUps(f).length;
  let submitted = f.node('composer').onsubmit({ preventDefault() {} });
  await tick();
  assert.equal(f.node('queue-confirm').open, true);
  f.node('queue-confirm-cancel').onclick(); await submitted;
  assert.deepEqual([followUps(f).length, f.node('prompt').value], [before, '연결이 끊긴 질문']);
  // Clearing the list goes first, then the message.
  submitted = f.node('composer').onsubmit({ preventDefault() {} });
  await tick();
  f.node('queue-confirm-clear').onclick(); await submitted;
  assert.deepEqual(followUps(f).slice(before).map(message => message.type === 'prompt' ? { type: 'prompt', text: message.text } : message),
    [{ type: 'pending', action: 'clear' }, { type: 'prompt', text: '연결이 끊긴 질문' }]);
});

test('follow-ups: a message delivered into a running response is marked as a steer', async () => {
  const f = fixture(); await f.boot();
  f.hooks.openSession(followId);
  f.hooks.packet({ op: 'snapshot', session: { id: followId, title: '대화', model: followModel, status: 'idle', revision: 0 }, partial: null, runId: null, seq: 0, pending: [], held: null,
    messages: [{ role: 'user', content: '첫 질문' }, { role: 'user', content: [{ type: 'text', text: '방향을 바꿔 줘' }], delivery: { id: 'steer-shown-1', mode: 'steer' } },
      { role: 'user', content: [{ type: 'text', text: '대기열 질문' }], delivery: { id: 'queue-shown-1', mode: 'queue' } }] });
  const turns = f.node('messages').children.filter(node => node.className === 'user-turn');
  const tagged = turns.map(turn => turn.children.some(node => node.className === 'steer-tag'));
  assert.deepEqual(tagged, [false, true, false]);
});

test('follow-ups: leaving for a new chat before acknowledgement reconciles delivered and lost messages when returning', async () => {
  for (const delivered of [true, false]) {
    const f = fixture(); await f.boot(); running(f);
    typed(f, '빠르게 보낸 추가 질문'); await f.node('composer').onsubmit({ preventDefault() {} });
    const sent = followUps(f).at(-1), oldSocket = f.sockets.at(-1);
    f.hooks.startNewChat();
    // The former socket cannot acknowledge after this view replaced it.
    oldSocket.onmessage({ data: JSON.stringify({ op: 'accepted', requestId: sent.requestId, mode: 'queue' }) });
    f.hooks.packet({ op: 'ready' });
    f.hooks.openSession(followId);
    f.hooks.packet({ op: 'snapshot', session: { id: followId, title: '대화', model: followModel, status: 'idle', revision: 0 },
      partial: null, runId: 'run-2', seq: 10, pending: [], held: null,
      messages: delivered ? [{ role: 'user', content: '빠르게 보낸 추가 질문', delivery: { id: sent.requestId, mode: 'queue' } }] : [] });
    assert.equal(f.node('queue').hidden, true, 'no stale sending row remains');
    assert.equal(f.node('prompt').value, delivered ? '' : '빠르게 보낸 추가 질문');
  }
});

// Aside's model change in a conversation.
const switchCatalog = [
  { provider: 'beside-chatgpt', id: 'sub-0', name: 'Subscription 0', thinkingLevels: ['low', 'medium', 'high'], images: true },
  { provider: 'openai', id: 'api-one', name: 'API One', keyEntered: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], images: true },
  { provider: 'anthropic', id: 'api-keyless', name: 'Keyless', keyEntered: false, thinkingLevels: ['off'] },
  { provider: 'beside-local', id: 'local-1', name: 'local-model', keyEntered: true, thinkingLevels: ['off'], images: false },
];
const switchId = '0123abcd-0000-4000-8000-00000000a0d1';
function opened(f, status = 'idle', { model = followModel, activeModel } = {}) {
  f.hooks.openSession(switchId);
  f.hooks.packet({ op: 'snapshot', session: { id: switchId, title: '대화', model, status, thinkingLevel: 'low', revision: 0 },
    messages: [{ role: 'user', content: '첫 질문' }], partial: null, runId: status === 'running' ? 'run-1' : null, seq: 0, pending: [], held: null,
    ...(activeModel ? { activeModel } : {}) });
}
const modelCommands = f => f.sockets.at(-1).sent.filter(message => message.type === 'model');
const settings = (session, extra = {}) => ({ op: 'event', runId: null, seq: 50 + (settings.seq = (settings.seq || 0) + 1), event: { type: 'settings', session, ...extra } });

test('model change: a conversation’s menu offers every model; a pick asks the service, and only the stored change moves this window and its next new chat', async () => {
  const f = fixture({ initialModels: switchCatalog }); await f.boot(); opened(f);
  assert.equal(f.node('model-label').textContent, 'Subscription 0');
  assert.deepEqual(options(f).map(o => [o.dataset.id, o.disabled, o.getAttribute('aria-checked')]),
    [['sub-0', false, 'true'], ['api-one', false, 'false'], ['local-1', false, 'false'], ['api-keyless', false, 'false']]);
  f.hooks.openLayer('model-picker'); option(f, 'openai', 'api-one').onclick();
  assert.equal(f.node('model-picker').open, false);
  const [sent] = modelCommands(f);
  assert.deepEqual({ ...sent, requestId: typeof sent.requestId }, { type: 'model', model: { provider: 'openai', id: 'api-one' }, requestId: 'string' });
  // Nothing changes until the service has stored it.
  assert.equal(f.node('model-label').textContent, 'Subscription 0'); assert.match(f.node('model-toggle').title, /바꾸는 중/);
  f.hooks.packet(settings({ id: switchId, model: { provider: 'openai', id: 'api-one' }, thinkingLevel: 'high', status: 'idle' }, { requestId: sent.requestId, omitted: { images: 1, reasoning: 2 } }));
  assert.equal(f.node('model-label').textContent, 'API One'); assert.equal(f.node('reasoning-label').textContent, '높음');
  assert.doesNotMatch(f.node('model-toggle').title, /바꾸는 중/);
  assert.match(f.node('status').textContent, /다음 질문부터 API One 모델로 이 대화를 이어가요/);
  assert.match(f.node('status').textContent, /이전 이미지 1개는 이 모델이 읽지 못해/); assert.match(f.node('status').textContent, /암호화된 추론 2건/);
  assert.deepEqual(plain(f.hooks.state().draftModel), { provider: 'openai', id: 'api-one' });
  // Another window's change shows here, and is not this window's next new chat.
  f.node('status').textContent = '';
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'idle' }));
  assert.equal(f.node('model-label').textContent, 'local-model'); assert.equal(f.node('reasoning-toggle').hidden, true);
  assert.equal(f.node('status').textContent, ''); assert.deepEqual(plain(f.hooks.state().draftModel), { provider: 'openai', id: 'api-one' });
  // Picking the model already in use asks nothing.
  option(f, 'beside-local', 'local-1').onclick(); assert.equal(modelCommands(f).length, 1);
  f.node('new').onclick(); f.hooks.packet({ op: 'ready' });
  assert.deepEqual(plain(f.hooks.selected()), { provider: 'openai', id: 'api-one' });
});

test('model change: a refusal keeps the model and says why; one the panel can tell is unusable is not sent; a late answer for another view is ignored', async () => {
  const f = fixture({ initialModels: switchCatalog }); await f.boot(); opened(f);
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet({ op: 'error', command: 'model', requestId: modelCommands(f)[0].requestId, code: 'pending_images', message: 'x' });
  assert.equal(f.node('model-label').textContent, 'Subscription 0'); assert.doesNotMatch(f.node('model-toggle').title, /바꾸는 중/);
  assert.match(f.node('status').textContent, /대기 중인 메시지의 이미지를 이 모델이 읽지 못해요.*대화 모델은 그대로예요/);
  option(f, 'openai', 'api-one').onclick();
  f.hooks.packet({ op: 'error', command: 'model', requestId: modelCommands(f)[1].requestId, code: 'context_too_large', message: 'x' });
  assert.match(f.node('status').textContent, /컨텍스트 한도보다 길어요.*요약해 줄인 뒤/);
  // A key the catalog says is missing is asked for here; nothing is sent.
  option(f, 'anthropic', 'api-keyless').onclick();
  assert.equal(modelCommands(f).length, 2); assert.match(f.node('status').textContent, /API 키를 넣은 뒤/);
  // The answer to a change asked in a conversation left before it came changes nothing on screen.
  option(f, 'openai', 'api-one').onclick();
  const late = modelCommands(f)[2].requestId;
  f.hooks.openSession('old-session');
  f.hooks.packet({ op: 'snapshot', session: { id: 'old-session', title: '다른 대화', model: { provider: 'openai', id: 'api-one' }, status: 'idle' }, messages: [], partial: null, runId: null, seq: 0 });
  f.node('status').textContent = '';
  f.hooks.packet({ op: 'error', command: 'model', requestId: late, code: 'model_unavailable', message: 'x' });
  assert.equal(f.node('status').textContent, ''); assert.equal(f.node('model-label').textContent, 'API One');
  // Without a connection nothing is sent.
  f.hooks.set({ connected: false }); option(f, 'beside-local', 'local-1').onclick();
  assert.match(f.node('status').textContent, /다시 연결된 뒤/);
});

test('model change: while a response runs the menu says it waits for the next request, and the stored change names the model the service says it started with', async () => {
  const f = fixture({ initialModels: switchCatalog }); await f.boot(); opened(f, 'running', { activeModel: followModel });
  assert.equal(f.node('model-picker-note').hidden, false); assert.match(f.node('model-picker-note').textContent, /진행 중인 응답은 Subscription 0 모델로 마치고/);
  option(f, 'openai', 'api-one').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'openai', id: 'api-one' }, thinkingLevel: 'high', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  assert.match(f.node('status').textContent, /다음 요청과 대기 메시지부터 API One 모델로 보내요\. 진행 중인 응답과 방향 전환 메시지는 Subscription 0 모델로 마쳐요/);
  // The model shown is the one the next request uses; a second change still names the running one.
  assert.equal(f.node('model-label').textContent, 'API One');
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(f)[1].requestId }));
  assert.match(f.node('status').textContent, /local-model 모델로 보내요\. 진행 중인 응답과 방향 전환 메시지는 Subscription 0 모델로 마쳐요/);
  assert.match(f.node('model-picker-note').textContent, /Subscription 0 모델로 마치고/);
  f.hooks.packet({ op: 'event', runId: 'run-1', seq: 90, event: { type: 'run_end', status: 'idle' } });
  assert.equal(f.node('model-picker-note').hidden, true);
  // A question sent now runs once the service starts it, and is named by its start event.
  typed(f, '다음 질문'); await f.node('composer').onsubmit({ preventDefault() {} });
  assert.match(f.node('model-picker-note').textContent, /진행 중인 응답은 응답을 시작한 모델로 마치고/);
  f.hooks.packet({ op: 'event', runId: 'run-2', seq: 91, event: { type: 'run_start', session: { id: switchId }, model: { provider: 'beside-local', id: 'local-1' } } });
  assert.match(f.node('model-picker-note').textContent, /진행 중인 응답은 local-model 모델로 마치고/);
  f.hooks.packet({ op: 'event', runId: 'run-2', seq: 92, event: { type: 'run_end', status: 'idle' } });
  f.hooks.packet({ op: 'event', runId: 'run-2', seq: 93, event: { type: 'compaction_start', model: { provider: 'beside-local', id: 'local-1' } } });
  option(f, 'openai', 'api-one').onclick();
  f.hooks.packet({ ...settings({ id: switchId, model: { provider: 'openai', id: 'api-one' }, thinkingLevel: 'high', status: 'idle' }, { requestId: modelCommands(f)[2].requestId }), seq: 94 });
  assert.match(f.node('status').textContent, /진행 중인 요약은 local-model 모델로 마치고, 다음 요청부터 API One 모델로 보내요/);
  // A window that opens a running conversation without the service naming its model names none.
  const other = fixture({ initialModels: switchCatalog }); await other.boot(); opened(other, 'running');
  assert.match(other.node('model-picker-note').textContent, /진행 중인 응답은 응답을 시작한 모델로 마치고/);
  option(other, 'openai', 'api-one').onclick();
  other.hooks.packet(settings({ id: switchId, model: { provider: 'openai', id: 'api-one' }, thinkingLevel: 'high', status: 'running' }, { requestId: modelCommands(other)[0].requestId }));
  assert.match(other.node('status').textContent, /진행 중인 응답과 방향 전환 메시지는 응답을 시작한 모델로 마쳐요/);
  assert.doesNotMatch(other.node('status').textContent, /Subscription 0 모델로 마쳐요/);
});

test('model change: an image goes with the model that reads it, the running one for a steer and the next one for the queue', async () => {
  const local = { provider: 'beside-local', id: 'local-1' }, image = (f, id) => {
    f.setUpload(async () => ({ ok: true, json: async () => ({ id, kind: 'image', name: 'shape.png', mimeType: 'image/png', size: 16 }) }));
    f.node('file-input').files = [{ name: 'shape.png', type: 'image/png', size: 16 }];
    f.node('file-input').onchange();
  };
  const chips = f => f.node('composer-attachments').children.filter(node => node.className === 'attachment-chip file-chip');
  // Running on a text-only model, the next one reads images: a steer is refused here, a queued message goes.
  const f = fixture({ initialModels: switchCatalog, defaults: { value: null, followUp: 'steer' } });
  await f.boot(); opened(f, 'running', { model: local, activeModel: local });
  option(f, 'beside-chatgpt', 'sub-0').onclick();
  f.hooks.packet(settings({ id: switchId, model: followModel, thinkingLevel: 'high', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  image(f, 'd'.repeat(32)); await tick(); await tick();
  typed(f, '이 이미지도 반영해 줘');
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(followUps(f).length, 0);
  assert.deepEqual([f.node('prompt').value, chips(f).length], ['이 이미지도 반영해 줘', 1]);
  assert.match(f.node('status').textContent, /진행 중인 응답의 모델은 이미지를 읽지 못해 방향 전환으로 보낼 수 없어요/);
  f.node('follow-up').value = 'queue'; f.node('follow-up').onchange();
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual([followUps(f).length, followUps(f)[0]?.type, followUps(f)[0]?.files], [1, 'queue', ['d'.repeat(32)]]);
  // The running model not named: the service decides, and its refusal brings the message back.
  const g = fixture({ initialModels: switchCatalog, defaults: { value: null, followUp: 'steer' } });
  await g.boot(); opened(g, 'running', { model: local });
  option(g, 'beside-chatgpt', 'sub-0').onclick();
  g.hooks.packet(settings({ id: switchId, model: followModel, thinkingLevel: 'high', status: 'running' }, { requestId: modelCommands(g)[0].requestId }));
  image(g, 'e'.repeat(32)); await tick(); await tick();
  typed(g, '이 이미지도 반영해 줘');
  await g.node('composer').onsubmit({ preventDefault() {} });
  const [sent] = followUps(g);
  assert.deepEqual([followUps(g).length, sent.type, sent.files, g.node('prompt').value], [1, 'steer', ['e'.repeat(32)], '']);
  g.hooks.packet({ op: 'error', command: 'steer', requestId: sent.requestId, code: 'images_unsupported', message: 'x' });
  assert.deepEqual([g.node('prompt').value, chips(g).length], ['이 이미지도 반영해 줘', 1]);
  assert.match(g.node('status').textContent, /진행 중인 응답의 모델은 이미지를 읽지 못해 방향 전환으로 보낼 수 없어요/);
  // A queued image turned into a steer is refused the same way, and stays queued.
  g.hooks.packet({ op: 'error', command: 'pending', action: 'steer', id: 'queued-image-1', code: 'images_unsupported', message: 'x' });
  assert.match(g.node('status').textContent, /진행 중인 응답의 모델은 이미지를 읽지 못해 방향 전환으로 바꾸지 못했어요\. 대기열에 그대로 있어요/);
  // Running on a vision model, the next one is text-only: a queued image is refused here.
  const h = fixture({ initialModels: switchCatalog }); await h.boot(); opened(h, 'running', { activeModel: followModel });
  option(h, 'beside-local', 'local-1').onclick();
  h.hooks.packet(settings({ id: switchId, model: local, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(h)[0].requestId }));
  image(h, 'f'.repeat(32)); await tick(); await tick();
  typed(h, '다음 질문에 이 이미지를 봐 줘');
  await h.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual([followUps(h).length, h.node('prompt').value, chips(h).length], [0, '다음 질문에 이 이미지를 봐 줘', 1]);
  assert.equal(h.node('status').textContent, FILE_ERRORS.images_unsupported);
});

test('model change review: repeated changes during one response never name the next model as its running model', async () => {
  const f = fixture({ initialModels: switchCatalog }); await f.boot(); opened(f, 'running');
  option(f, 'openai', 'api-one').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'openai', id: 'api-one' }, thinkingLevel: 'high', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(f)[1].requestId }));
  assert.match(f.node('status').textContent, /다음 요청과 대기 메시지부터 local-model 모델로/);
  assert.doesNotMatch(f.node('status').textContent, /진행 중인 응답과 방향 전환 메시지는 API One 모델로/);
});

test('model change review: an image steers the running vision model even after the next model becomes text-only', async () => {
  const f = fixture({ initialModels: switchCatalog, defaults: { value: null, followUp: 'steer' } });
  await f.boot(); opened(f, 'running');
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  f.setUpload(async () => ({ ok: true, json: async () => ({ id: 'c'.repeat(32), kind: 'image', name: 'shape.png', mimeType: 'image/png', size: 16 }) }));
  f.node('file-input').files = [{ name: 'shape.png', type: 'image/png', size: 16 }];
  f.node('file-input').onchange(); await tick(); await tick();
  typed(f, '이 이미지도 반영해 줘');
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(followUps(f).length, 1);
  assert.deepEqual([followUps(f)[0].type, followUps(f)[0].files], ['steer', ['c'.repeat(32)]]);
});

test('model change review: losing the next model connection does not block steering the still-running model', async () => {
  const f = fixture({ initialModels: switchCatalog, defaults: { value: null, followUp: 'steer' } });
  await f.boot(); opened(f, 'running');
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  f.setModels(switchCatalog.filter(model => model.id !== 'local-1')); await f.hooks.reloadModels();
  typed(f, '기존 응답의 마지막에 확인이라고 써 줘');
  assert.equal(f.node('send').disabled, false);
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.equal(followUps(f).at(-1)?.type, 'steer');
});

test('model change: a queued message waits on the next model being usable; a steer does not', async () => {
  const f = fixture({ initialModels: switchCatalog }); await f.boot(); opened(f, 'running', { activeModel: followModel });
  option(f, 'beside-local', 'local-1').onclick();
  f.hooks.packet(settings({ id: switchId, model: { provider: 'beside-local', id: 'local-1' }, thinkingLevel: 'off', status: 'running' }, { requestId: modelCommands(f)[0].requestId }));
  f.setModels(switchCatalog.filter(model => model.id !== 'local-1')); await f.hooks.reloadModels();
  typed(f, '다음 모델에 보낼 질문');
  assert.equal(f.node('send').disabled, true);
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual([followUps(f).length, f.node('prompt').value], [0, '다음 모델에 보낼 질문']);
  f.node('follow-up').value = 'steer'; f.node('follow-up').onchange();
  assert.equal(f.node('send').disabled, false);
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual(followUps(f).map(message => message.type), ['steer']);
});

test('automatic compaction: shown inside the running response as Aside does; a steer still joins it, and a summary that fails says what was and was not sent', async () => {
  const f = fixture(); await f.boot();
  const list = [{ role: 'user', content: '첫 질문' }, { role: 'assistant', content: [{ type: 'text', text: '첫 답변' }], stopReason: 'stop' },
    { role: 'user', content: '둘째 질문' }];
  running(f, { messages: list });
  const pendingRows = () => f.node('messages').children.filter(node => node.className.startsWith('pending'));
  const event = (seq, body, runId = 'run-1') => f.hooks.packet({ op: 'event', runId, seq, event: body });
  event(1, { type: 'auto_compaction_start', model: followModel });
  assert.equal(f.node('status').textContent, '대화가 길어 자동으로 요약하는 중');
  assert.deepEqual(pendingRows().map(node => [node.className, node.children[0].textContent]), [['pending compaction-pending', '대화가 길어 자동으로 요약하는 중']]);
  assert.equal(f.node('stop').hidden, false);
  // Still the running response: a steer is sent to it, not refused as during /compact.
  f.node('follow-up').value = 'steer'; f.node('follow-up').onchange();
  typed(f, '짧게 답해 줘');
  await f.node('composer').onsubmit({ preventDefault() {} });
  assert.deepEqual([followUps(f).at(-1).type, followUps(f).at(-1).text], ['steer', '짧게 답해 줘']);
  const record = { role: 'compaction', summary: '## Goal\n- 핵심 사실', firstKept: 2, tokensBefore: 5000, tokensAfter: 900, auto: true, timestamp: 9 };
  event(2, { type: 'compacted', message: record, index: 3 });
  event(3, { type: 'auto_compaction_end', ok: true });
  assert.equal(f.node('status').textContent, '대화를 자동으로 요약했어요. 이어서 답하는 중');
  const row = f.node('messages').children.find(node => node.className === 'compaction-row');
  assert.equal(row.children[0].children[0].textContent, '대화를 자동으로 요약했어요 · 약 5,000 → 900 토큰(추정)');
  assert.match(row.children[0].children[1].textContent, /한 번에 받을 수 있는 길이에 가까워져 자동으로 요약했어요/);
  assert.deepEqual(f.node('messages').children.filter(node => node.dataset?.context === 'summarized').length, 2);
  assert.deepEqual(pendingRows().map(node => node.children[0].textContent), ['생각하는 중']);
  event(4, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '둘째 답변' }], stopReason: 'stop' } });
  event(5, { type: 'run_end', status: 'idle' });
  assert.equal(f.node('status').textContent, '');
  // A summary that fails: Aside's "Compaction failed" row, then the answer row and status say nothing was sent.
  event(6, { type: 'run_start', session: { id: followId, status: 'running', model: followModel }, model: followModel }, 'run-2');
  event(7, { type: 'message_end', message: { role: 'user', content: '셋째 질문' } }, 'run-2');
  event(8, { type: 'auto_compaction_start', model: followModel }, 'run-2');
  event(9, { type: 'auto_compaction_end', ok: false, code: 'summary_failed' }, 'run-2');
  const failed = () => f.node('messages').children.filter(node => node.className === 'compaction-row compaction-failed');
  assert.deepEqual(failed().map(node => node.textContent), ['자동 요약에 실패했어요']);
  // Before the response's first request: the question was not sent, and trying again is safe.
  const stopped = contextFull => ({ role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'error', errorCode: 'context_full', errorMessage: 'x', contextFull });
  event(10, { type: 'message_end', message: stopped({ reason: 'summary_failed', afterSteps: false }) }, 'run-2');
  event(11, { type: 'run_end', status: 'errored' }, 'run-2');
  const before = '대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 자동 요약을 만들지 못해 이 질문을 모델에 보내지 않았어요. 대화와 질문은 그대로 남아 있어요. 다시 보내면 요약을 다시 시도해요.';
  assert.equal(f.node('status').textContent, before);
  const lastAnswer = () => f.node('messages').children.findLast(node => node.className?.includes('assistant'));
  assert.ok(lastAnswer().textContent.includes(before));
  assert.ok(!JSON.stringify(lastAnswer().textContent).includes('연결 설정'));
  // After earlier requests of the response ran tools: only the next step stopped, what
  // it did stays, and sending the same question again is not what the user is told to do.
  event(12, { type: 'run_start', session: { id: followId, status: 'running', model: followModel }, model: followModel }, 'run-4');
  event(13, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'read_current_page', arguments: {} }], stopReason: 'toolUse' } }, 'run-4');
  event(14, { type: 'message_end', message: { role: 'toolResult', toolCallId: 'c', toolName: 'read_current_page', content: [{ type: 'text', text: '{}' }] } }, 'run-4');
  event(15, { type: 'auto_compaction_start', model: followModel }, 'run-4');
  event(16, { type: 'auto_compaction_end', ok: false, code: 'summary_failed' }, 'run-4');
  event(17, { type: 'message_end', message: stopped({ reason: 'summary_failed', afterSteps: true }) }, 'run-4');
  event(18, { type: 'run_end', status: 'errored' }, 'run-4');
  const after = f.node('status').textContent;
  assert.ok(after.startsWith('대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 자동 요약을 만들지 못해 다음 단계를 모델에 보내지 않고 멈췄어요. ' +
    '이번 응답에서 앞서 받은 답변과 실행한 도구 결과는 위에 그대로 남아 있어요. 같은 질문을 다시 보내면 이미 한 작업을 되풀이할 수 있으니, 이어서 할 일만 요청해 주세요.'), after);
  assert.ok(!after.includes('이 질문을 모델에 보내지 않았어요') && !after.includes('다시 보내면 요약을 다시 시도해요'));
  assert.ok(lastAnswer().textContent.includes(after) && !lastAnswer().textContent.includes('연결 설정'));
  // A question too large by itself: shortening it, not resending it, is what helps. A stored
  // record shows the same in a window opened later; an unknown reason gets the general text.
  const stored = messages => { f.hooks.openSession(followId); f.hooks.packet({ op: 'snapshot', session: { id: followId, title: '대화', model: followModel, status: 'errored', revision: 0 },
    messages, partial: null, runId: null, seq: 0, pending: [], held: null }); };
  stored([...list, stopped({ reason: 'still_too_large', afterSteps: false })]);
  assert.ok(lastAnswer().textContent.includes('앞부분을 요약해도 모델이 한 번에 받을 수 있는 길이를 넘어 이 질문을 모델에 보내지 않았어요. 대화와 질문은 그대로 남아 있어요. 질문이나 첨부를 줄이거나 새 대화에서 이어가 주세요.'));
  stored([...list, stopped({ reason: 'constructor', afterSteps: 'yes' })]);
  assert.ok(lastAnswer().textContent.includes('대화가 모델이 한 번에 받을 수 있는 길이에 가까운데 자동 요약으로 줄이지 못해 이 질문을 모델에 보내지 않았어요.'));
  running(f, { messages: list });
  // The next response starts without it; stopping one mid-summary is a plain stop.
  event(20, { type: 'run_start', session: { id: followId, status: 'running', model: followModel }, model: followModel }, 'run-3');
  assert.equal(failed().length, 0);
  event(21, { type: 'auto_compaction_start', model: followModel }, 'run-3');
  f.node('prompt').value = ''; f.node('prompt').oninput(); f.node('stop').onclick();
  assert.equal(f.sockets.at(-1).sent.at(-1).type, 'interrupt');
  event(22, { type: 'interrupting' }, 'run-3');
  assert.deepEqual(pendingRows().map(node => node.children[0].textContent), ['중단하는 중']);
  event(23, { type: 'auto_compaction_end', ok: false, code: 'cancelled' }, 'run-3');
  event(24, { type: 'run_end', status: 'interrupted' }, 'run-3');
  assert.deepEqual([failed().length, f.node('status').textContent], [0, '응답을 중단했어요.']);
  // A window opening while it runs shows it.
  running(f, { messages: list, autoCompacting: true });
  assert.equal(f.node('status').textContent, '대화가 길어 자동으로 요약하는 중');
  assert.deepEqual(pendingRows().map(node => node.children[0].textContent), ['대화가 길어 자동으로 요약하는 중']);
});

const descendants = (node, found = []) => { if (node && typeof node === 'object') { found.push(node); for (const child of node.children || []) descendants(child, found); } return found; };
const within = (root, check) => descendants(root).filter(node => node !== root && check(node));
const result = (id, title, matches, extra = {}) => ({ id, title, model: { provider: 'openai', id: 'api-two' }, parent: null, updatedAt: 1, titleMatch: null, count: matches.length, matches, ...extra });

test('hub search filters the listed titles at once, then shows the service’s results whose excerpts open their exact message', async () => {
  const f = fixture({ sessions: [{ id: 'old-session', title: 'Synthetic history', updatedAt: 2 }, { id: 'body-session', title: '본문 대화', updatedAt: 1 }] });
  await f.boot();
  const target = { role: 'assistant', content: [{ type: 'text', text: '앞 내용 SEARCH_TARGET 뒤 내용' }], stopReason: 'stop', timestamp: 7 };
  const history = [{ role: 'user', content: '첫 질문', timestamp: 6 }, target, { role: 'user', content: '나중 질문', timestamp: 8 },
    { role: 'assistant', content: [{ type: 'text', text: '나중 답변' }], stopReason: 'stop', timestamp: 9 }];
  const found = result('body-session', '본문 대화', [{ index: 1, role: 'assistant', key: messageKey(target), before: '…앞 내용 ', match: 'SEARCH_TARGET', after: ' 뒤 내용' }], { count: 4 });
  const titled = result('old-session', 'Synthetic history', [], { titleMatch: { before: 'Synthetic ', match: 'history', after: '' }, preview: '마지막 답변' });
  f.setSearch(async () => ({ items: [titled, found], next: null }));
  f.hooks.handleShellCommand({ type: 'history' }); await tick(); f.hooks.packet({ op: 'ready' });
  const input = f.node('hub-search'), cards = () => f.node('hub-cards').children, searches = () => f.requests.filter(r => r.path === 'search');
  // At once, the listed titles as before; the service is asked after the pause.
  input.value = '본문'; input.oninput({});
  assert.deepEqual(cards().map(card => [card.className, card.textContent.startsWith('본문 대화')]), [['conversation-card', true]]);
  input.value = 'search_target'; input.oninput({});
  assert.equal(cards().length, 0);
  assert.deepEqual([f.node('hub-empty').hidden, f.node('hub-empty').textContent], [false, '검색하는 중…']);
  assert.equal(searches().length, 0);
  f.flushTimers(); await tick();
  assert.deepEqual(searches().map(r => plain(r.query)), [{ q: 'search_target', order: 'desc' }]);
  assert.equal(f.node('hub-empty').hidden, true);
  const [titleCard, bodyCard] = cards();
  assert.equal(bodyCard.className, 'conversation-card search-result');
  assert.deepEqual(within(titleCard, n => n.tagName === 'mark').map(n => n.textContent), ['history']);
  assert.equal(within(titleCard, n => n.tagName === 'p')[0].textContent, '마지막 답변');
  const [match] = within(bodyCard, n => n.className === 'search-match');
  assert.equal(match.textContent, '답변…앞 내용 SEARCH_TARGET 뒤 내용');
  assert.deepEqual(within(match, n => n.tagName === 'mark').map(n => n.textContent), ['SEARCH_TARGET']);
  assert.equal(within(bodyCard, n => n.className === 'search-count')[0].textContent, '일치하는 메시지 4개 중 최근 1개');
  // The excerpt opens the conversation at that message, marked and brought into view.
  match.onclick();
  assert.deepEqual(f.sockets.at(-1).sent.at(-1), { type: 'subscribe', sessionId: 'body-session' });
  const snapshot = list => f.hooks.packet({ op: 'snapshot', session: { id: 'body-session', title: '본문 대화', model: { provider: 'openai', id: 'api-two' }, status: 'idle', revision: 1 },
    messages: list, partial: null, runId: null, seq: 0 });
  snapshot(plain(history));
  const marked = within(f.node('messages'), n => n.dataset?.found === 'true');
  assert.equal(marked.length, 1);
  assert.equal(marked[0].className, 'message assistant');
  assert.match(marked[0].textContent, /앞 내용 SEARCH_TARGET 뒤 내용/);
  assert.deepEqual(plain(marked[0].scrolledInto), { block: 'center' });
  assert.equal(f.context.document.documentElement.dataset.view, 'chat');
  assert.equal(f.node('status').textContent, '');
  // Changed since the search (an edit replaced it): nothing is marked, nothing
  // else is shown as the match, and the results are searched again.
  match.onclick();
  snapshot(plain([history[0], { ...target, content: [{ type: 'text', text: '고친 뒤의 다른 답변' }], timestamp: 11 }]));
  assert.deepEqual(within(f.node('messages'), n => n.dataset?.found === 'true'), []);
  assert.ok(!within(f.node('messages'), n => n.scrolledInto).length);
  assert.equal(f.node('status').textContent, '검색한 뒤 이 메시지가 바뀌어서 대화만 열었어요. 검색 결과를 새로 고쳤어요.');
  f.flushTimers(); await tick();
  assert.equal(searches().length, 2);
  // Gone altogether: the same.
  match.onclick(); snapshot(plain([history[0]]));
  assert.deepEqual(within(f.node('messages'), n => n.dataset?.found === 'true'), []);
  assert.match(f.node('status').textContent, /검색한 뒤 이 메시지가 바뀌어서/);
  // The title opens the conversation as usual; an ordinary open marks nothing.
  within(bodyCard, n => n.className === 'search-title')[0].onclick(); snapshot(plain(history));
  assert.deepEqual(within(f.node('messages'), n => n.dataset?.found === 'true'), []);
  assert.equal(f.node('status').textContent, '');
});

test('hub search: composing a word cancels the search pending from earlier typing; nothing runs while composing; the composed word is searched, as in Aside', async () => {
  const f = fixture({ sessions: [{ id: 'old-session', title: 'Synthetic history', updatedAt: 2 }, { id: 'prefix-session', title: 'prefix 대화', updatedAt: 1 }] });
  await f.boot();
  for (const value of ['recent', 'oldest']) { const option = new f.Node('option'); option.value = value; f.node('hub-sort').append(option); }
  f.setSearch(async query => ({ items: [], next: query.after ? null : '5:00000000-0000-4000-8000-000000000001' }));
  f.hooks.handleShellCommand({ type: 'history' }); await tick(); f.hooks.packet({ op: 'ready' });
  const input = f.node('hub-search'), searches = () => f.requests.filter(r => r.path === 'search').map(r => plain(r.query));
  const titles = () => f.node('hub-cards').children.map(card => card.dataset.sessionId);
  // Typed, then composition starts before the pause ends: nothing is searched.
  input.value = 'prefix '; input.oninput({ isComposing: false });
  assert.deepEqual(f.delays(), [300]);
  input.emit('compositionstart');
  assert.deepEqual(f.delays(), []);
  input.value = 'prefix ㅎ'; input.oninput({ isComposing: true });
  assert.deepEqual(f.delays(), []);
  // The listed titles are still filtered at once.
  assert.deepEqual(titles(), []);
  f.flushTimers(); await tick();
  assert.deepEqual(searches(), []);
  // Nor by a refresh of the hub, a new order or a further page while composing.
  f.hooks.handleShellCommand({ type: 'history' }); await tick();
  f.node('hub-sort').value = 'oldest'; f.node('hub-sort').onchange();
  f.flushTimers(); await tick();
  assert.deepEqual(searches(), []);
  // Composed: exactly the final word, after the same pause, in the order now chosen.
  input.value = 'prefix 하'; input.emit('compositionend');
  assert.deepEqual(f.delays(), [300]);
  f.flushTimers(); await tick();
  assert.deepEqual(searches(), [{ q: 'prefix 하', order: 'asc' }]);
  // A page is not read on while a word is composed, even one that leaves the box as it was.
  input.emit('compositionstart');
  f.node('hub-cards').children.find(card => card.className === 'hub-more').onclick(); await tick();
  assert.equal(searches().length, 1);
  input.emit('compositionend'); f.flushTimers(); await tick();
  assert.equal(searches().length, 2);
  // Cleared while composing: every title at once, and nothing searched then or after.
  input.emit('compositionstart');
  input.value = ''; input.oninput({ isComposing: true });
  assert.deepEqual(titles(), ['prefix-session', 'old-session']);
  f.flushTimers(); input.emit('compositionend'); f.flushTimers(); await tick();
  assert.equal(searches().length, 2);
  assert.deepEqual([titles(), f.node('hub-empty').hidden], [['prefix-session', 'old-session'], true]);
  // Leaving the box searches what is typed at once; with nothing pending, nothing.
  input.value = 'blurred'; input.oninput({});
  input.emit('blur');
  assert.deepEqual(f.delays(), [0]);
  f.flushTimers(); await tick();
  assert.deepEqual(searches().at(-1), { q: 'blurred', order: 'asc' });
  input.emit('blur');
  assert.deepEqual(f.delays(), []);
  // Typing that is not composing means any composition is over, even one whose end was not seen.
  input.emit('compositionstart');
  input.value = 'recovered'; input.oninput({ isComposing: false });
  f.flushTimers(); await tick();
  assert.deepEqual(searches().at(-1), { q: 'recovered', order: 'asc' });
});

test('hub search waits for composition, drops an older query’s answer, pages on in order, refreshes in place, and keeps the titles when it fails', async () => {
  const f = fixture({ sessions: [{ id: 'old-session', title: 'Synthetic history', updatedAt: 1 }] });
  await f.boot();
  for (const value of ['recent', 'oldest']) { const option = new f.Node('option'); option.value = value; f.node('hub-sort').append(option); }
  const pending = [];
  f.setSearch(query => { const answer = deferred(); pending.push({ query, ...answer }); return answer.promise; });
  f.hooks.handleShellCommand({ type: 'history' }); await tick(); f.hooks.packet({ op: 'ready' });
  const input = f.node('hub-search'), cards = () => f.node('hub-cards').children, searches = () => f.requests.filter(r => r.path === 'search');
  const hit = id => result(id, id, [{ index: 0, role: 'user', key: 'k', before: '', match: '표식', after: '' }]);
  // A Korean word is searched once composed.
  input.value = 'ㅍ'; input.oninput({ isComposing: true }); f.flushTimers();
  assert.equal(pending.length, 0);
  input.value = '표식'; input.emit('compositionend'); f.flushTimers();
  assert.deepEqual(plain(pending.map(p => p.query)), [{ q: '표식', order: 'desc' }]);
  // A newer query stops the older one; the older answer, arriving late, is dropped.
  input.value = '표식 둘'; input.oninput({}); f.flushTimers();
  assert.equal(searches()[0].signal.aborted, true);
  pending[1].resolve({ items: [hit('newer')], next: '5:00000000-0000-4000-8000-000000000001' }); await tick();
  pending[0].resolve({ items: [hit('older')], next: null }); await tick();
  assert.deepEqual(cards().filter(card => card.dataset.sessionId).map(card => card.dataset.sessionId), ['newer']);
  // The next page goes on from where this one ended; a conversation is listed once.
  const more = cards().find(card => card.className === 'hub-more');
  assert.equal(more.textContent, '더 찾기');
  more.onclick(); await tick();
  assert.deepEqual(plain(pending[2].query), { q: '표식 둘', order: 'desc', after: '5:00000000-0000-4000-8000-000000000001' });
  pending[2].resolve({ items: [hit('newer'), hit('third')], next: null }); await tick();
  assert.deepEqual(cards().map(card => card.dataset.sessionId), ['newer', 'third']);
  // Shown again, the hub searches again; the earlier results stay until the new ones arrive.
  f.hooks.handleShellCommand({ type: 'history' }); await tick(); f.flushTimers();
  assert.deepEqual([plain(pending[3].query), cards().map(card => card.dataset.sessionId)], [{ q: '표식 둘', order: 'desc' }, ['newer', 'third']]);
  pending[3].resolve({ items: [hit('fourth')], next: null }); await tick();
  assert.deepEqual(cards().map(card => card.dataset.sessionId), ['fourth']);
  // The hub's order is the search's.
  f.node('hub-sort').value = 'oldest'; f.node('hub-sort').onchange(); f.flushTimers();
  assert.equal(pending[4].query.order, 'asc');
  pending[4].resolve({ items: [], next: null }); await tick();
  assert.deepEqual([cards().length, f.node('hub-empty').hidden, f.node('hub-empty').textContent], [0, false, '검색 결과가 없어요.']);
  // Refused or failed: the titles listed here stay, with the reason.
  input.value = 'synthetic'; input.oninput({}); f.flushTimers();
  pending[5].resolve({ fail: 'search_too_long' }); await tick();
  assert.deepEqual(cards().map(card => card.dataset.sessionId), ['old-session']);
  assert.deepEqual([f.node('hub-empty').hidden, f.node('hub-empty').textContent], [false, '검색어는 200자까지 쓸 수 있어요.']);
  input.value = 'synthetic 2'; input.oninput({}); f.flushTimers();
  pending[6].resolve({ fail: 'request_failed' }); await tick();
  assert.equal(f.node('hub-empty').textContent, '검색하지 못했어요. 잠시 후 다시 시도해 주세요.');
  // Cleared: the whole list again, and nothing is left searching.
  input.value = 'x'; input.oninput({}); f.flushTimers();
  input.value = ''; input.oninput({}); f.flushTimers();
  assert.equal(searches().at(-1).signal.aborted, true);
  assert.deepEqual([cards().map(card => card.dataset.sessionId), f.node('hub-empty').hidden], [['old-session'], true]);
  assert.equal(pending.length, 8);
});

test('a keyless local server is selectable without pretending to have an API key', async () => {
  const f = fixture({ initialAuth: auth(), initialModels: [
    { provider: 'openai', id: 'first', keyEntered: false },
    { provider: 'beside-local', id: 'local', name: 'Local', keyEntered: false, thinkingLevels: ['off'] },
  ] });
  await f.boot();
  assert.equal(f.hooks.selected().id, 'local');
  assert.equal(f.node('connection-notice').hidden, true);
  assert.match(option(f, 'beside-local', 'local').textContent, /키 없이 연결/);
  f.node('prompt').value = 'hello'; f.node('prompt').oninput();
  assert.equal(f.node('send').disabled, false);
});

test('local model settings validate caps before submission and keep explicit zero pricing', async () => {
  const f = fixture(); await f.boot();
  f.node('local-url').value = 'https://example.invalid/v1'; f.node('local-model').value = 'm';
  f.node('local-context').value = '8000'; f.node('local-output').value = '8001';
  const submit = () => f.node('local-form').onsubmit({ preventDefault() {} });
  await submit();
  assert.match(f.node('local-note').textContent, /컨텍스트/);
  assert.equal(f.requests.some(r => r.path === 'connections' && r.data), false);
  f.node('local-context').value = '100000';
  f.node('local-images').checked = true; f.node('local-tools').checked = false;
  f.node('local-high').checked = true;
  f.node('local-input-price').value = '0'; f.node('local-output-price').value = '0.2';
  await submit();
  assert.deepEqual(f.requests.find(r => r.path === 'connections' && r.data).data.options,
    { contextWindow: 100000, maxTokens: 8001, images: true, tools: false, effort: ['high'], cost: { input: 0, output: 0.2 } });
});

test('editing an existing local model submits capabilities only and leaves endpoint, name and key intact', async () => {
  const f = fixture(); await f.boot();
  f.hooks.editLocal({ id: 'local-1', baseUrl: 'http://127.0.0.1:9/v1', modelId: 'm', keyEntered: true,
    options: { contextWindow: 64000, maxTokens: 5000, tools: false, images: true, effort: ['low', 'high'] } });
  for (const name of ['local-url', 'local-model', 'local-key']) assert.equal(f.node(name).disabled, true);
  assert.equal(f.node('local-key').value, '');
  assert.equal(f.node('local-tools').checked, false);
  assert.equal(f.node('local-low').checked, true);
  f.node('local-context').value = '';
  await f.node('local-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(f.requests.find(r => r.path === 'connections' && r.data).data, {
    configure: 'local-1', options: { maxTokens: 5000, tools: false, images: true, effort: ['low', 'high'] },
  });
  assert.equal(f.node('local-key').disabled, false);
});
