import { randomUUID } from 'node:crypto';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { FileError, publicFile } from './attachments.mjs';
import { contextMessages, contextTokens, planCompaction, summaryInput, compactionRecord, requestTokens, AUTO_COMPACTIONS_PER_RUN } from './compaction.mjs';
import { isLevel, normalizeLevel, defaultLevel } from './panel/thinking-levels.mjs';

// A refused conversation command with a reason the panel can show.
export class SessionError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function publicMessage(message) {
  // Diagnostics can include raw provider response bodies, headers and stacks.
  const { diagnostics: _diagnostics, ...clean } = message;
  return message.errorMessage === undefined ? clean : {
    ...clean, errorMessage: message.stopReason === 'aborted'
      ? '응답이 중단됐어요.' : '모델 요청을 완료하지 못했어요. 연결 설정을 확인해 주세요.',
  };
}

const REQUEST_ID = /^[\w-]{8,64}$/, PENDING_LIMIT = 20;

// What a window shows of a message not delivered yet: a bounded preview, never file content.
export function publicPending(item, sending) {
  return { id: item.id, mode: item.mode, text: item.text.slice(0, 500), files: item.files.map(file => ({ name: file.name, kind: file.kind })),
    tabs: item.tabs.length, createdAt: item.createdAt, ...(sending ? { sending: true } : {}) };
}

// A model a conversation can be asked to use, as the panel names it: a ChatGPT
// model also names its account. Whether it can be used is the runtime's check.
export function modelSelection(input) {
  const named = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
  if (!named(input?.provider) || !named(input?.id) || input.provider === 'beside-chatgpt' && !named(input.profileId)) throw new SessionError('model_unavailable');
  return { provider: input.provider, id: input.id, ...(input.provider === 'beside-chatgpt' ? { profileId: input.profileId } : {}) };
}
const sameModel = (a, b) => a?.provider === b?.provider && a?.id === b?.id && a?.profileId === b?.profileId;

// A finished answer: an assistant record without tool calls, not followed by a tool result.
export function branchPoint(records, index) {
  const record = Number.isSafeInteger(index) && index >= 0 ? records[index] : null;
  if (record?.role !== 'assistant' || record.stopReason === 'toolUse') return false;
  if (Array.isArray(record.content) && record.content.some(block => block?.type === 'toolCall')) return false;
  return records[index + 1]?.role !== 'toolResult';
}

export class AgentSession {
  constructor(store, id, createAgent, { files = null } = {}) {
    this.store = store;
    this.id = id;
    this.files = files;
    this.listeners = new Set();
    this.seq = 0;
    this.runId = null;
    // Bounded in-process run receipts, independent of the latest GUI turn.
    this.runResults = new Map();
    this.partial = null;
    this.active = null;
    this.activeTool = null;
    const records = store.messages(id);
    // The model the running request or summary started with; the next one
    // may already be another (see setModel).
    this.activeModel = null;
    this.agent = createAgent({ model: store.get(id).model, messages: this.history(records), sessionId: id,
      readFile: file => store.readFile(id, file) });
    this.compacting = null;
    // A summary made inside a running response because its next request
    // would not fit (see beforeRequest); the response goes on after it.
    this.autoCompacting = null;
    this.autoCompactions = 0;
    this.autoStop = null;
    this.requestsSent = 0;
    this.branches = new Map();
    // Aside's queued and steering messages. Each is kept until its user message
    // is in the transcript, which names it; one found there was delivered and is
    // never sent again. Kept from an earlier process, they wait for the user.
    this.delivered = new Set(records.flatMap(message => message.role === 'user' && typeof message.delivery?.id === 'string' ? [message.delivery.id] : []));
    const kept = store.pendingMessages(id);
    this.pending = kept.filter(item => !this.delivered.has(item.id)).map(item => ({ ...item, mode: 'queue' }));
    if (this.pending.length !== kept.length || kept.some(item => item.mode !== 'queue')) store.setPendingMessages(id, this.pending);
    this.held = this.pending.length ? 'restart' : null;
    this.contexts = new Map();
    this.pendingReleases = new Map();
    this.resumeContext = undefined;
    this.dispatching = null;
    this.closing = false;
    this.unsubscribe = this.agent.subscribe(event => this.onAgentEvent(event));
    // pi asks before every model request of a response, the first included.
    this.agent.prepareRequest = (request, signal) => this.beforeRequest(request, signal);
  }

