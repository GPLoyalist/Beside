import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, resolve, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { SessionStore, FOLLOW_UPS } from './store.mjs';
import { AgentSession, SessionError, publicPending } from './session.mjs';
import { ModelRuntime } from './runtime.mjs';
import { FileStaging, FileError, FILE_ID } from './attachments.mjs';
import { FILE_LIMITS, FILE_ERRORS, sniffType } from './panel/file-types.mjs';
import { isLevel } from './panel/thinking-levels.mjs';
import { AI_READ_LIMITS } from './control/ai-read-contract.mjs';
import { readTaskFiles } from './control/task-files.mjs';

const assets = new Map([
  ['/message-format.mjs', ['panel/message-format.mjs', 'text/javascript; charset=utf-8']],
  ['/file-types.mjs', ['panel/file-types.mjs', 'text/javascript; charset=utf-8']],
  ['/thinking-levels.mjs', ['panel/thinking-levels.mjs', 'text/javascript; charset=utf-8']],
  ['/', ['panel/index.html', 'text/html; charset=utf-8']],
  ['/panel.mjs', ['panel/panel.mjs', 'text/javascript; charset=utf-8']],
  ['/panel.css', ['panel/panel.css', 'text/css; charset=utf-8']],
  ['/theme.css', ['panel/theme.css', 'text/css; charset=utf-8']],
  ['/brand-logo.png', ['panel/brand-logo.png', 'image/png']],
]);
const authErrors = {
  revoke_unavailable: '이 앱의 연결은 해제했지만 원격 연결 해제는 확인하지 못했어요. ChatGPT 설정에서 확인해 주세요.',
  storage_unavailable: '안전한 인증 저장소를 사용할 수 없어요.',
  reauth_required: 'ChatGPT 계정에 다시 로그인해 주세요.',
  permission_required: 'ChatGPT 구독 사용 권한을 허용해 주세요.',
  refresh_unknown: '인증 갱신 결과를 확인할 수 없어요. 다시 로그인해 주세요.',
  temporarily_unavailable: '인증 서비스에 잠시 연결할 수 없어요. 다시 시도해 주세요.',
  configuration_error: '로그인 연결을 완료하지 못했어요. 연결 설정을 확인해 주세요.',
};
const searchErrors = { search_empty: '검색어를 입력해 주세요.', search_too_long: '검색어는 200자까지 쓸 수 있어요.' };

const readFailure = code => Object.assign(new Error('Conversation read failed'), { code });
const transcriptDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Use the store's active generation. Bound the CLI read before parsing. The
// card reader only considers complete records in the last 64 KiB of a file.
function readTranscript(store, id, checkpoint, tail = false) {
  const path = store.transcriptPath(id);
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT' && basename(path) === `${id}.jsonl`) return [];
    throw readFailure('invalid_transcript');
  }
  let bytes, offset;
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw readFailure('invalid_transcript');
    if (!tail && file.size > AI_READ_LIMITS.transcriptBytes) throw readFailure('read_limit');
    const length = tail ? Math.min(65536, file.size) : file.size;
    offset = file.size - length;
    bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, bytes, read, length - read, offset + read);
      if (!count) throw readFailure('stale_revision');
      read += count;
    }
    const after = fstatSync(fd);
    if (after.size !== file.size || after.mtimeMs !== file.mtimeMs) throw readFailure('stale_revision');
  } finally { closeSync(fd); }
  if (tail) {
    const start = offset ? bytes.indexOf(10) : -1, end = bytes.lastIndexOf(10);
    bytes = bytes.subarray(start + 1, end < 0 ? 0 : end + 1);
  } else if (bytes.length && bytes.at(-1) !== 10) throw readFailure('invalid_transcript');
  let text;
  try { text = transcriptDecoder.decode(bytes); } catch { throw readFailure('invalid_encoding'); }
  if (tail) return [];
  const lines = text.split('\n', AI_READ_LIMITS.transcriptLines + 2);
  if (lines.length > AI_READ_LIMITS.transcriptLines + 1) throw readFailure('read_limit');
  const records = [];
  for (const [index, line] of lines.entries()) {
    if (index % 256 === 0) checkpoint();
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { throw readFailure('invalid_transcript'); }
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw readFailure('invalid_transcript');
    records.push(record);
  }
  return records;
}

