// App-owned control broker: lives inside the conversation service process for
// the lifetime of one browser instance and listens on a Unix socket under the
// per-user control directory. It is not a daemon, binds no network port and
// never accepts the panel's token; external clients authenticate with the
// per-boot credential in the instance's 0600 record.
import { createServer, createConnection } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { ControlError, EVENT_LIMITS, EVENT_TOPICS, FrameReader, NONCE, OPERATION_LIMITS, PROFILE_ID, PROTOCOL, PROTOCOL_VERSION, REQUEST_ID, SUPPORTED_VERSIONS,
  cursorOf, encode, errorBody, parseCursor, parseOperationId, proof, requestHash, sameProof } from './protocol.mjs';
import { EVENT_DATA, METHODS, PAGE_WAIT, capabilities, checkParams, eventTopic, resolveMethod, schema, validate } from './registry.mjs';
import { RECORD_SCHEMA, controlDirectory, locationDigest, prepareDirectory, readRecords, recordPath, socketPath, writeRecord } from './discovery.mjs';

export { locationDigest };
import { EventLog } from './events.mjs';
import { Operations, isFinal } from './operations.mjs';
import { AI_READ_COMMANDS, AI_READ_LIMITS } from './ai-read-contract.mjs';
import { AI_TASK_COMMANDS } from './ai-task-contract.mjs';
import { AI_WRITE_COMMANDS } from './ai-write-contract.mjs';
import { SETTINGS_COMMANDS, SETTINGS_TIMEOUT } from './settings-contract.mjs';

const AI_READ_METHODS = new Set(AI_READ_COMMANDS.map(({ method }) => method));
const AI_WRITE_METHODS = new Set(AI_WRITE_COMMANDS.map(({ method }) => method));
const AI_TASK_METHODS = new Set(AI_TASK_COMMANDS.map(({ method }) => method));
const SETTINGS_METHODS = new Set(Object.keys(SETTINGS_COMMANDS).map(action => `settings.${action}`));

const LIMITS = { clients: 32, perClient: 16, inflight: 64, handshake: 5000, idle: 60000, deadline: 15000, remembered: 512, remember: 10 * 60000, heal: 30000,
  events: EVENT_LIMITS.events, eventAge: EVENT_LIMITS.age, pendingBytes: EVENT_LIMITS.pendingBytes,
  subscriptions: EVENT_LIMITS.subscriptions, subscriptionsPerClient: EVENT_LIMITS.subscriptionsPerClient, endFlush: 500,
  operations: OPERATION_LIMITS.kept, operationAge: OPERATION_LIMITS.age };
// What may still be asked while the app is stopping: reads of its state.
const WHILE_STOPPING = new Set(['app.status', 'operations.list', 'operations.inspect']);
// Answers of a command with an effect that mean it never reached anything that
// acts: the app was stopping, or the browser could not be asked yet or at all
// (ready() and quit() refuse before sending; a request that may have been
// sent is outcome_unknown instead), or too many requests were waiting.
const UNSENT = new Set(['app_stopping', 'service_starting', 'browser_unavailable', 'busy']);

// Stable profile identity: the browser parent's per-profile id when given,
// otherwise a digest of this profile's data directory.
export function profileIdentity(env = process.env, dataDirectory = env.BESIDE_DATA_DIR) {
  if (PROFILE_ID.test(env.BESIDE_PROFILE_ID || '')) return { id: env.BESIDE_PROFILE_ID, idSource: 'profile' };
  let path = dataDirectory;
  try { path = realpathSync(dataDirectory); } catch { /* digest the given path */ }
  return { id: createHash('sha256').update('beside-profile ' + path).digest('hex').slice(0, 32), idSource: 'data-path' };
}

function connectable(path, timeout = 500) {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const done = value => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done(true), timeout);
    socket.once('connect', () => done(true));
    socket.once('error', error => done(!['ECONNREFUSED', 'ENOENT'].includes(error.code)));
  });
}

const unlinkIf = (path, kind) => {
  try { const stat = lstatSync(path); if (kind === 'socket' ? stat.isSocket() : stat.isFile()) unlinkSync(path); } catch { /* already gone */ }
};

// Records of instances that crashed: their socket refuses connections. Only
// this directory's own record/socket pairs are touched.
async function removeStale(directory, own) {
  const { records } = readRecords(directory);
  for (const record of records) {
    if (record.instanceId === own || (record.socketPresent && await connectable(record.socket))) continue;
    unlinkIf(record.socket, 'socket');
    unlinkIf(recordPath(directory, record.instanceId), 'file');
  }
}