  snapshot() {
    return { op: 'snapshot', protocolVersion: 1, runId: this.runId, seq: this.seq,
      session: this.store.get(this.id), messages: this.store.messages(this.id).map(publicMessage), partial: this.partial, activeTool: this.activeTool,
      compacting: Boolean(this.compacting), ...(this.autoCompacting ? { autoCompacting: true } : {}),
      ...(this.activeModel ? { activeModel: this.activeModel } : {}), ...this.pendingState() };
  }

  // The model's history follows the latest compaction; the transcript keeps
  // everything. Each ChatGPT answer names its account: one stored before the
  // model could change names none and came from the conversation's account
  // then, kept when its model first changed (or the account it uses now).
  history(records) {
    const account = this.store.legacyProfile(this.id) ?? this.store.get(this.id).model.profileId;
    return contextMessages(records).map(publicMessage).map(message => message.role === 'assistant' && message.provider === 'beside-chatgpt' &&
      message.profileId === undefined && typeof account === 'string' ? { ...message, profileId: account } : message);
  }

  pendingState() { return { pending: this.pending.map(item => publicPending(item, item.id === this.dispatching)), held: this.held }; }
  emitPending() { this.emit({ type: 'pending', ...this.pendingState() }); }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    const packet = { op: 'event', protocolVersion: 1, runId: this.runId, seq: ++this.seq, event };
    for (const listener of this.listeners) listener(packet);
  }

  onAgentEvent(event) {
    if (event.type === 'tool_execution_start') {
      this.activeTool = { id: event.toolCallId, name: event.toolName };
      this.emit({ type: 'tool_progress', tool: this.activeTool });
    } else if (event.type === 'tool_execution_end') {
      if (this.activeTool?.id === event.toolCallId) {
        this.activeTool = null;
        this.emit({ type: 'tool_progress', tool: null });
      }
    } else if (event.type === 'message_end') {
      // A response stopped before a request because it could not be made to fit
      // says why, and whether earlier requests of it (and their tools) ran.
      if (event.message.role === 'assistant' && event.message.stopReason === 'error' && this.autoStop && event.message.errorCode === undefined) {
        event.message.errorCode = 'context_full'; event.message.contextFull = this.autoStop;
      }
      // A ChatGPT answer names the account it came from, in pi's history too.
      if (event.message.role === 'assistant' && typeof this.activeModel?.profileId === 'string' && event.message.provider === this.activeModel.provider &&
          event.message.profileId === undefined) event.message.profileId = this.activeModel.profileId;
      // Provider errors may echo authorization material or raw request details.
      // Keep a useful status without persisting/broadcasting an untrusted error.
      const message = this.outputMessage(event.message);
      if (message.role === 'assistant' && message.stopReason !== 'toolUse') {
        const result = this.runResults.get(this.runId);
        if (result) {
          const text = Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text).join('') : '';
          let answer = '', bytes = 0;
          for (const char of text) { const size = Buffer.byteLength(char); if (bytes + size > 32768) break; answer += char; bytes += size; }
          result.answer = answer; result.truncated = answer.length < text.length;
        }
      }
      // Awaited by pi before the run settles. A persistence error fails the run.
      this.store.append(this.id, message);
      this.partial = null;
      if (event.message.role === 'assistant' && event.message.stopReason === 'error') this.failed = true;
      if (event.message.role === 'assistant' && event.message.stopReason === 'aborted') this.interrupted = true;
      this.emit({ type: 'message_end', message });
      if (message.role === 'user' && typeof message.delivery?.id === 'string') this.markDelivered(message.delivery.id);
    } else if (event.type === 'message_start' && event.message.role === 'assistant') {
      this.partial = structuredClone(this.outputMessage(event.message));
      this.emit({ type: 'message_start', message: this.partial });
    } else if (event.type === 'message_update') {
      this.partial = structuredClone(this.outputMessage(event.message));
      const update = event.assistantMessageEvent;
      // No repeated full partial or provider request data in delta packets.
      if (['text_delta', 'thinking_delta'].includes(update.type)) {
        this.emit({ type: 'message_delta', kind: update.type, contentIndex: update.contentIndex, delta: update.delta });
      }
    }
  }

  outputMessage(value) {
    const message = publicMessage(value);
    // pi requires numeric rates internally. Never display or persist missing prices as zero.
    if (message.role === 'assistant' && message.usage && this.agent.priceKnown?.() === false) {
      message.usage = { ...message.usage, cost: null };
    }
    return message;
  }

  // The checks every message gets, sent now or later; true when it names files.
  checkMessage(text, tabs, files) {
    const withFiles = Array.isArray(files) && files.length > 0;
    if (typeof text !== 'string' || text.length > 100000 || !text.trim() && !withFiles) throw new Error('Enter a message (maximum 100,000 characters)');
    if (tabs !== undefined && !(Array.isArray(tabs) && tabs.length <= 5 && tabs.every(ref => typeof ref === 'string' && /^[\w-]{1,64}$/.test(ref)))) throw new Error('Attach at most five tabs');
    if (files !== undefined && !Array.isArray(files) || withFiles && !this.files) throw new FileError('file_unavailable');
    return withFiles;
  }

  // Only files uploaded from this window for this conversation (or for the new
  // conversation draft this first message created) can be sent with it. Its
  // images must be readable by the model it goes to: the conversation's model
  // for a new request, the running request's for a steer.
  claimFiles(files, browserContext, { steer = false } = {}) {
    return this.files.claim(files, { owner: this.id, context: browserContext,
      fresh: this.store.messages(this.id).length === 0, acceptsImages: this.agent.acceptsImages?.(steer ? undefined : this.nextModel()) === true });
  }

  // The model the next request goes to. A request already running may still
  // be on the one it started with (see setModel).
  nextModel() { return this.store.get(this.id).model; }

  start(text, browserContext, tabs, files, fileContext = browserContext) {
    const withFiles = this.checkMessage(text, tabs, files);
    if (this.active) throw new Error('Wait for the current response to finish stopping');
    if (tabs?.length && this.agent.acceptsTabs?.(this.nextModel()) === false) throw new SessionError('tools_unsupported');
    const staged = withFiles ? this.claimFiles(files, fileContext) : [];
    return this.run(text, browserContext, { tabRefs: tabs, staged });
  }

  // Aside's Queue and Steer, for a message sent while a response runs. Queue
  // keeps it, in order, and sends it as its own request once nothing is running.
  // Steer joins the running response at its next step: pi delivers it after
  // the tool calls already asked for finish, before the model is asked again.
  // Either is stored, with its files' content, before the request is answered;
  // a repeated request ID changes nothing.
  enqueue(input, browserContext, fileContext = browserContext, release) { return this.accept('queue', input, browserContext, fileContext, release); }
  steer(input, browserContext, fileContext = browserContext, release) { return this.accept('steer', input, browserContext, fileContext, release); }

  accept(mode, { requestId, text, tabs, files } = {}, browserContext, fileContext = browserContext, release) {
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new SessionError('queue_invalid');
    const existing = this.pending.find(item => item.id === requestId);
    if (existing || this.delivered.has(requestId)) return existing ? existing.mode : 'delivered';
    const withFiles = this.checkMessage(text, tabs, files);
    if (mode === 'steer') {
      // An attached tab is read when a request starts; a steer joins one already running.
      if (tabs?.length) throw new SessionError('steer_tabs');
      this.canSteer();
    } else if (tabs?.length && this.agent.acceptsTabs?.(this.nextModel()) === false) throw new SessionError('tools_unsupported');
    if (this.pending.length >= PENDING_LIMIT) throw new SessionError('queue_full');
    const staged = withFiles ? this.claimFiles(files, fileContext, { steer: mode === 'steer' }) : [];
    if (staged.length) this.store.saveFiles(this.id, staged);
    const item = { id: requestId, mode, text, files: staged.map(publicFile), tabs: tabs ? [...tabs] : [], createdAt: Date.now() };
    try { this.store.setPendingMessages(this.id, [...this.pending, item]); }
    catch { this.store.dropFiles(this.id, item.files); throw new SessionError('queue_failed'); }
    if (staged.length) this.files.drop(staged);
    this.pending.push(item);
    // Private task objects and explicit null (CLI text-only) stay process-local.
    // GUI undefined still permits its existing Resume-window fallback.
    if (browserContext !== undefined) this.contexts.set(item.id, browserContext);
    if (release) this.pendingReleases.set(item.id, release);
    if (mode === 'steer') this.agent.steer(this.pendingMessage(item));
    this.emitPending();
    this.drain();
    return mode;
  }

  // Only a model response that is running and not stopping can take a steer.
  canSteer() {
    if (!this.active || this.compacting || this.interrupted || !this.agent.steer) throw new SessionError('steer_unavailable');
  }

  // The user message a pending one becomes; the transcript keeps its ID.
  pendingMessage(item, attachments) {
    return { role: 'user', content: item.text.trim() ? [{ type: 'text', text: item.text }] : [], ...(attachments?.length ? { attachments } : {}),
      ...(item.files.length ? { files: item.files } : {}), delivery: { id: item.id, mode: item.mode }, timestamp: Date.now() };
  }

  // Its user message is already stored: a crash before this update is
  // reconciled from the transcript when the conversation opens again.
  markDelivered(id) {
    this.delivered.add(id); this.contexts.delete(id);
    // A steer has no browser refs; a queued turn keeps its refs until endBrowserTurn.
    if (this.pending.find(item => item.id === id)?.mode === 'steer') this.releasePending(id);
    if (this.dispatching === id) this.dispatching = null;
    const rest = this.pending.filter(item => item.id !== id);
    if (rest.length === this.pending.length) return;
    this.pending = rest;
    try { this.store.setPendingMessages(this.id, rest); } catch { /* reconciled on open */ }
    this.emitPending();
  }

  // The next queued message goes as its own request once nothing runs, with
  // its own tabs read then and the reasoning level of that moment. A paused
  // queue (stopped, failed, restarted, model not ready) waits for the user.
  drain() {
    if (this.closing || this.active || this.compacting || this.held || !this.pending.length) return;
    if (this.agent.canDispatch && !this.agent.canDispatch(this.nextModel())) { this.held = 'model_not_ready'; this.emitPending(); return; }
    const item = this.pending[0];
    if (item.tabs.length && this.agent.acceptsTabs?.(this.nextModel()) === false) { this.held = 'model_not_ready'; this.emitPending(); return; }
    this.dispatching = item.id;
    this.run(item.text, this.contexts.has(item.id) ? this.contexts.get(item.id) : this.resumeContext, { tabRefs: item.tabs, stored: item.files, delivery: { id: item.id, mode: 'queue' } });
    this.emitPending();
  }

  // When a response ends, a steer it did not reach is not lost: it goes first
  // in the queue, sent next unless the response was stopped or failed, which
  // pauses whatever is left.
  settlePending(status) {
    this.agent.clearSteeringQueue?.();
    this.dispatching = null;
    const steers = this.pending.filter(item => item.mode === 'steer'), pause = status !== 'idle' && this.pending.length > 0 && !this.held;
    if (steers.length) {
      this.pending = [...steers.map(item => ({ ...item, mode: 'queue' })), ...this.pending.filter(item => item.mode !== 'steer')];
      try { this.store.setPendingMessages(this.id, this.pending); } catch { /* the stored order still holds every message */ }
    }
    if (pause) this.held = status;
    if (steers.length || pause) this.emitPending();
  }

  // Aside's Resume: a paused queue continues from its first message.
  resume(browserContext) {
    if (!this.held) return;
    this.held = null;
    if (browserContext !== undefined) this.resumeContext = browserContext;
    this.emitPending();
    this.drain();
  }

  // Aside's Steer on a queued message: it joins the running response instead.
  promotePending(id) {
    const item = this.pending.find(entry => entry.id === id);
    if (!item || item.id === this.dispatching) throw new SessionError('pending_gone');
    if (item.mode === 'steer') return;
    if (item.tabs.length) throw new SessionError('steer_tabs');
    this.canSteer();
    // Its images were checked against the model the next request goes to; a
    // steer goes to the running request's, which may not read them.
    if (item.files.some(file => file.kind === 'image') && this.agent.acceptsImages && this.agent.acceptsImages() !== true) throw new FileError('images_unsupported');
    const next = this.pending.map(entry => entry === item ? { ...entry, mode: 'steer' } : entry);
    this.store.setPendingMessages(this.id, next);
    this.pending = next;
    this.agent.steer(this.pendingMessage(next.find(entry => entry.id === id)));
    this.emitPending();
  }

  // Removes messages not delivered yet, with the content kept for them. The
  // one whose request is starting is past removing; stopping is the way.
  cancelPending(id) {
    if (!this.pending.some(item => item.id === id) || id === this.dispatching) throw new SessionError('pending_gone');
    this.removePending(item => item.id === id);
  }
  clearPending() { this.removePending(item => item.id !== this.dispatching); }
  removePending(match) {
    const removed = this.pending.filter(match);
    if (!removed.length) return;
    const rest = this.pending.filter(item => !removed.includes(item));
    this.store.setPendingMessages(this.id, rest);
    this.pending = rest;
    if (removed.some(item => item.mode === 'steer')) {
      // pi's own steering queue is rebuilt without them. Nothing can take a
      // steer in between: pi reads its queue and stores what it took in one turn.
      this.agent.clearSteeringQueue?.();
      for (const item of rest) if (item.mode === 'steer') this.agent.steer(this.pendingMessage(item));
    }
    for (const item of removed) { this.contexts.delete(item.id); this.releasePending(item.id); this.store.dropFiles(this.id, item.files); }
    if (!rest.length) this.held = null;
    this.emitPending();
  }

  releasePending(id) {
    const release = this.pendingReleases.get(id);
    this.pendingReleases.delete(id);
    return release ? Promise.resolve().then(release).catch(() => {}) : Promise.resolve();
  }

  // Aside's "Edit message": the conversation continues from the history before
  // the edited question plus the new question; the answer and everything after
  // it leave the model's context. Applied once, for the revision the panel saw,
  // and only after every check passed; the replaced history is archived.
  edit({ revision, index, text } = {}, browserContext) {
    if (this.active) throw new SessionError('busy');
    if (!this.agent.replaceHistory || !this.agent.continue) throw new SessionError('edit_unavailable');
    if (!Number.isSafeInteger(revision) || revision !== this.store.get(this.id).revision) throw new SessionError('stale_revision');
    const history = this.store.messages(this.id);
    const original = Number.isSafeInteger(index) && index >= 0 ? history[index] : null;
    if (original?.role !== 'user') throw new SessionError('edit_unavailable');
    const files = Array.isArray(original.files) ? original.files.slice(0, 5) : [];
    if (typeof text !== 'string' || text.length > 100000 || !text.trim() && !files.length) throw new Error('Enter a message (maximum 100,000 characters)');
    // The question keeps its stored files and sends their content again.
    if (files.some(file => !this.store.hasFile(this.id, file))) throw new FileError('file_unavailable');
    if (files.some(file => file.kind === 'image') && this.agent.acceptsImages?.(this.nextModel()) !== true) throw new FileError('images_unsupported');
    if (this.agent.canDispatch && !this.agent.canDispatch(this.nextModel())) throw new SessionError('model_not_ready');
    // Spent tab references are never replayed: the cards stay, unread.
    const tabs = (Array.isArray(original.attachments) ? original.attachments.slice(0, 5) : [])
      .map(tab => ({ ...tab, available: false, reason: 'edited' }));
    const message = { role: 'user', content: text.trim() ? [{ type: 'text', text }] : [], ...(tabs.length ? { attachments: tabs } : {}),
      ...(files.length ? { files } : {}), timestamp: Date.now() };
    return this.run(text, browserContext, { revise: () => {
      // Browser preparation can fail or be cancelled; until it succeeds the
      // transcript and editor stay untouched. Reserve the run before awaiting it.
      if (files.some(file => !this.store.hasFile(this.id, file))) throw new FileError('file_unavailable');
      if (this.agent.canDispatch && !this.agent.canDispatch()) throw new SessionError('model_not_ready');
      this.store.rewrite(this.id, { revision, keep: index, message });
      const messages = [...history.slice(0, index), message].map(publicMessage);
      // An edit before a compaction drops that compaction with the rest of the
      // replaced history; the model's history is derived from what remains.
      this.agent.replaceHistory(this.history(messages));
      this.emit({ type: 'revised', session: this.store.get(this.id), messages });
    } });
  }

  // The level the next request is sent with: the conversation's choice, kept
  // within what its model takes now (a conversation from before the choice
  // existed starts from off). Shown the same way by the panel.
  thinkingLevel() {
    const session = this.store.get(this.id);
    return normalizeLevel(session.thinkingLevel ?? 'off', this.agent.thinkingLevels?.(session.model) ?? ['off']);
  }

  // A per-conversation setting, applied from the next request on: a request
  // already running keeps the level it started with. Refused when the model
  // does not take the level, or its capability is not known right now.
  // The request id lets the window that asked tell its own change apart.
  setThinkingLevel(level, requestId) {
    if (!isLevel(level)) throw new SessionError('reasoning_unsupported');
    const levels = this.agent.thinkingLevels?.(this.nextModel());
    if (!levels) throw new SessionError('model_not_ready');
    if (!levels.includes(level)) throw new SessionError('reasoning_unsupported');
    const session = this.store.setThinkingLevel(this.id, level);
    this.emit({ type: 'settings', session, ...(typeof requestId === 'string' && /^[\w-]{8,64}$/.test(requestId) ? { requestId } : {}) });
    return session;
  }

  // Aside's model change in a conversation. The next request (a new message,
  // a queued one, an edited question or a summary) goes to the chosen model
  // with this conversation's whole history: its text, files, summary and
  // branch origin stay as they are. A request already running, and a steer
  // joining it, keeps the model it started with. Everything is checked before
  // anything changes: the model must be usable now, read the images of the
  // messages waiting to be sent, and fit the history when its limit is known.
  // What the history has that it cannot take is named in the answer, never
  // dropped silently. It starts at high, or the highest level it takes (Aside).
  setModel(input, requestId) {
    const model = modelSelection(input), tag = typeof requestId === 'string' && REQUEST_ID.test(requestId) ? { requestId } : {};
    const session = this.store.get(this.id);
    if (sameModel(model, session.model)) { this.emit({ type: 'settings', session, ...tag }); return session; }
    if (!this.agent.modelInfo || !this.agent.setModel) throw new SessionError('model_unavailable');
    const records = this.store.messages(this.id), info = this.agent.modelInfo(model, this.history(records));
    if (!info) throw new SessionError('model_unavailable');
    if (!info.images && this.pending.some(item => item.id !== this.dispatching && item.files.some(file => file.kind === 'image'))) throw new SessionError('pending_images');
    if (info.contextLimit && contextTokens(records) > info.contextLimit) throw new SessionError('context_too_large');
    // Between requests the agent takes it now, so a failure leaves both as they were.
    const idle = !this.active;
    if (idle) this.agent.setModel(model);
    let changed;
    try { changed = this.store.setModel(this.id, model, defaultLevel(info.levels)); }
    catch { try { if (idle) this.agent.setModel(session.model); } catch { /* the next request applies the stored model */ } throw new SessionError('model_failed'); }
    const omitted = Object.fromEntries(Object.entries(info.omitted ?? {}).filter(([, count]) => Number.isSafeInteger(count) && count > 0));
    this.emit({ type: 'settings', session: changed, ...tag, ...(Object.keys(omitted).length ? { omitted } : {}) });
    return changed;
  }

  // A change made while a request ran is taken when the next one starts.
  applyModel(model = this.nextModel()) {
    // Local capabilities can be edited without changing the conversation's ID.
    if (this.agent.setModel && (model.provider === 'beside-local' || !sameModel(model, this.agent.selection?.()))) this.agent.setModel(model);
  }

  // `stored` files were saved when a queued message was accepted; `delivery`
  // names that message in the transcript.
  run(text, browserContext, { tabRefs, staged = [], stored: kept = [], delivery = null, revise = null }) {
    // Fixed for this run, before anything can change it.
    const thinkingLevel = this.thinkingLevel();
    this.runId = randomUUID();
    const receipt = { id: this.id, runId: this.runId, outcome: 'running', answer: '', truncated: false, ...(staged.length ? { files: staged.map(publicFile) } : {}) };
    this.runResults.set(this.runId, receipt);
    while (this.runResults.size > 32) this.runResults.delete(this.runResults.keys().next().value);
    this.activeTool = null;
    this.interrupted = false;
    this.failed = false;
    this.autoCompactions = 0;
    this.autoStop = null;
    this.requestsSent = 0;
    this.partial = null;
    const session = this.store.get(this.id);
    this.store.update(this.id, { status: 'running',
      ...(session.title === '새 대화' ? { title: (text.trim() || staged[0]?.name || '').slice(0, 64) || '새 대화' } : {}) });
    // The conversation's model as it is now, kept for this whole request and
    // named to every window; a change from here on waits for the next one.
    this.activeModel = session.model;
    // Reserve synchronously, before Agent.prompt can emit or yield.
    this.active = Promise.resolve().then(async () => {
      this.applyModel(session.model);
      if (browserContext?.validateTaskScope) await browserContext.validateTaskScope();
      // Tabs picked with @ belong to this conversation; the browser spends them here.
      const attachments = !this.interrupted && this.agent.beginBrowserTurn
        ? await this.agent.beginBrowserTurn(browserContext, tabRefs?.length ? { owner: this.id, tabs: tabRefs } : undefined) : null;
      if (this.interrupted) return;
      if (this.agent.state) this.agent.state.thinkingLevel = thinkingLevel;
      // An edited question is already the transcript's last record.
      if (revise) { revise(); return this.agent.continue(); }
      // Content is stored before the message that names it; a failure fails the run.
      if (staged.length) { this.store.saveFiles(this.id, staged); this.files.drop(staged); }
      const stored = [...kept, ...staged.map(publicFile)];
      if (stored.some(file => !this.store.hasFile(this.id, file))) throw new FileError('file_unavailable');
      // A queued image was checked against the model of its time; never sent to one that cannot read it.
      if (kept.some(file => file.kind === 'image') && this.agent.acceptsImages && this.agent.acceptsImages() !== true) throw new FileError('images_unsupported');
      return this.agent.prompt(attachments?.length || stored.length || delivery
        ? { role: 'user', content: text.trim() ? [{ type: 'text', text }] : [], ...(attachments?.length ? { attachments } : {}),
          ...(stored.length ? { files: stored } : {}), ...(delivery ? { delivery } : {}), timestamp: Date.now() } : text);
    }).catch(error => {
      this.failed = true;
      this.emit({ type: 'error', message: '응답을 완료하지 못했어요. 연결 설정을 확인하고 다시 보내 주세요.',
        ...(error instanceof FileError || error instanceof SessionError ? { errorCode: error.code } : {}) });
    }).finally(() => {
      this.agent.endBrowserTurn?.();
      if (delivery && this.delivered.has(delivery.id)) this.releasePending(delivery.id);
      this.activeModel = null;
      const status = this.failed ? 'errored' : this.interrupted ? 'interrupted' : 'idle';
      this.store.update(this.id, { status });
      receipt.outcome = this.failed ? 'error' : this.interrupted ? 'interrupted' : 'completed';
      this.partial = null;
      this.active = null;
      this.activeTool = null;
      this.settlePending(status);
      this.emit({ type: 'run_end', status });
      this.drain();
    });
    this.emit({ type: 'run_start', session: this.store.get(this.id), model: this.activeModel });
    return this.runId;
  }

  // Aside's Branch on an answer: a new conversation with this one's active
  // history up to that answer (its files, compaction records and edits as they
  // are now), continuing on its own. This conversation is left as it is. Only a
  // finished answer can start one: never between a tool call and its result.
  // A repeated request (the same panel request ID) returns the same branch.
  branch({ revision, index, requestId } = {}) {
    if (typeof requestId !== 'string' || !/^[\w-]{8,64}$/.test(requestId)) throw new SessionError('branch_unavailable');
    if (this.branches.has(requestId)) return this.store.get(this.branches.get(requestId));
    const session = this.store.get(this.id);
    if (!Number.isSafeInteger(revision) || revision !== session.revision) throw new SessionError('stale_revision');
    // As in Aside, a branch is not branched again.
    if (session.parent) throw new SessionError('branch_unavailable');
    if (!branchPoint(this.store.messages(this.id), index)) throw new SessionError('branch_unavailable');
    let created;
    try { created = this.store.branch(this.id, { revision, index }); }
    catch (error) { throw new SessionError(error.code === 'stale_revision' ? 'stale_revision' : 'branch_failed'); }
    if (this.branches.size >= 32) this.branches.delete(this.branches.keys().next().value);
    this.branches.set(requestId, created.id);
    return created;
  }

  // Aside's /compact, on request only: the conversation's own model summarizes
  // the earlier turns; once the summary is stored, later requests send it plus
  // the recent turns. Until then nothing changes, and any failure, cancellation
  // or restart leaves the previous context in use.
  compact({ revision, instructions } = {}) {
    if (this.active) throw new SessionError('busy');
    if (!Number.isSafeInteger(revision) || revision !== this.store.get(this.id).revision) throw new SessionError('stale_revision');
    if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 2000)) throw new SessionError('compact_invalid');
    if (!this.agent.summarize || !this.agent.replaceHistory) throw new SessionError('compact_unavailable');
    if (this.agent.canDispatch && !this.agent.canDispatch(this.nextModel())) throw new SessionError('model_not_ready');
    const records = this.store.messages(this.id), plan = planCompaction(records);
    if (plan.error) throw new SessionError(plan.error);
    // The summary is the conversation's model's, as it is now.
    try { this.applyModel(); } catch { throw new SessionError('model_not_ready'); }
    const focus = instructions?.trim() || undefined, controller = new AbortController(), model = this.store.get(this.id).model;
    this.compacting = { controller }; this.activeModel = model;
    this.emit({ type: 'compaction_start', model });
    this.active = (async () => {
      let code = null;
      try {
        const record = await this.summarizeEarlier(plan, records, { model, instructions: focus, signal: controller.signal });
        this.agent.replaceHistory(this.history([...records, record]));
      } catch (error) { code = error instanceof SessionError ? error.code : 'summary_failed'; }
      finally {
        this.compacting = null; this.active = null; this.activeModel = null;
        this.emit({ type: 'compaction_end', ok: code === null, ...(code ? { code } : {}) });
        // Messages queued meanwhile go after a stored summary; a failed or
        // cancelled one pauses them like a failed or stopped response.
        if (code && this.pending.length && !this.held) { this.held = code === 'cancelled' ? 'interrupted' : 'errored'; this.emitPending(); }
        this.drain();
      }
    })();
    return true;
  }

  // One summary of the earlier turns, as /compact and automatic compaction
  // make it. It is stored before it is used: a failed, cancelled, empty,
  // too long or not shorter summary, or one that cannot be saved, changes
  // nothing and the previous context stays in use.
  async summarizeEarlier(plan, records, { model, instructions, signal, auto = false }) {
    const input = await summaryInput(plan.summarize, file => this.store.readFile(this.id, file));
    if (signal.aborted) throw new SessionError('cancelled');
    let summary;
    try { summary = await this.agent.summarize(input, { instructions, previousSummary: plan.previousSummary, signal }); }
    catch (error) { throw new SessionError(signal.aborted || error?.code === 'aborted' ? 'cancelled' : 'summary_failed'); }
    if (signal.aborted) throw new SessionError('cancelled');
    if (typeof summary !== 'string' || !summary.trim()) throw new SessionError('summary_failed');
    const record = compactionRecord(plan, summary, { model, instructions, auto });
    if (record.tokensAfter >= record.tokensBefore) throw new SessionError('no_reduction');
    try { this.store.append(this.id, record, { atomic: true }); } catch { throw new SessionError('save_failed'); }
    this.emit({ type: 'compacted', message: record, index: records.length });
    return record;
  }

  // Aside's automatic compaction, asked by pi before each model request of a
  // response, once the new question, tool results and steers are in. When
  // what would be sent (system prompt, tools, messages with their files and
  // images) passes the running model's known limit, the earlier turns are
  // summarized first, as /compact does, by that model; the request then goes
  // with the summary, the turns kept and the current turn, which always stays.
  // A model whose limit is not known is never compacted on a guess. At most
  // a few times a response. If it is cancelled, fails, or the request still
  // does not fit, that request is not sent and the response stops (as in
  // Aside): the transcript, the question, what earlier requests of this
  // response answered and ran, and the waiting messages stay as they are.
  async beforeRequest(request, signal) {
    const update = await this.fitRequest(request, signal);
    this.requestsSent++;
    return update;
  }

  async fitRequest({ context }, signal) {
    const limit = this.agent.contextLimit?.();
    if (!Number.isSafeInteger(limit) || limit <= 0 || !this.agent.summarize || !this.agent.replaceHistory) return undefined;
    const convert = this.agent.convertToLlm ?? (list => list);
    // pi keeps the system prompt and the tools in the transcript's system messages.
    const size = async messages => requestTokens({ messages: await convert(messages) });
    if (await size(context.messages) <= limit) return undefined;
    const stop = code => {
      if (code === 'cancelled' || signal?.aborted) throw new SessionError('cancelled');
      this.autoStop = { reason: code, afterSteps: this.requestsSent > 0 };
      throw new SessionError(code);
    };
    if (this.autoCompactions >= AUTO_COMPACTIONS_PER_RUN) stop('limit_reached');
    const records = this.store.messages(this.id), plan = planCompaction(records);
    // Nothing earlier to summarize: the current turn alone is too large.
    if (plan.error) stop(plan.error);
    this.autoCompactions++;
    const model = this.activeModel;
    this.autoCompacting = { model };
    this.emit({ type: 'auto_compaction_start', model });
    let code = null;
    try { await this.summarizeEarlier(plan, records, { model, signal, auto: true }); }
    catch (error) { code = error instanceof SessionError ? error.code : 'summary_failed'; }
    finally {
      this.autoCompacting = null;
      this.emit({ type: 'auto_compaction_end', ok: code === null, ...(code ? { code } : {}) });
    }
    if (code) stop(code);
    // The system prompt and the tools as they are now, in one leading system
    // message: the shortened request declares them exactly as the full one would.
    const head = getCurrentSystemMessage(context.messages);
    const baseline = head ? [head] : [];
    const history = this.history(this.store.messages(this.id));
    if (await size([...baseline, ...history]) > limit) stop('still_too_large');
    // pi keeps adding this response's messages to the shortened history.
    this.agent.replaceHistory(history);
    return { context: { ...context, messages: [...baseline, ...history] } };
  }

  interrupt() {
    if (this.compacting) { this.compacting.controller.abort(); this.emit({ type: 'interrupting' }); return; }
    if (!this.active) return;
    this.interrupted = true;
    this.agent.clearAllQueues();
    this.agent.abort();
    this.emit({ type: 'interrupting' });
  }

  async close() {
    // Undelivered messages stay stored and wait for the user after a restart.
    this.closing = true;
    this.interrupt();
    await this.active;
    await Promise.all([...this.pendingReleases.keys()].map(id => this.releasePending(id)));
    this.unsubscribe();
    await this.agent.dispose?.();
  }
}