function conversationReader(store, sessions, runtime, accountSnapshot, state, defaults) {
  const columns = 'id, title, model, status, revision, parent, thinking, created_at, updated_at';
  return Object.freeze({
    state,
    defaults,
    row(id) { return store.decode(store.db.prepare(`SELECT ${columns} FROM sessions WHERE id=?`).get(id)) ?? null; },
    rows({ order, after, limit }) {
      // Same keyset and tie break as SessionStore.ordered, with SQL LIMIT so
      // a CLI page only materializes the rows it can inspect.
      const [direction, past] = order === 'asc' ? ['ASC', '>'] : ['DESC', '<'];
      const where = after ? `WHERE updated_at ${past} ? OR (updated_at = ? AND id ${past} ?) ` : '';
      return store.db.prepare(`SELECT ${columns} FROM sessions ${where}ORDER BY updated_at ${direction}, id ${direction} LIMIT ?`)
        .all(...(after ? [after.updatedAt, after.updatedAt, after.id, limit] : [limit])).map(row => store.decode(row));
    },
    preview(id) {
      readTranscript(store, id, undefined, true);
      return store.preview(id);
    },
    searchSession(row, pattern, checkpoint) {
      // GUI search tolerates unreadable transcripts. Check the active file
      // first so an incomplete or over-limit CLI scan cannot claim no matches.
      readTranscript(store, row.id, checkpoint);
      checkpoint();
      return store.searchSession(row, pattern);
    },
    transcript: (id, checkpoint) => readTranscript(store, id, checkpoint),
    live(id, records) {
      const current = sessions.get(id);
      let pendingCount = current?.pending.length;
      if (!current) {
        const delivered = new Set(records.flatMap(record => record.role === 'user' && typeof record.delivery?.id === 'string' ? [record.delivery.id] : []));
        pendingCount = store.pendingMessages(id).filter(item => !delivered.has(item.id)).length;
      }
      return { activeModel: current?.activeModel ?? null, compacting: Boolean(current?.compacting), autoCompacting: Boolean(current?.autoCompacting),
        toolRunning: Boolean(current?.activeTool), pendingCount, held: current ? current.held : pendingCount ? 'restart' : null, partial: current?.partial ?? null };
    },
    models({ offset, limit }) {
      const catalog = runtime.catalog();
      const auth = runtime.auth?.snapshot();
      const id = auth?.activeProfileId, profile = auth?.profiles.find(item => item.id === id);
      const cached = id && runtime.chatgpt?.catalogs?.get(id);
      const chatgptCatalog = !auth || auth.state === 'storage_unavailable' ? 'unavailable' : !id ? 'no_active_profile' :
        !cached ? 'unloaded' : profile?.state === 'connected' && cached.epoch === profile.epoch ? 'cached' : 'stale';
      return { total: catalog.length, chatgptCatalog, items: catalog.slice(offset, offset + limit).map(item => ({ item,
        available: (item.provider !== 'beside-chatgpt' || chatgptCatalog === 'cached') && runtime.canDispatch(item) })) };
    },
    connections: () => runtime.connections.snapshot(),
    accounts: accountSnapshot,
  });
}