// instance: { browserPid, launchId } of this boot (the parent's pid, the id of
// the `app start` call that launched it). profile.location and
// app.installation are locationDigest() values.
export async function startControlBroker({ directory = controlDirectory(), profile, app = {}, instance: boot = {}, browser, aiRead, aiWrite, aiTask, health = () => ({ state: 'ready' }), limits = {} }) {
  const limit = { ...LIMITS, ...limits };
  prepareDirectory(directory);
  const instanceId = randomBytes(12).toString('hex');
  const credential = randomBytes(32).toString('hex');
  const socket = socketPath(directory, instanceId);
  const startedAt = new Date().toISOString();
  const clients = new Set();
  // Every accepted socket, including ones refused before the handshake, so
  // close() never waits for a peer that keeps its side open.
  const sockets = new Set();
  const remembered = new Map();
  // Event subscriptions of all clients. Events go to an in-memory log first,
  // so a subscriber that reconnects continues after its cursor.
  const subscriptions = new Set();
  const log = new EventLog(instanceId, { events: limit.events, age: limit.eventAge });
  let server = null, socketInode = null, stopping = false, closed = false, profileName = null, healTimer = null, healing = null;
  let lastApp = null, watching = false;
  // Long-running operations; each change is an operation.changed event.
  const operations = new Operations(instanceId, { kept: limit.operations, age: limit.operationAge,
    onChange: operation => publish('operation.changed', { operation }) });
  await removeStale(directory, instanceId).catch(() => {});

  const record = { schema: RECORD_SCHEMA, protocol: PROTOCOL, supportedVersions: [...SUPPORTED_VERSIONS], instanceId,
    profileId: profile.id, pid: process.pid, socket, credential, startedAt };

  async function browserState(signal) {
    const state = browser.state();
    if (state !== 'ready') return state;
    try { profileName = (await browser.identity(signal)).profileName ?? profileName; return 'ready'; }
    catch (error) { if (error.code === 'cancelled') throw error; return 'unavailable'; }
  }
  const conversation = () => {
    if (stopping) return { state: 'stopping' };
    const value = health() || { state: 'ready' };
    return { state: value.state, ...(typeof value.code === 'string' ? { code: value.code } : {}) };
  };
  function appState(browserValue = browser.state()) {
    const conversationValue = conversation();
    const state = stopping ? 'stopping' : conversationValue.state === 'starting' || browserValue === 'starting' ? 'starting'
      : conversationValue.state === 'failed' || browserValue === 'unavailable' ? 'degraded' : 'ready';
    return { state, services: { control: stopping ? 'stopping' : 'ready', browser: browserValue, conversation: conversationValue } };
  }
  const handlers = {
    'page.dialog':async(signal,params,{deadline})=>({instanceId,...await ready().pageDialog(params,{signal,deadline})}),
    ...Object.fromEntries(['ui.panel','ui.conversation','page.reader','page.translate','site-data.list','site-data.clear'].map(name=>[name,async(signal,params,{deadline})=>({instanceId,...await ready().batchControl(name,params,{signal,deadline})})])),
    ...Object.fromEntries(['get', 'set'].map(action => [`network.${action}`, async (signal, params, { deadline }) => ({ instanceId, ...await ready().network(action, params, { signal, deadline }) })])),
    ...Object.fromEntries(['list', 'default', 'add', 'remove'].map(action => [`search-engines.${action}`, async (signal, params, { deadline }) => ({ instanceId, ...await ready().searchEngines(action, params, { signal, deadline }) })])),
    ...Object.fromEntries(AI_TASK_COMMANDS.map(({ method }) => [method, async (_signal, params, { deadline, requestId }) => {
      if (!aiTask) throw new ControlError('refused');
      return { instanceId, ...await aiTask(method, params, { deadline, requestId }) };
    }])),
    ...Object.fromEntries(AI_WRITE_COMMANDS.map(({ method }) => [method, async (_signal, params, { deadline }) => {
      if (!aiWrite) throw new ControlError('refused', undefined, { reason: 'conversation_failed' });
      return { instanceId, ...await aiWrite(method, params, { deadline }) };
    }])),
    ...Object.fromEntries(AI_READ_COMMANDS.map(({ method }) => [method, async (signal, params, { deadline }) => {
      if (!aiRead) throw new ControlError('refused', undefined, { reason: 'conversation_failed' });
      return { instanceId, ...await aiRead(method, params, { signal, deadline }) };
    }])),
    ...Object.keys(SETTINGS_COMMANDS).reduce((entries, action) => ({ ...entries,
      [`settings.${action}`]: async (signal, params, { deadline }) => {
        const adapter = ready();
        if (!adapter.settings) throw new ControlError('unsupported');
        return { instanceId, ...await adapter.settings(action, params, { signal, deadline }) };
      },
    }), {}),
    async 'app.status'(signal) {
      const { state, services } = appState(await browserState(signal));
      return {
        instance: { id: instanceId, pid: process.pid, browserPid: boot.browserPid ?? null, launchId: boot.launchId ?? null, startedAt,
          protocolVersion: PROTOCOL_VERSION, state },
        app: { version: app.version ?? null, build: app.build ?? null, installation: app.installation ?? null },
        profile: { id: profile.id, name: profileName, idSource: profile.idSource, location: profile.location ?? null },
        services,
        clients: [...clients].filter(client => client.authed).length,
      };
    },
    'app.capabilities': () => capabilities(),
    'app.schema': (_signal, params) => schema(params.command),
    async 'profiles.list'(signal) {
      await browserState(signal);
      return { scope: 'running-instance', profiles: [{ id: profile.id, name: profileName, idSource: profile.idSource, instanceId }] };
    },
    async 'windows.list'(signal) { return { instanceId, windows: await browser.windows(signal) }; },
    // Window and tab commands with an effect get no signal (execute): once
    // asked, the browser's answer is waited for and remembered.
    async 'windows.open'(_signal, params) { return { instanceId, ...await ready().openWindow(params) }; },
    async 'windows.focus'(_signal, params) { return { instanceId, ...await ready().focusWindow(params) }; },
    async 'windows.resize'(_signal, params) { return { instanceId, ...await ready().resizeWindow(params) }; },
    async 'windows.fullscreen'(_signal, params) { return { instanceId, ...await ready().fullscreenWindow(params) }; },
    'windows.close': (_signal, params) => close('window.close', { window: params.window }),
    async 'tabs.list'(signal, params) { return { instanceId, ...await ready().tabs(params, signal) }; },
    async 'tabs.open'(_signal, params) { return { instanceId, ...await ready().openTab(params) }; },
    async 'tabs.select'(_signal, params) { return { instanceId, ...await ready().selectTab(params) }; },
    async 'tabs.navigate'(_signal, params) { return { instanceId, ...await ready().navigateTab(params) }; },
    async 'app.default-browser'(signal, params, timing) { return { instanceId, ...await ready().defaultBrowser(params, { ...timing, signal }) }; },
    async 'tabs.back'(_signal, params) { return { instanceId, ...await ready().historyTab({ tab: params.tab, direction: 'back' }) }; },
    async 'tabs.forward'(_signal, params) { return { instanceId, ...await ready().historyTab({ tab: params.tab, direction: 'forward' }) }; },
    async 'tabs.reload'(_signal, params) { return { instanceId, ...await ready().reloadTab(params) }; },
    async 'tabs.move'(_signal, params) { return { instanceId, ...await ready().moveTab(params) }; },
    async 'tabs.duplicate'(_signal, params) { return { instanceId, ...await ready().duplicateTab(params) }; },
    async 'tabs.closed'(signal, params) { return { instanceId, ...await ready().closedTabs(params, signal) }; },
    async 'tabs.reopen'(_signal, params) { return { instanceId, ...await ready().reopenTab(params) }; },
    async 'tabs.pin'(_signal, params) { return { instanceId, ...await ready().pinTab(params) }; },
    async 'tabs.mute'(_signal, params) { return { instanceId, ...await ready().muteTab(params) }; },
    'tabs.close': (_signal, params) => close('tab.close', { tab: params.tab }),
    async 'groups.list'(signal, params) { return { instanceId, ...await ready().groups(params, signal) }; },
    async 'groups.create'(_signal, params) { return { instanceId, ...await ready().createGroup(params) }; },
    async 'groups.update'(_signal, params) { return { instanceId, ...await ready().updateGroup(params) }; },
    // ungroup answers at once; close is a group.close operation (its tabs' beforeunload may ask a person).
    async 'groups.remove'(_signal, params) {
      if (params.mode === 'close') return close('group.close', { group: params.group });
      return { instanceId, ...await ready().ungroupGroup(params) };
    },
    // Page reads of one named tab: a read (the signal ends only this wait).
    async 'page.text'(signal, params) { return { instanceId, ...await ready().readPage(params, false, signal) }; },
    async 'page.snapshot'(signal, params) { return { instanceId, ...await ready().readPage(params, true, signal) }; },
    async 'page.find'(_signal, params) { return { instanceId, ...await ready().findPage(params) }; },
    async 'page.print'(_signal, params, { deadline }) { return { instanceId, ...await ready().pageFile(params, 'print', Math.min(deadline, Date.now() + 15000)) }; },
    async 'page.save'(_signal, params, { deadline }) { return { instanceId, ...await ready().pageFile(params, 'save', Math.min(deadline, Date.now() + 15000)) }; },
    async 'page.pdf'(_signal, params, { deadline }) { return { instanceId, ...await ready().pdfPage(params, Math.min(deadline, Date.now() + 15000)) }; },
    async 'page.screenshot'(_signal, params, { deadline }) { return { instanceId, ...await ready().screenshotPage(params, Math.min(deadline, Date.now() + 15000)) }; },
    async 'page.scroll'(_signal, params) { return { instanceId, ...await ready().scrollPage(params) }; },
    async 'page.wait'(signal, params, timing) { return { instanceId, ...await ready().waitPage(params, { ...timing, signal }) }; },
    ...Object.fromEntries(['status', 'lock', 'exclude', 'include', 'unlock', 'settings', 'import', 'export', 'clear'].map(action => [`passwords.${action}`, async (signal, params, timing) => ({ instanceId, ...await ready().passwords(action, params, { ...timing, signal }) })])),
    ...Object.fromEntries(['list', 'set', 'reset'].map(action => [`permissions.${action}`, async (signal, params, timing) => ({ instanceId, ...await ready().permissions(action, params, { ...timing, signal }) })])),
    ...['extensions', 'containers'].map(domain => Object.fromEntries((domain === 'extensions' ? ['list', 'enable', 'disable', 'remove', 'install', 'update'] : ['list', 'create', 'update', 'remove']).map(action => [`${domain}.${action}`, async (signal, params, timing) => ({ instanceId, ...await ready().management(domain, action, params, { ...timing, signal }) })]))).reduce((a, b) => Object.assign(a, b), {}),
    ...Object.fromEntries(['search', 'remove'].map(action => [`history.${action}`, async (signal, params, timing) => ({ instanceId, ...await ready().history(action, params, { ...timing, signal }) })])),
    ...Object.fromEntries(['list', 'add', 'update', 'remove', 'move', 'import', 'export'].map(action => [`bookmarks.${action}`, async (signal, params, timing) => ({ instanceId, ...await ready().bookmarks(action, params, { ...timing, signal }) })])),
    ...Object.fromEntries(['list', 'show', 'wait', 'pause', 'resume', 'cancel', 'retry', 'open', 'reveal', 'remove'].map(action => [`downloads.${action}`, async (signal, params, timing) =>
      ({ instanceId, ...await ready().downloads(action, params, { ...timing, signal }) })])),
    ...Object.fromEntries(['click', 'fill', 'select'].map(action => [`page.${action}`, async (_signal, params) => ({ instanceId, ...await ready().pageAction(params, action) })])),
    'app.quit': () => quit(),
    'app.restart': () => quit('app.restart'),
    async 'extensions.options'(_signal, params, { deadline }) { return { instanceId, ...await ready().extensionOptions(params, deadline) }; },
    'operations.list': () => ({ instanceId, operations: operations.list() }),
    'operations.inspect': (_signal, params) => ({ operation: lookup(params.id) }),
    'operations.cancel': (_signal, params) => cancel(params.id),
    // Streams: answered by subscribe() below, never through execute().
    'events.subscribe': null,
  };
  const implemented = Object.keys(handlers).sort().join(), declared = [...METHODS].sort().join();
  if (implemented !== declared) throw new Error('Control handlers differ from the command registry');

  const send = (client, value) => { if (!client.socket.destroyed) client.socket.write(encode(value)); };
  const refuse = (client, error) => {
    send(client, { type: 'error', error: errorBody(error instanceof ControlError ? error : new ControlError(error)) });
    client.socket.end();
    setTimeout(() => client.socket.destroy(), 1000).unref();
  };
  const inflight = () => [...remembered.values()].filter(entry => !entry.done).length;

  // ── Events ───────────────────────────────────────────────────────────────
  // Every event is checked against its published contract before it enters
  // the log; one that does not match is replaced by events.lost.
  function publish(name, data) {
    if (closed) return;
    if (validate(EVENT_DATA[name], data)) { name = 'events.lost'; data = { reason: 'invalid_event' }; }
    log.append(eventTopic(name), name, data);
    for (const sub of subscriptions) deliver(sub);
  }
  function publishApp() {
    const value = appState(), text = JSON.stringify(value);
    if (text !== lastApp) { lastApp = text; publish('app.state', value); }
  }
  // The app's state may have changed (conversation ready/failed, pipe open,
  // shutdown). Once the browser can be asked, window events are requested once.
  function changed() {
    if (closed) return;
    publishApp();
    if (!watching && !stopping && browser.watch && browser.state() === 'ready') {
      watching = true;
      browser.watch().catch(() => publish('events.lost', { reason: 'watch_failed' }));
    }
  }
  browser.onEvent?.(event => {
    if (!event) publish('events.lost', { reason: 'invalid_event' });
    else if (event.lost) publish('events.lost', { reason: 'browser_queue', count: event.lost });
    else if (event.progress) progress(event.progress);
    else if (event.closeProgress) closeProgress(event.closeProgress);
    else publish(event.name, event.data);
  });

  // ── Operations ───────────────────────────────────────────────────────────
  function lookup(id) {
    const operation = operations.get(id);
    if (operation) return operation;
    const parsed = parseOperationId(id);
    // An id of an earlier boot (or another instance) never names one of this instance.
    if (parsed?.instanceId !== instanceId) throw new ControlError('instance_changed', undefined, { operationInstance: parsed?.instanceId ?? null });
    throw new ControlError('operation_not_found', undefined, { id });
  }
  // app.quit: at most one per instance; a request while one is unfinished joins it.
  function quit(kind = 'app.quit') {
    const opposite = operations.active(kind === 'app.quit' ? 'app.restart' : 'app.quit');
    if (opposite) throw new ControlError('busy');
    const active = operations.active(kind);
    if (active) return { operation: active, joined: true };
    const browserValue = browser.state();
    if (browserValue !== 'ready') throw new ControlError(browserValue === 'starting' ? 'service_starting' : 'browser_unavailable');
    if (!browser.quit) throw new ControlError('unsupported');
    const operation = operations.create(kind, 'requested');
    void handOver(operation.id);
    return { operation, joined: false };
  }
  // The browser, when it can be asked now; otherwise why not (nothing was sent).
  function ready() {
    const browserValue = browser.state();
    if (browserValue !== 'ready') throw new ControlError(browserValue === 'starting' ? 'service_starting' : 'browser_unavailable');
    return browser;
  }
  // window.close / tab.close / group.close: a request for a target whose close is unfinished joins it.
  function close(kind, target) {
    const active = operations.active(kind, target);
    if (active) return { operation: active, joined: true };
    if (!ready().close) throw new ControlError('unsupported');
    const operation = operations.create(kind, 'requested', target);
    void handOverClose(operation.id, kind, target);
    return { operation, joined: false };
  }
  const CLOSE_REFUSALS = {
    gone: () => ({ step: 'gone', error: new ControlError('stale_reference', '닫기 차례가 오기 전에 이미 닫혔어요.') }),
    stopping: () => ({ step: 'failed', error: new ControlError('app_stopping') }),
    busy: () => ({ step: 'failed', error: new ControlError('busy') }),
    ai_task: () => ({ step: 'refused', error: new ControlError('refused', 'AI 대화의 작업 그룹이나 작업 탭이 든 그룹은 대화의 범위가 바뀌므로 닫지 않아요.', { reason: 'ai_task' }) }),
  };
  async function handOverClose(id, kind, target) {
    try {
      const { accepted, reason } = await browser.close(id, kind, target);
      if (!accepted) operations.update(id, { state: 'failed', ...(CLOSE_REFUSALS[reason]?.() ?? { step: 'failed', error: new ControlError('refused', undefined, { reason }) }) });
    } catch (error) {
      if (error?.sent === false) operations.update(id, { state: 'failed', step: 'failed', error: new ControlError(error.code === 'service_starting' ? 'service_starting' : 'browser_unavailable') });
      else if (error?.refused) operations.update(id, { state: 'failed', step: 'failed', error: new ControlError('refused') });
      else operations.update(id, { state: 'unknown', step: 'lost', error: new ControlError('outcome_unknown') });
    }
  }
  const CLOSE_PROGRESS = {
    closing: () => ({ state: 'running', step: 'closing', cancellable: false }),
    prompt: () => ({ state: 'interaction_required', step: 'prompt', cancellable: false }),
    closed: () => ({ state: 'succeeded', step: 'closed' }),
    declined: () => ({ state: 'cancelled', step: 'declined', error: new ControlError('cancelled', '앱 화면에서 닫기를 취소했어요.', { by: 'user' }) }),
    refused: () => ({ state: 'failed', step: 'refused', error: new ControlError('refused', '브라우저가 아무것도 묻지 않고 닫기를 거절했어요.') }),
    gone: () => ({ state: 'failed', step: 'gone', error: new ControlError('stale_reference', '닫기 차례가 오기 전에 이미 닫혔어요.') }),
    // group.close: its tabs (or owner) were not the same any more; nothing was closed.
    changed: () => ({ state: 'failed', step: 'changed', error: new ControlError('refused', '닫기를 확인하는 동안(또는 차례가 오기 전에) 그룹의 탭이 바뀌어(들어오거나 나가거나 닫히거나 다른 창으로 옮겨짐) 아무것도 닫지 않았어요. `beside groups list`로 확인해 주세요.', { reason: 'changed' }) }),
    // The tab is alive in another window: not closed, and not a person's stay.
    moved: () => ({ state: 'failed', step: 'moved', error: new ControlError('refused', '닫는 동안 탭이 다른 창으로 옮겨져 닫지 않았어요. 탭은 옮겨진 창에 그대로 있어요.', { reason: 'moved' }) }),
    aborted: kind => ({ state: 'failed', step: 'moved', error: new ControlError('refused', kind === 'tab.close'
      ? '페이지를 떠날지 묻는 창이 열린 동안 탭이 다른 창으로 옮겨져 Firefox가 묻는 창을 닫았어요. 아무도 머무르기를 고르지 않았고, 탭은 닫히지 않고 옮겨진 창에 그대로 있어요.'
      : kind === 'group.close' ? '그룹의 탭 하나가 페이지를 떠날지 묻는 창이 열린 채 다른 창으로 옮겨져 Firefox가 묻는 창을 닫았어요. 아무도 머무르기를 고르지 않았고, 그룹의 탭은 하나도 닫지 않았어요.'
        : '창의 탭 하나가 페이지를 떠날지 묻는 창이 열린 채 다른 창으로 옮겨져 Firefox가 묻는 창을 닫았어요. 아무도 머무르기를 고르지 않았고, 이 닫기는 창을 닫지 않았어요.', { reason: 'prompt_aborted' }) }),
    // group.close: Firefox's close ran and closed some of its tabs, not all. Never undone, never closed again.
    partial: (_kind, tabs) => ({ state: 'unknown', step: 'partial', error: new ControlError('outcome_unknown', tabs
      ? `그룹을 닫는 도중 탭 ${tabs.counts.closed}개만 닫혔어요. ${tabs.counts.moved ? `${tabs.counts.moved}개는 다른 창으로 옮겨져 그대로 있고, ` : ''}${tabs.counts.open ? `${tabs.counts.open}개는 원래 창에 남았어요. ` : ''}되돌리거나 다시 닫지 않았어요. \`beside tabs list\`로 확인해 주세요(다시 보내지 마세요).`
      : '그룹을 닫는 도중 멈춰 어느 탭까지 닫혔는지 확인하지 못했어요. 되돌리거나 다시 닫지 않았어요. `beside tabs list`로 확인해 주세요(다시 보내지 마세요).', { reason: 'partial' }) }),
    unguarded: () => ({ state: 'failed', step: 'failed', error: new ControlError('unsupported', '브라우저의 닫기 확인(beforeunload·여러 탭 경고)을 거칠 수 없어 닫지 않았어요.', { reason: 'close_checks_unavailable' }) }),
    failed: () => ({ state: 'failed', step: 'failed', error: new ControlError('internal_error') }),
  };
  // tabs (group.close, once Firefox's close ran): its tabs closed, moved and
  // open, in the error's details with their whole counts; truncated: the lists
  // hold only some of the ids (as many as one parent line carries), never all.
  function closeProgress({ operation: id, step, tabs }) {
    const operation = operations.get(id);
    if (!operation || !['window.close', 'tab.close', 'group.close'].includes(operation.kind)) return;
    const named = operation.kind === 'group.close' ? tabs : undefined, change = CLOSE_PROGRESS[step](operation.kind, named);
    if (named && change.error) {
      change.error.details = { ...change.error.details, closed: named.closed, moved: named.moved, open: named.open, counts: named.counts, truncated: named.truncated };
      if (named.truncated) change.error.message += ` (그룹의 탭 ${named.counts.closed + named.counts.moved + named.counts.open}개 중 details의 탭 ID 목록에는 일부만 담았어요. 전체 개수는 details.counts에 있어요.)`;
    }
    operations.update(id, change);
  }
  // The parent answers at once; its quit.progress events move the operation on.
  async function handOver(id) {
    try {
      const { accepted, reason } = await browser.quit(id, operations.get(id)?.kind === 'app.restart');
      if (!accepted) operations.update(id, { state: 'failed', step: 'failed',
        error: new ControlError(reason === 'stopping' ? 'app_stopping' : 'refused', undefined, { reason }) });
    } catch (error) {
      // Never written: nothing happened. Written but unanswered: it may have run.
      if (error?.sent === false) operations.update(id, { state: 'failed', step: 'failed', error: new ControlError(error.code === 'service_starting' ? 'service_starting' : 'browser_unavailable') });
      else if (error?.refused) operations.update(id, { state: 'failed', step: 'failed', error: new ControlError('refused') });
      else operations.update(id, { state: 'unknown', step: 'lost', error: new ControlError('outcome_unknown') });
    }
  }
  const PROGRESS = {
    asking: () => ({ state: 'running', step: 'asking', cancellable: false }),
    prompt: () => ({ state: 'interaction_required', step: 'prompt', cancellable: false }),
    closing: () => ({ state: 'running', step: 'closing', cancellable: false }),
    quitting: () => ({ state: 'running', step: 'quitting', cancellable: false }),
    declined: () => ({ state: 'cancelled', step: 'declined', error: new ControlError('cancelled', '앱 화면에서 종료를 취소했어요.', { by: 'user' }) }),
    refused: () => ({ state: 'failed', step: 'refused', error: new ControlError('refused', '앱이 아무것도 묻지 않고 종료를 거절했어요.') }),
    failed: () => ({ state: 'failed', step: 'failed', error: new ControlError('internal_error') }),
  };
  function progress({ operation: id, step }) {
    const operation = operations.get(id);
    // Granted is as far as the app can report; nothing moves it back.
    if (!operation || !['app.quit', 'app.restart'].includes(operation.kind) || operation.step === 'quitting') return;
    operations.update(id, PROGRESS[step]());
  }
  // Only an accepted operation, and only if the parent had not started it:
  // the parent's answer decides which came first.
  async function cancel(id) {
    const operation = lookup(id);
    if (operation.state === 'cancelled') return { operation };
    if (!operation.cancellable) throw new ControlError('not_cancellable', undefined, { state: operation.state, step: operation.step });
    let dropped;
    try { dropped = ['app.quit', 'app.restart'].includes(operation.kind) ? await browser.cancelQuit(id) : await browser.cancelClose(id); }
    catch (error) {
      // Never written: nothing was cancelled. Written but unanswered: the browser may have dropped it.
      if (error?.sent === false) throw error;
      throw new ControlError('outcome_unknown', '취소 요청이 브라우저에 갔지만 답을 받지 못했어요. `beside operations inspect`로 확인해 주세요.', { id });
    }
    if (dropped) operations.update(id, { state: 'cancelled', error: new ControlError('cancelled', '작업을 취소했어요.', { by: 'client' }) });
    const current = operations.get(id);
    if (current.state === 'cancelled') return { operation: current };
    throw new ControlError('not_cancellable', undefined, { state: current.state, step: current.step });
  }
  // Shutdown: an operation the browser had not granted is unknown from here on.
  function abandon() {
    for (const operation of operations.list()) {
      if (!isFinal(operation) && operation.step !== 'quitting') operations.update(operation.id, { state: 'unknown', step: 'lost', error: new ControlError('outcome_unknown') });
    }
  }
  lastApp = JSON.stringify(appState());

  function drop(sub) {
    if (!subscriptions.delete(sub)) return false;
    sub.client.subs.delete(sub.requestId);
    sub.controller.abort();
    return true;
  }
  // Ends one subscription: an end frame once it has started (with the cursor
  // to continue from), otherwise the failed response to its request.
  function end(sub, error) {
    if (!drop(sub)) return;
    if (sub.live) send(sub.client, { type: 'end', requestId: sub.requestId, cursor: cursorOf(instanceId, sub.delivered), error: errorBody(error) });
    else send(sub.client, { type: 'response', requestId: sub.requestId, ok: false, error: errorBody(error) });
  }
  // Sends what the subscriber has not had yet. A socket with more than
  // pendingBytes unsent waits for 'drain'; a subscriber whose next event is no
  // longer kept ends with events_lagged. The app never buffers more than that
  // per connection, and one slow client delays nobody else.
  function deliver(sub) {
    if (!sub.live || !subscriptions.has(sub)) return;
    const { socket } = sub.client;
    while (sub.delivered < log.seq) {
      if (socket.destroyed) return;
      if (sub.delivered + 1 < log.first()) { end(sub, new ControlError('events_lagged')); return; }
      if (socket.writableLength > limit.pendingBytes) return;
      const event = log.get(sub.delivered + 1);
      sub.delivered = event.seq;
      if (event.topic === 'stream' || sub.topics.has(event.topic)) send(sub.client, { type: 'event', requestId: sub.requestId, event });
    }
  }
  async function subscribe(client, requestId, command, params) {
    const fail = error => send(client, { type: 'response', requestId, ok: false, error: errorBody(error) });
    if (client.subs.size >= limit.subscriptionsPerClient || subscriptions.size >= limit.subscriptions) return fail(new ControlError('busy'));
    const browserValue = browser.state();
    if (browserValue !== 'ready') return fail(new ControlError(browserValue === 'starting' ? 'service_starting' : 'browser_unavailable'));
    const wanted = new Set(params.topics ?? EVENT_TOPICS);
    const topics = EVENT_TOPICS.filter(topic => wanted.has(topic));
    if (!topics.length) return fail(new ControlError('invalid_params', undefined, { field: 'topics' }));
    let from = null;
    if (params.cursor !== undefined) {
      const cursor = parseCursor(params.cursor);
      if (!cursor) return fail(new ControlError('invalid_params', undefined, { field: 'cursor' }));
      // A cursor names its instance; after a restart it is never applied to the new one.
      if (cursor.instanceId !== instanceId) return fail(new ControlError('instance_changed', undefined, { cursorInstance: cursor.instanceId }));
      const position = log.check(cursor.seq);
      if (position === 'ahead') return fail(new ControlError('invalid_params', undefined, { field: 'cursor', reason: 'ahead' }));
      if (position === 'expired') return fail(new ControlError('cursor_expired', undefined, { oldest: cursorOf(instanceId, log.first() - 1) }));
      from = cursor.seq;
    }
    const sub = { client, requestId, topics: new Set(topics), delivered: 0, live: false, controller: new AbortController() };
    client.subs.set(requestId, sub); subscriptions.add(sub);
    let snapshot = null;
    if (from === null) {
      // The snapshot's cursor is the last event read before the parent's
      // answer: every later event comes after it in the stream.
      let mark = null, kept = null, timer;
      try {
        const windows = await Promise.race([browser.windows(sub.controller.signal, () => { mark = log.seq; kept = operations.list(); }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new ControlError('browser_unavailable')), limit.deadline); })]);
        from = mark ?? log.seq;
        snapshot = { app: appState(), windows: windows.map(row => ({ id: row.id, private: row.private, tabCount: row.tabCount, state: row.state })),
          operations: kept ?? operations.list() };
      } catch (error) {
        if (drop(sub)) fail(error?.code === 'cancelled' ? new ControlError('cancelled') : error);
        return;
      } finally { clearTimeout(timer); }
      if (!subscriptions.has(sub)) return; // Cancelled, disconnected or closing meanwhile.
    }
    sub.delivered = from;
    const result = { instanceId, profileId: profile.id, cursor: cursorOf(instanceId, from), resumed: params.cursor !== undefined, topics, snapshot,
      retention: { events: limit.events, ms: limit.eventAge } };
    if (validate(command.wireResult, result)) { drop(sub); return fail(new ControlError('internal_error')); }
    send(client, { type: 'response', requestId, ok: true, result });
    sub.live = true;
    deliver(sub);
  }

  function forget() {
    const now = Date.now();
    for (const [id, entry] of remembered) if (entry.done && now - entry.at > limit.remember) remembered.delete(id);
    for (const [id, entry] of remembered) { if (remembered.size <= limit.remembered) break; if (entry.done) remembered.delete(id); }
  }
  function leave(client, requestId) {
    const entry = client.inflight.get(requestId);
    client.inflight.delete(requestId);
    if (!entry) return;
    entry.waiters.delete(client);
    if (!entry.done && !entry.waiters.size) {
      entry.controller.abort();
      if (entry.abortableRead) settle(entry, { ok: false, error: errorBody(new ControlError('cancelled')) });
    }
  }
  function settle(entry, response) {
    entry.done = true; entry.at = Date.now();
    // Not remembered, so the same requestId may run again: a read that was
    // cancelled, and an answer that says nothing was done and nothing could
    // be (the app stopping, or a command with an effect that never reached
    // the browser). Every other answer of a command with an effect is. A
    // page read is never kept (replay: false): its page content leaves the
    // app with this answer, and the same requestId later reads again.
    const code = response.error?.code;
    if (!entry.replay || (entry.effectful ? UNSENT.has(code) : code === 'cancelled' || code === 'app_stopping')) remembered.delete(entry.requestId);
    else entry.response = response;
    for (const waiter of entry.waiters) { waiter.inflight.delete(entry.requestId); send(waiter, { type: 'response', requestId: entry.requestId, ...response }); }
    entry.waiters.clear();
  }
  // A command with an effect (every effect other than 'none': windows and
  // tabs, app.quit, operations.cancel) is not given the signal and never ends
  // as cancelled: once its handler ran, the app or the browser may have acted
  // on it, so its real answer (or outcome_unknown) is what this requestId
  // answers from then on, also after its client stopped waiting.
  async function execute(entry, method, command, params) {
    let timer;
    const { effectful, pageWait, abortableRead } = entry;
    const aborted = () => !effectful && entry.controller.signal.aborted;
    // Human authentication/extension consent may outlive the ordinary 15s budget.
    // CLI timeout only detaches its waiter; it does not shorten this admission.
    const humanInteraction = ["passwords.unlock", "passwords.settings", "passwords.import", "passwords.export", "passwords.clear", "extensions.install", "extensions.update"].includes(method);
    const ceiling = humanInteraction ? 60000 : limit.deadline;
    const started = Date.now(), budget = Math.min(ceiling, humanInteraction ? 60000 : method === 'downloads.wait' ? params.timeout ?? 10000 : pageWait ? params.timeout ?? PAGE_WAIT.timeout
      : AI_READ_METHODS.has(method) ? AI_READ_LIMITS.deadline : SETTINGS_METHODS.has(method) ? SETTINGS_TIMEOUT : limit.deadline);
    const deadline = started + budget;
    const timedOut = () => pageWait ? new ControlError('wait_timeout', '기한 안에 지정한 페이지 상태를 확인하지 못했어요.', { reason: 'condition_unconfirmed' })
      : new ControlError(effectful ? 'outcome_unknown' : abortableRead ? 'wait_timeout' : 'browser_unavailable');
    let onAbort;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timedOut()), Math.max(0, deadline - Date.now()));
      if (abortableRead) {
        onAbort = () => reject(new ControlError('cancelled'));
        entry.controller.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      const result = await Promise.race([handlers[method](effectful ? undefined : entry.controller.signal, params, { started, deadline, requestId: entry.requestId }), expired]);
      if (entry.done) return;
      if (aborted()) throw new ControlError('cancelled');
      if ((abortableRead || SETTINGS_METHODS.has(method)) && Date.now() >= deadline) throw timedOut();
      // The declared contract is checked on every answer, so drift fails loudly.
      if (command.wireResult && validate(command.wireResult, result)) throw new ControlError(effectful ? 'outcome_unknown' : 'internal_error');
      settle(entry, { ok: true, result });
    } catch (error) {
      const failure = aborted() ? new ControlError('cancelled') : error;
      if (method.startsWith('downloads.') && failure instanceof ControlError) failure.details = { ...(failure.details || {}), instanceId, ...(params.id ? { id: params.id } : {}) };
      if (!entry.done) settle(entry, { ok: false, error: errorBody(failure) });
    } finally {
      clearTimeout(timer);
      if (abortableRead) {
        entry.controller.signal.removeEventListener('abort', onAbort);
        entry.controller.abort();
      }
    }
  }
  function stopPageWaits() {
    for (const entry of remembered.values()) {
      if (!entry.abortableRead || entry.done) continue;
      entry.controller.abort();
      settle(entry, { ok: false, error: errorBody(new ControlError('app_stopping', undefined,
        entry.download ? { instanceId, ...(entry.downloadId ? { id: entry.downloadId } : {}) } : undefined)) });
    }
  }
  function request(client, frame) {
    const { requestId, method } = frame;
    const fail = error => send(client, { type: 'response', requestId, ok: false, error: errorBody(error) });
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
      send(client, { type: 'error', error: errorBody(new ControlError('invalid_params', undefined, { field: 'requestId' })) }); return;
    }
    if (client.inflight.has(requestId) || client.subs.has(requestId)) return fail(new ControlError('request_id_conflict'));
    let command, params;
    try {
      command = resolveMethod(method);
      if (AI_READ_METHODS.has(method) || AI_WRITE_METHODS.has(method) || AI_TASK_METHODS.has(method) || SETTINGS_METHODS.has(method)) {
        params = frame.params === undefined ? {} : frame.params;
        // Never reflect caller field names or values into these commands' errors.
        if (validate(command.params, params)) throw new ControlError('invalid_params');
      } else params = checkParams(command, frame.params);
      const target = frame.target;
      if (target !== undefined && (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some(key => key !== 'instance') ||
          (target.instance !== undefined && typeof target.instance !== 'string'))) throw new ControlError('invalid_params', undefined, { field: 'target' });
      if (target?.instance !== undefined && target.instance !== instanceId) throw new ControlError('instance_changed');
      if (stopping && !WHILE_STOPPING.has(method)) throw new ControlError('app_stopping');
    } catch (error) { return fail(error); }
    // A subscription is never remembered or replayed by requestId.
    if (command.stream) return void subscribe(client, requestId, command, params);
    const hash = requestHash(method, frame.target, params);
    const existing = remembered.get(requestId);
    if (existing) {
      if (existing.hash !== hash) return fail(new ControlError('request_id_conflict'));
      if (existing.done) return send(client, { type: 'response', requestId, ...existing.response, replayed: true });
      existing.waiters.add(client); client.inflight.set(requestId, existing);
      return;
    }
    if (client.inflight.size >= limit.perClient || inflight() >= limit.inflight) return fail(new ControlError('busy'));
    const compactRead = (method === 'session.compact' && params.result !== undefined) || (method === 'app.default-browser' && params.set !== true);
    const dialogRead = method === 'page.dialog' && (params.action ?? 'status') === 'status';
    const translateRead = method === 'page.translate' && params.action === 'status';
    const entry = { requestId, hash, effectful: !compactRead && !dialogRead && !translateRead && command.effect !== 'none', pageWait: method === 'page.wait',
      download: method.startsWith('downloads.'), downloadId: method.startsWith('downloads.') ? params.id : undefined,
      abortableRead: dialogRead || translateRead || (method === 'app.default-browser' && params.set !== true) || method === 'network.get' || ['extensions.list', 'containers.list', 'site-data.list'].includes(method) || method === 'search-engines.list' || method === 'passwords.status' || method === 'permissions.list' || method === 'history.search' || method === 'bookmarks.list' || compactRead || ['downloads.list', 'downloads.show', 'downloads.wait'].includes(method) || method === 'page.wait' || method === 'session.result' || AI_READ_METHODS.has(method) || (SETTINGS_METHODS.has(method) && command.effect === 'none'),
      replay: !compactRead && !dialogRead && !translateRead && command.replay !== false, controller: new AbortController(), waiters: new Set([client]), done: false, at: Date.now() };
    remembered.set(requestId, entry); client.inflight.set(requestId, entry);
    forget();
    void execute(entry, method, command, params);
  }
  function receive(client, frame) {
    if (!client.authed) {
      if (frame.type !== 'auth') return refuse(client, 'unauthenticated');
      if (!SUPPORTED_VERSIONS.includes(frame.protocolVersion)) return refuse(client, new ControlError('protocol_mismatch', undefined, { supportedVersions: [...SUPPORTED_VERSIONS] }));
      if (typeof frame.clientNonce !== 'string' || !NONCE.test(frame.clientNonce) ||
          !sameProof(frame.proof, proof(credential, 'client', instanceId, client.nonce, frame.clientNonce))) return refuse(client, 'unauthenticated');
      client.authed = true; clearTimeout(client.timer);
      // Idle: no request waiting and no subscription. Checked each time the socket has been quiet for `idle`.
      client.socket.on('timeout', () => { if (!client.inflight.size && !client.subs.size) client.socket.destroy(); });
      client.socket.setTimeout(limit.idle);
      return send(client, { type: 'welcome', instanceId, proof: proof(credential, 'server', instanceId, client.nonce, frame.clientNonce) });
    }
    if (frame.type === 'cancel' && typeof frame.requestId === 'string') {
      if (client.subs.has(frame.requestId)) return end(client.subs.get(frame.requestId), new ControlError('cancelled'));
      const entry = client.inflight.get(frame.requestId);
      if (!entry) return;
      leave(client, frame.requestId);
      // Only this connection's wait ends. A command with an effect goes on, so
      // its answer to the cancel says that, never `cancelled`.
      send(client, { type: 'response', requestId: frame.requestId, ok: false, error: errorBody(entry.effectful
        ? new ControlError('outcome_unknown', '기다리기만 멈췄어요. 요청은 앱에서 계속 처리돼요. 같은 requestId로 다시 보내면 실제 결과를 받아요(다시 실행하지 않아요).', { wait: 'cancelled', requestId: frame.requestId })
        : new ControlError('cancelled', undefined, entry.download ? { instanceId, ...(entry.downloadId ? { id: entry.downloadId } : {}) } : undefined)) });
      return;
    }
    if (frame.type !== 'request') return refuse(client, new ControlError('usage_error', 'Unknown control frame'));
    request(client, frame);
  }
  function accept(socketConnection) {
    socketConnection.on('error', () => {});
    sockets.add(socketConnection);
    socketConnection.once('close', () => sockets.delete(socketConnection));
    if (stopping || clients.size >= limit.clients) {
      socketConnection.end(encode({ type: 'error', error: errorBody(new ControlError(stopping ? 'app_stopping' : 'busy')) }));
      // A refused peer gets its answer, then the socket goes even if the peer
      // never closes its side.
      setTimeout(() => socketConnection.destroy(), 1000).unref();
      return;
    }
    const client = { socket: socketConnection, authed: false, nonce: randomBytes(32).toString('hex'), inflight: new Map(), subs: new Map(), reader: new FrameReader() };
    clients.add(client);
    socketConnection.setEncoding('utf8');
    client.timer = setTimeout(() => refuse(client, 'unauthenticated'), limit.handshake);
    socketConnection.on('data', chunk => {
      let frames;
      try { frames = client.reader.push(chunk); } catch (error) { refuse(client, error); return; }
      for (const frame of frames) { if (socketConnection.destroyed || socketConnection.writableEnded) break; receive(client, frame); }
    });
    socketConnection.on('drain', () => { for (const sub of [...client.subs.values()]) deliver(sub); });
    socketConnection.on('close', () => {
      clients.delete(client); clearTimeout(client.timer);
      for (const requestId of [...client.inflight.keys()]) leave(client, requestId);
      for (const sub of [...client.subs.values()]) drop(sub);
    });
    send(client, { type: 'hello', protocol: PROTOCOL, protocolVersion: PROTOCOL_VERSION, supportedVersions: [...SUPPORTED_VERSIONS], instanceId, nonce: client.nonce });
  }
  const closeServer = target => new Promise(resolve => target.close(() => resolve()));
  // Listens on the socket path, or leaves nothing listening: a failure after
  // listen (chmod, stat) closes the new server before the error is passed on,
  // and so does a close() that ran while this bind was in progress.
  async function bind() {
    const next = createServer(accept);
    try {
      await new Promise((resolve, reject) => { next.once('error', reject); next.listen(socket, () => { next.off('error', reject); resolve(); }); });
      next.on('error', () => {});
      if (closed) throw new ControlError('app_stopping');
      chmodSync(socket, 0o600);
      socketInode = lstatSync(socket).ino;
    } catch (error) {
      if (next.listening) await closeServer(next);
      throw error;
    }
    server = next;
  }
  // Exit without close() (an uncaught error): leave no record that points at
  // a dead socket. Node removes the socket file itself when the server closes.
  const exitCleanup = () => { if (!closed) { unlinkIf(recordPath(directory, instanceId), 'file'); unlinkIf(socket, 'socket'); } };
  await bind();
  // Publishing the record is the last step; if it fails (a full disk), the
  // listener and the socket file are released and the start fails.
  try { writeRecord(directory, record); }
  catch (error) {
    closed = true;
    await closeServer(server);
    unlinkIf(recordPath(directory, instanceId), 'file');
    throw error;
  }
  process.once('exit', exitCleanup);
  // The socket or record can be removed by someone else while the app runs;
  // put them back. A path now taken by another file is left alone.
  async function heal() {
    if (stopping) return;
    let stat = null;
    try { stat = lstatSync(socket); } catch (error) { if (error.code !== 'ENOENT') return; }
    // libuv unlinks a server's path when it closes, so the old server closes
    // before the new one binds the same path.
    if (!stat) { server.close(); await bind(); }
    if (stopping) return;
    try { lstatSync(recordPath(directory, instanceId)); } catch (error) { if (error.code === 'ENOENT') writeRecord(directory, record); }
  }
  healTimer = setInterval(() => {
    if (stopping || healing) return;
    // close() waits for a heal in progress, and bind() refuses to keep a
    // listener once close() has begun, so no listener outlives close().
    // Set before the heal runs, so a close() that starts during it sees it.
    healing = Promise.resolve().then(heal).catch(() => { /* retried on the next tick */ }).finally(() => { healing = null; });
  }, limit.heal);
  healTimer.unref();

  return {
    instanceId, directory, socket, profile,
    get clients() { return clients.size; },
    get subscriptions() { return subscriptions.size; },
    get events() { return { seq: log.seq, first: log.first(), kept: log.entries.length }; },
    changed,
    // Shutdown has begun: refuse new work, still answer status and deliver
    // events (windows closing during quit) to existing subscribers.
    get operations() { return operations.list(); },
    stop() { if (!stopping && !closed) { stopping = true; publishApp(); abandon(); stopPageWaits(); } },
    async close() {
      if (closed) return;
      if (!stopping) { stopping = true; publishApp(); abandon(); stopPageWaits(); }
      // Subscribers get their end frame (app_stopping, with the cursor) before
      // the sockets close; a bounded wait lets a full socket flush it.
      const ending = [...subscriptions];
      for (const sub of ending) end(sub, new ControlError('app_stopping'));
      closed = true;
      const flushing = [...new Set(ending.map(sub => sub.client.socket))].filter(socket => !socket.destroyed && socket.writableLength)
        .map(socket => new Promise(resolve => { socket.once('drain', resolve); socket.once('close', resolve); }));
      if (flushing.length) {
        let timer;
        await Promise.race([Promise.all(flushing), new Promise(resolve => { timer = setTimeout(resolve, limit.endFlush); })]);
        clearTimeout(timer);
      }
      clearInterval(healTimer);
      process.off('exit', exitCleanup);
      for (const entry of remembered.values()) if (!entry.done) { entry.controller.abort(); settle(entry, { ok: false, error: errorBody(new ControlError('app_stopping')) }); }
      await healing;
      for (const connection of sockets) connection.destroy();
      await closeServer(server);
      // The record is removed only while it is still this instance's.
      try {
        const current = JSON.parse(readFileSync(recordPath(directory, instanceId), 'utf8'));
        if (current.instanceId === instanceId && current.credential === credential) unlinkIf(recordPath(directory, instanceId), 'file');
      } catch { /* already gone */ }
      try { if (lstatSync(socket).ino === socketInode) unlinkIf(socket, 'socket'); } catch { /* removed by the server close */ }
    },
  };
}