export function createConversationServer({ directory, token = randomBytes(32).toString('hex'), runtime = new ModelRuntime(), openAuthorizationUrl = null, taskWindow = null, taskRelease = null }) {
  const store = new SessionStore(directory);
  const sessions = new Map();
  const files = new FileStaging();
  const accountSnapshot = () => runtime.auth?.snapshot() || { state: 'storage_unavailable', profiles: [], activeProfileId: null };
  const authSnapshot = () => ({ ...accountSnapshot(),
    planNoticeRequired: store.preference('chatgpt-plan-notice') !== 'acknowledged' });
  let readState = 'starting';
  let origin;
  const authorized = value => {
    if (typeof value !== 'string') return false;
    const input = Buffer.from(value), expected = Buffer.from(token);
    return input.length === expected.length && timingSafeEqual(input, expected);
  };
  const session = id => {
    if (!sessions.has(id)) sessions.set(id, new AgentSession(store, id, options => runtime.createAgent(options), { files }));
    return sessions.get(id);
  };
  // Shared by the panel and authenticated CLI. The service alone owns the
  // store and live sessions; accepting a prompt is not inference completion.
  const readDefaults = () => ({ thinkingLevel: store.thinkingDefault(), followUp: store.followUpDefault() });
  const saveDefault = (key, value) => {
    if (key === "reasoning") {
      if (!isLevel(value)) throw new SessionError("reasoning_unsupported");
      store.setThinkingDefault(value);
    } else if (key === "follow-up" && FOLLOW_UPS.includes(value)) store.setFollowUpDefault(value);
    else throw new SessionError("invalid_params");
    return readDefaults();
  };
  const setProviderKey = (provider, key, options) => runtime.setKey(provider, key, options);
  const addConnection = (input, options) => runtime.connections.addLocal(input, options);
  const removeConnection = (id, options) => runtime.connections.removeLocal(id, options);
  const authAdmission = async (options, pending = false) => {
    if (!runtime.auth) throw Object.assign(new Error('Authentication storage unavailable'), { beforeEffect: true });
    if (!options) return; // GUI keeps its existing admission and errors.
    try {
      await runtime.auth.init?.();
      if (Date.now() >= options.deadline) throw Object.assign(new Error(), { code: 'deadline' });
      const state = runtime.auth.snapshot().state;
      if (pending && ['authorizing', 'validating'].includes(state)) throw Object.assign(new Error(), { code: 'busy' });
      if (state === 'storage_unavailable') throw new Error('Authentication storage unavailable');
    } catch (error) { error.beforeEffect = true; throw error; }
  };
  const loginAccount = async (profileId, options) => {
    await authAdmission(options, true);
    if (!openAuthorizationUrl) throw Object.assign(new Error('Native authorization browser unavailable'), { beforeEffect: true });
    const { authorizationUrl } = await runtime.auth.startLogin({ profileId }, options && { ...options, rejectPending: true });
    // Starting OAuth and opening its browser are separate effects. Expiry here
    // must not open a late window or claim that the already-started flow vanished.
    if (options && Date.now() >= options.deadline) throw new Error('Authorization browser admission expired');
    try {
      const url = new URL(authorizationUrl);
      if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize' || url.username || url.password || url.hash) throw new Error();
      await openAuthorizationUrl(authorizationUrl);
    } catch { await runtime.auth.cancelLogin(); throw new Error('Cannot open authorization browser'); }
    return { status: 'started' };
  };
  const cancelAccountLogin = async options => {
    await authAdmission(options);
    await runtime.auth.cancelLogin(options);
    return { status: 'cancelled' };
  };
  const selectAccount = async (profileId, options) => {
    await authAdmission(options, true);
    await runtime.auth.selectProfile(profileId, options && { ...options, rejectPending: true });
    return { profileId, status: 'selected' };
  };
  const logoutAccount = async (profileId, options) => {
    await authAdmission(options, true);
    const result = await runtime.auth.logout(profileId, options && { ...options, rejectPending: true });
    return { profileId, status: 'signed_out', remoteRevocation: result?.remoteRevocation ?? 'unconfirmed' };
  };
  const write = Object.freeze({
    addConnection, removeConnection, setProviderKey,
    loginAccount, cancelAccountLogin, selectAccount, logoutAccount,
    defaults: saveDefault,
    create(model, thinkingLevel) {
      try { runtime.resolve(model); } catch { throw new SessionError('model_unavailable'); }
      if (thinkingLevel !== undefined && !(isLevel(thinkingLevel) && runtime.thinkingLevels?.(model)?.includes(thinkingLevel))) {
        throw new SessionError('reasoning_unsupported');
      }
      return store.create({ provider: model.provider, id: model.id,
        ...(model.provider === 'beside-chatgpt' ? { profileId: model.profileId } : {}) }, undefined, { thinkingLevel: thinkingLevel ?? null });
    },
    start(id, text, browserContext, tabs, attachments, fileContext) {
      if (!store.db.prepare('SELECT id FROM sessions WHERE id=?').get(id)) throw new SessionError('session_not_found');
      const current = session(id);
      if (current.active || current.compacting) throw new SessionError('busy');
      return current.start(text, browserContext, tabs, attachments, fileContext);
    },
    stop(id) {
      if (!store.db.prepare('SELECT id FROM sessions WHERE id=?').get(id)) throw new SessionError('session_not_found');
      // An idle stored conversation needs no new AgentSession/model at all.
      const current = sessions.get(id);
      const activity = current?.compacting ? 'compaction' : current?.active ? 'inference' : null;
      const runId = activity === 'inference' ? current.runId : null;
      if (activity) current.interrupt();
      return { id, runId, status: activity ? 'requested' : 'idle', activity };
    },
  });
  // Scope capability stays private to this service, never in a transcript or
  // control reply. Validate the public window again before every follow-up.
  const taskScopes = new Map(), taskStarting = new Set();
  // Terminal receipts are process-local and bounded; never confuse a later
  // GUI summary with the request subscribed before compact() starts.
  const compactions = new Map();
  const changeReasoning = (current, level, requestId) => {
    const changed = current.setThinkingLevel(level, requestId);
    saveDefault("reasoning", level);
    return changed;
  };
  const task = Object.freeze({
    async action(action, params, { deadline, requestId }) {
      const { id } = params;
      if (!store.db.prepare('SELECT id FROM sessions WHERE id=?').get(id)) throw new SessionError('session_not_found');
      if (action === 'compact' && params.result) {
        const saved = compactions.get(params.result);
        return saved?.id === id ? { ...saved } : { id, requestId: params.result, outcome: 'unavailable' };
      }
      const current = session(id);
      if (action === 'model' || action === 'reasoning') {
        let omitted = {};
        const unsubscribe = current.subscribe(({ event }) => { if (event.type === 'settings' && event.requestId === requestId) omitted = event.omitted ?? {}; });
        try {
          const changed = action === 'model' ? current.setModel({ provider: params.provider, id: params.model,
            ...(params.account ? { profileId: params.account } : {}) }, requestId) : changeReasoning(current, params.level, requestId);
          return { id, model: changed.model, reasoning: current.thinkingLevel(), omitted };
        } finally { unsubscribe(); }
      }
      if (action === 'compact') {
        const existing = compactions.get(requestId);
        if (existing) { if (existing.id !== id) throw new SessionError('compact_invalid'); return { ...existing }; }
        // Do not evict a live receipt/subscription to admit more work.
        if (compactions.size >= 32) {
          const old = [...compactions].find(([, item]) => item.outcome !== 'running');
          if (!old) throw new SessionError('busy');
          compactions.delete(old[0]);
        }
        const receipt = { id, requestId, outcome: 'running' };
        compactions.set(requestId, receipt);
        const unsubscribe = current.subscribe(({ event }) => {
          if (event.type !== 'compaction_end') return;
          receipt.outcome = event.ok ? 'completed' : event.code === 'cancelled' ? 'interrupted' : 'error';
          if (!event.ok) receipt.code = /^[\w-]{1,64}$/.test(event.code) ? event.code : 'summary_failed';
          unsubscribe();
        });
        try { current.compact(params); }
        catch (error) { unsubscribe(); compactions.delete(requestId); throw error; }
        return { ...receipt };
      }
      const scope = taskScopes.get(id);
      if (scope) {
        const live = await taskWindow?.(scope.window);
        if (live?.error || live?.context !== scope.context) throw new SessionError('task_scope_lost');
      }
      if (Date.now() >= deadline) throw new SessionError('deadline');
      if (action === 'branch') {
        const created = current.branch({ ...params, requestId });
        // Only the window binding is shared. A new agent mints its own task.
        if (scope) taskScopes.set(created.id, { ...scope });
        return { id: created.id, parent: created.parent, window: scope?.window ?? null };
      }
      if (action === 'edit') {
        const runId = current.edit(params, scope ? { taskContext: scope.context } : null);
        return { id, runId, status: 'accepted', window: scope?.window ?? null };
      }
      throw new SessionError('session_not_found');
    },
    async start(params, { create, deadline, mode = null, requestId }) {
      if (!create && !store.db.prepare('SELECT id FROM sessions WHERE id=?').get(params.id)) throw new SessionError('session_not_found');
      if (!create && taskStarting.has(params.id)) throw new SessionError('busy');
      if (mode) {
        const current = sessions.get(params.id);
        const existing = current?.pending.find(item => item.id === requestId);
        const delivered = current ? current.delivered.has(requestId) : store.messages(params.id).some(item => item.delivery?.id === requestId);
        if (existing || delivered) return { id: params.id, pendingId: requestId, status: existing?.mode ?? 'delivered' };
      }
      const kept = create ? null : taskScopes.get(params.id);
      if (!create && !kept && (!mode || params.files || params.tabs)) throw new SessionError('task_scope_lost');
      const model = create ? { provider: params.provider, id: params.model,
        ...(params.account === undefined ? {} : { profileId: params.account }) } : mode === 'steer' && sessions.get(params.id)?.activeModel || store.get(params.id).model;
      try { runtime.resolve(model); } catch { throw new SessionError('model_unavailable'); }
      if (!runtime.canDispatch(model)) throw new SessionError('model_unavailable');
      if (params.reasoning !== undefined && !(isLevel(params.reasoning) && runtime.thinkingLevels?.(model)?.includes(params.reasoning))) throw new SessionError('reasoning_unsupported');
      const steerRunId = mode === 'steer' ? sessions.get(params.id)?.runId : null;
      const checkState = () => {
        const current = sessions.get(params.id);
        if (mode) {
          const selected = mode === 'steer' && current?.activeModel || store.get(params.id).model;
          try { runtime.resolve(selected); } catch { throw new SessionError('model_unavailable'); }
          if (!runtime.canDispatch(selected)) throw new SessionError('model_unavailable');
        }
        if (!mode && (current?.compacting || current?.active)) throw new SessionError('busy');
        if (mode === 'steer') current?.canSteer();
        if (mode === 'steer' && !current) throw new SessionError('steer_unavailable');
        if (mode === 'steer' && current.runId !== steerRunId) throw new SessionError('steer_unavailable');
        if (mode && current?.pending.length >= 20) throw new SessionError('queue_full');
      };
      if (!create) checkState();
      if (!create) taskStarting.add(params.id);
      // A private preparation owner isolates these refs from GUI drafts and
      // other turns. It never reaches the transcript or public control reply.
      const attachmentOwner = params.tabs ? randomUUID() : null;
      let handedOff = false;
      const prepared = [];
      const release = async () => { files.release(prepared.map(file => file.id)); if (attachmentOwner) { try { await taskRelease?.(attachmentOwner); } catch { /* Parent/window teardown already invalidates its refs. */ } } };
      try {
        const window = create ? params.window : kept?.window;
        let validated;
        try { validated = window ? await taskWindow?.(window, params.tabs ? { tabs: params.tabs, owner: attachmentOwner } : undefined) : { context: undefined }; }
        catch { throw new SessionError('task_scope_unavailable'); }
        if (['window_not_found', 'window_not_ready'].includes(validated?.error)) throw new SessionError('task_window_closed');
        if (validated?.error && params.tabs) throw new SessionError('task_tabs_unavailable');
        if (window && (!validated || typeof validated.context !== 'string' || validated.context.length > 64 || validated.error)) throw new SessionError('task_window_closed');
        if (kept && kept.context !== validated.context) throw new SessionError('task_scope_lost');
        if (params.tabs && (!Array.isArray(validated.tabs) || validated.tabs.length !== params.tabs.length ||
            new Set(validated.tabs).size !== validated.tabs.length ||
            validated.tabs.some(ref => typeof ref !== 'string' || !/^[\w-]{1,64}$/.test(ref)))) throw new SessionError('task_tabs_unavailable');
        if (Date.now() >= deadline) throw new SessionError('deadline');
        if (!create) checkState();
        if (params.files) {
          const inputs = await readTaskFiles(params.files, { deadline });
          if (inputs.some(input => input.declaredType.startsWith('image/')) && runtime.acceptsImages?.(model) !== true) throw new FileError('images_unsupported');
          for (const input of inputs) {
            if (Date.now() >= deadline) throw new FileError('file_timeout');
            prepared.push(await files.stage({ ...input, owner: create ? 'new' : params.id, context: validated.context,
              readPdf: readPdf(validated.context, deadline), readImage: readImage(validated.context, deadline) }));
          }
          if (Date.now() >= deadline) throw new FileError('file_timeout');
          // Recheck the exact window and final busy boundary after asynchronous I/O.
          const current = await taskWindow?.(window);
          if (current?.error || current?.context !== validated.context) throw new SessionError('task_scope_lost');
          if (Date.now() >= deadline) throw new FileError('file_timeout');
          if (!create) checkState();
          if (!runtime.canDispatch(model)) throw new SessionError('model_unavailable');
          files.claim(prepared.map(file => file.id), { owner: create ? 'new' : params.id, context: validated.context,
            fresh: create, acceptsImages: runtime.acceptsImages?.(model) === true });
        }
        const row = create ? write.create({ provider: params.provider, id: params.model,
          ...(params.account === undefined ? {} : { profileId: params.account }) }, params.reasoning) : { id: params.id };
        const scope = kept || (window ? { window, context: validated.context } : null);
        if (scope) taskScopes.set(row.id, scope);
        if (mode) {
          checkState();
          if (Date.now() >= deadline) throw new SessionError('deadline');
          const current = session(row.id);
          const context = scope ? { taskContext: scope.context, ...(attachmentOwner ? { attachmentOwner } : {}),
            async validateTaskScope() {
              const live = await taskWindow?.(scope.window);
              if (live?.error || live?.context !== scope.context) throw new SessionError('task_scope_lost');
            } } : null; // Explicit CLI text-only: never inherit a prior GUI Resume window.
          const status = current[mode === 'queue' ? 'enqueue' : 'steer']({ requestId, text: params.text,
            tabs: validated.tabs, files: prepared.map(file => file.id) }, context, validated.context, release);
          handedOff = true;
          return { id: row.id, pendingId: requestId, status };
        }
        let runId;
        try {
          runId = write.start(row.id, params.text, { taskContext: scope.context, ...(attachmentOwner ? { attachmentOwner } : {}) }, validated.tabs,
            prepared.map(file => file.id), scope.context);
        } catch (error) {
          // A created conversation is inspectable even if synchronous start fails.
          error.sessionId = row.id;
          throw error;
        }
        // Includes interruption before beginBrowserTurn and preparation/start
        // errors; consumed refs are already gone, so release is idempotent.
        void sessions.get(row.id).active.then(release, release);
        handedOff = true;
        return { id: row.id, runId, status: 'accepted', window, ...(prepared.length ? { files: prepared } : {}) };
      } finally { if (!handedOff) await release(); if (!create) taskStarting.delete(params.id); }
    },
    async pending({ id, action, pending }, { deadline }) {
      if (!store.db.prepare('SELECT id FROM sessions WHERE id=?').get(id)) throw new SessionError('session_not_found');
      const current = sessions.get(id);
      if (action === 'list') {
        if (current) return { id, ...current.pendingState() };
        const delivered = new Set(store.messages(id).flatMap(item => item.delivery?.id ? [item.delivery.id] : []));
        const items = store.pendingMessages(id).filter(item => !delivered.has(item.id));
        return { id, pending: items.map(item => publicPending(item, false)), held: items.length ? 'restart' : null };
      }
      if (action === 'cancel') { session(id).cancelPending(pending); return { id, ...session(id).pendingState() }; }
      const scope = taskScopes.get(id);
      // Stored queues cannot distinguish a former private task from a GUI queue.
      // CLI never invents a browser scope after process loss; GUI can recover explicitly.
      if (!current || current.held === 'restart' && !scope) throw new SessionError('task_scope_lost');
      if (scope) {
        const live = await taskWindow?.(scope.window);
        if (live?.error || live?.context !== scope.context) throw new SessionError('task_scope_lost');
      }
      if (Date.now() >= deadline) throw new SessionError('deadline');
      current.resume();
      return { id, ...current.pendingState() };
    },
    result(id, runId) {
      if (!store.db.prepare('SELECT id FROM sessions WHERE id=?').get(id)) throw new SessionError('session_not_found');
      const result = sessions.get(id)?.runResults.get(runId);
      return result ? { ...result } : { id, runId, outcome: 'unavailable', answer: '', truncated: false };
    },
  });
  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };
  async function body(req) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Expected JSON');
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 128 * 1024) throw new Error('Request too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  async function bytes(req, limit) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > limit) throw new FileError('too_large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  // The browser's PDF reader opens a staged PDF once, by an unguessable key,
  // in an anonymous hidden browser; it cannot send the bearer token.
  // CLI admission has one deadline for all files. Leave 500ms between the
  // parent and bridge timers, and another 1000ms for reply/staging cleanup.
  // GUI uploads have no admission deadline and retain their existing budgets.
  const fileReaderBudget = deadline => {
    if (deadline === undefined) return { args: {}, timeout: 45000 };
    const remaining = Math.floor(deadline - Date.now());
    if (!Number.isFinite(remaining) || remaining <= 1500) throw new FileError('file_timeout');
    const timeoutMs = Math.min(40000, remaining - 1500);
    return { args: { timeoutMs }, timeout: timeoutMs + 500 };
  };
  const readPdf = (context, deadline) => key => {
    if (!runtime.browser) throw new FileError('pdf_unavailable');
    const budget = fileReaderBudget(deadline);
    return runtime.browser.request('pdf-text', context, { url: `${origin}/pdf/${key}`, ...budget.args }, { timeout: budget.timeout })
      .catch(() => { throw new FileError('pdf_unreadable'); });
  };
  const readImage = (context, deadline) => key => {
    if (!runtime.browser) throw new FileError('image_unreadable');
    const budget = fileReaderBudget(deadline);
    return runtime.browser.request('image-decode', context, { url: `${origin}/pdf/${key}`, ...budget.args }, { timeout: budget.timeout })
      .catch(() => { throw new FileError('image_unreadable'); });
  };
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) return json(res, 403, { error: 'Origin rejected' });
    const url = new URL(req.url, origin), path = url.pathname;
    if (req.method === 'GET' && path.startsWith('/pdf/')) {
      // Served to Firefox's PDF viewer, which needs its own document policy.
      const pdf = files.takeReader(path.slice('/pdf/'.length));
      if (!pdf) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': sniffType(pdf) || 'application/pdf', 'Content-Length': pdf.length, 'Content-Disposition': 'inline' });
      return res.end(pdf);
    }
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'");
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      res.writeHead(200, { 'Content-Type': type });
      return res.end(readFileSync(new URL(file, import.meta.url)));
    }
    if (!authorized(req.headers.authorization?.replace(/^Bearer /, ''))) return json(res, 401, { error: 'Authentication required' });
    try {
      if (req.method === 'GET' && path === '/api/models') return json(res, 200, runtime.catalog());
      if (req.method === 'GET' && path === '/api/auth') return json(res, 200, authSnapshot());
      if (req.method === 'POST' && path.startsWith('/api/auth/')) {
        if (!runtime.auth) throw new Error('Authentication storage unavailable');
        const input = await body(req);
        if (path === '/api/auth/login') {
          await loginAccount(input.profileId);
        } else if (path === '/api/auth/cancel') await cancelAccountLogin();
        else if (path === '/api/auth/select') await selectAccount(input.profileId);
        else if (path === '/api/auth/logout') await logoutAccount(input.profileId);
        else if (path === '/api/auth/models') await runtime.refreshChatGPTModels();
        else if (path === '/api/auth/acknowledge') store.setPreference('chatgpt-plan-notice', 'acknowledged');
        else return json(res, 404, { error: 'Not found' });
        return json(res, 200, authSnapshot());
      }
      if (req.method === 'GET' && path === '/api/sessions') return json(res, 200, store.list());
      if (req.method === 'GET' && path === '/api/search') {
        // Stored conversations only, matched here; a panel that stopped waiting
        // (a newer query) stops the search too.
        const stopped = new AbortController();
        res.on('close', () => { if (!res.writableEnded) stopped.abort(); });
        const result = await store.search(url.searchParams.get('q'), { order: url.searchParams.get('order') || 'desc',
          after: url.searchParams.get('after'), signal: stopped.signal });
        return result ? json(res, 200, result) : undefined;
      }
      // The level a new conversation starts at, and what a message sent while a
      // response runs does (Aside's follow-up behavior), kept across panels,
      // windows and restarts.
      if (req.method === 'GET' && path === '/api/defaults') return json(res, 200, readDefaults());
      if (req.method === 'POST' && path === '/api/defaults') {
        const input = await body(req);
        if (input.followUp !== undefined && input.thinkingLevel === undefined) {
          if (!FOLLOW_UPS.includes(input.followUp)) return json(res, 400, { error: '응답 중 메시지 설정 값이 올바르지 않아요.', code: 'request_failed' });
          return json(res, 200, { followUp: saveDefault("follow-up", input.followUp).followUp });
        }
        const { thinkingLevel } = input;
        if (!isLevel(thinkingLevel)) return json(res, 400, { error: '추론 강도 값이 올바르지 않아요.', code: 'reasoning_unsupported' });
        return json(res, 200, { thinkingLevel: saveDefault("reasoning", thinkingLevel).thinkingLevel });
      }
      if (req.method === 'POST' && path === '/api/files') {
        // Raw bytes of one picked file; name and draft owner travel in the query.
        const owner = url.searchParams.get('owner'), context = url.searchParams.get('context');
        if (owner !== 'new') store.get(owner);
        let aborted = false;
        res.on('close', () => { if (!res.writableEnded) aborted = true; });
        const data = await bytes(req, FILE_LIMITS.pdf);
        const file = await files.stage({ owner, context, name: url.searchParams.get('name'),
          declaredType: String(req.headers['content-type'] || '').split(';')[0].trim(), bytes: data, readPdf: readPdf(context) });
        if (aborted) { files.release([file.id]); return; }
        return json(res, 201, file);
      }
      if (req.method === 'POST' && path === '/api/files/release') {
        files.release((await body(req)).ids);
        return json(res, 200, { ok: true });
      }
      const sent = /^\/api\/sessions\/([a-f0-9-]{36})\/files\/([a-f0-9]{32})$/.exec(path);
      if (req.method === 'GET' && sent && FILE_ID.test(sent[2])) {
        // Only image bytes are served back, for the sent message's preview.
        const stored = store.readFile(sent[1], { id: sent[2], kind: 'image' });
        const type = stored && sniffType(stored.bytes);
        if (!type?.startsWith('image/')) return json(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': stored.bytes.length, 'Content-Disposition': 'inline' });
        return res.end(stored.bytes);
      }
      if (req.method === 'GET' && path === '/api/connections') return json(res, 200, runtime.connections.snapshot());
      if (req.method === 'POST' && path === '/api/connections') {
        const input = await body(req);
        if (input.remove) await removeConnection(input.remove);
        else await addConnection(input);
        return json(res, 200, runtime.connections.snapshot());
      }
      if (req.method === 'POST' && path === '/api/keys') {
        const { provider, key } = await body(req);
        await setProviderKey(provider, key);
        return json(res, 200, { ok: true, persistent: runtime.connections?.snapshot().persistent === true });
      }
      if (req.method === 'POST' && path === '/api/sessions') {
        const { model, thinkingLevel } = await body(req);
        return json(res, 201, write.create(model, thinkingLevel));
      }
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof FileError) {
        // An oversized body is not drained; the connection closes after the answer.
        if (error.code === 'too_large') { res.setHeader('Connection', 'close'); res.on('finish', () => req.destroy()); }
        if (!res.headersSent) json(res, error.code === 'too_large' ? 413 : 400, { error: FILE_ERRORS[error.code] || FILE_ERRORS.upload_failed, code: error.code });
        return;
      }
      if (Object.hasOwn(searchErrors, error?.code)) return json(res, 400, { error: searchErrors[error.code], code: error.code });
      if (error instanceof SessionError && error.code === 'reasoning_unsupported') return json(res, 400, { error: '이 모델은 고른 추론 강도를 지원하지 않아요.', code: error.code });
      const code = Object.hasOwn(authErrors, error?.code) ? error.code : 'request_failed';
      return json(res, 400, { error: authErrors[code] || '요청을 처리하지 못했어요. 입력과 모델 설정을 확인해 주세요.', code });
    }
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/agents/chat' || req.headers.host !== new URL(origin).host || req.headers.origin !== origin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws));
  });
  sockets.on('connection', ws => {
    let authenticated = false, current = null, unsubscribe, browserContext;
    const timeout = setTimeout(() => ws.close(1008, 'Authentication required'), 5000);
    const send = data => {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.close(1013, 'Reconnect to resume'); return; }
      ws.send(JSON.stringify(data));
    };
    ws.on('error', () => {});
    ws.on('message', bytes => {
      let command;
      try {
        command = JSON.parse(bytes.toString());
        if (!authenticated) {
          if (command.type !== 'auth' || !authorized(command.token)) return ws.close(1008, 'Authentication required');
          authenticated = true;
          browserContext = typeof command.context === 'string' && command.context.length <= 64 ? command.context : undefined;
          clearTimeout(timeout);
          send({ op: 'ready', protocolVersion: 1 });
          return;
        }
        if (command.type === 'subscribe') {
          const next = session(command.sessionId);
          unsubscribe?.();
          current = next;
          // Snapshot + listener registration occur in one synchronous turn:
          // completed history and active partial cannot race a new delta.
          send(current.snapshot());
          unsubscribe = current.subscribe(send);
        } else if (command.type === 'prompt' && current) {
          write.start(current.id, command.text, browserContext, command.tabs, command.files);
        } else if (command.type === 'edit' && current) {
          current.edit({ revision: command.revision, index: command.index, text: command.text }, browserContext);
        } else if (command.type === 'branch' && current) {
          // The new conversation exists before this answer; the panel opens it.
          const created = current.branch({ revision: command.revision, index: command.index, requestId: command.requestId });
          send({ op: 'branched', requestId: command.requestId, session: created });
        } else if (command.type === 'compact' && current) {
          current.compact({ revision: command.revision, instructions: command.instructions });
        } else if (command.type === 'reasoning' && current) {
          // Applied from the next request; every subscriber gets a settings event.
          // As in Aside, an accepted change is also where new conversations start;
          // a refused one throws first and changes neither.
          changeReasoning(current, command.level, command.requestId);
        } else if (command.type === 'model' && current) {
          // Aside's model change in a conversation: checked, then stored with
          // the level it starts at, and sent to every subscriber as a settings
          // event; the next request uses it. A refused one changes nothing.
          current.setModel(command.model, command.requestId);
        } else if ((command.type === 'queue' || command.type === 'steer') && current) {
          // Stored before this answer, which names the request it accepted;
          // every subscriber gets the conversation's pending list.
          const input = { requestId: command.requestId, text: command.text, tabs: command.tabs, files: command.files };
          const mode = command.type === 'queue' ? current.enqueue(input, browserContext) : current.steer(input, browserContext);
          send({ op: 'accepted', requestId: command.requestId, mode });
        } else if (command.type === 'pending' && current) {
          // A message not delivered yet: removed, turned into a steer, all of
          // them removed, or a paused queue resumed from this window.
          if (command.action === 'cancel') current.cancelPending(command.id);
          else if (command.action === 'steer') current.promotePending(command.id);
          else if (command.action === 'clear') current.clearPending();
          else if (command.action === 'resume') current.resume(browserContext);
          else throw new Error('Unknown command');
        } else if (command.type === 'interrupt' && current) {
          write.stop(current.id);
        } else throw new Error('Unknown command');
      } catch (error) {
        // A refused attachment names its reason; the panel restores the draft.
        send({ op: 'error', message: '요청을 처리하지 못했어요. 대화를 다시 열어 주세요.',
          ...(command?.type === 'branch' ? { command: 'branch', requestId: command.requestId } : {}),
          ...(command?.type === 'reasoning' ? { command: 'reasoning', requestId: command.requestId } : {}),
          ...(command?.type === 'model' ? { command: 'model', requestId: command.requestId } : {}),
          ...(command?.type === 'queue' || command?.type === 'steer' ? { command: command.type, requestId: command.requestId } : {}),
          ...(command?.type === 'pending' ? { command: 'pending', action: command.action, id: command.id } : {}),
          ...(error instanceof FileError || error instanceof SessionError ? { code: error.code } : {}) });
      }
    });
    ws.on('close', () => { clearTimeout(timeout); unsubscribe?.(); });
  });
  return {
    write,
    task,
    read: conversationReader(store, sessions, runtime, accountSnapshot, () => readState, readDefaults),
    async listen(port = 43128, host = '127.0.0.1') {
      try {
        await runtime.init?.();
        await new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, done); });
      } catch (error) {
        readState = 'failed';
        throw error;
      }
      // Firefox connects to the local service; production packaging is pending.
      origin = `http://127.0.0.1:${server.address().port}`;
      readState = 'ready';
      return { origin, token };
    },
    async close() {
      readState = 'stopping';
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      await Promise.all([...sessions.values()].map(value => value.close()));
      await runtime.close?.();
      await new Promise(done => server.close(done));
      store.close();
      readState = 'closed';
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = resolve(process.env.BESIDE_DATA_DIR || '.data');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const authentication = process.env.BESIDE_AUTH_MODE === 'disabled'
    ? { auth: null, openAuthorizationUrl: null }
    : await (await import('./auth/native.mjs')).createNativeAuthentication({ directory });
  const app = createConversationServer({ directory,
    runtime: new ModelRuntime({ auth: authentication.auth, connectionVault: authentication.connectionVault }), openAuthorizationUrl: authentication.openAuthorizationUrl });
  const port = Number(process.env.BESIDE_PORT || 43128);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
  const { origin, token } = await app.listen(port, process.env.BESIDE_BIND || '127.0.0.1');
  writeFileSync(process.env.BESIDE_CONNECTION_FILE || join(directory, 'connection.json'), JSON.stringify({ origin, token }), { mode: 0o600 });
  console.log(`Beside conversation service listening at ${origin}`);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await app.close();
  });
}
