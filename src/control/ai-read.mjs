import { setImmediate as yieldToService } from 'node:timers/promises';
import { ControlError, FRAME_LIMIT } from './protocol.mjs';
import { validate } from './registry.mjs';
import { ACCOUNT_STATES, AI_READ_COMMANDS, AI_READ_LIMITS as L, SEARCH_SKIP_REASONS, SESSION_ID, SESSION_POSITION } from './ai-read-contract.mjs';
import { appendMessageText, searchPattern, searchText, shownText } from '../panel/message-format.mjs';
import { isLevel } from '../panel/thinking-levels.mjs';

const commands = new Map(AI_READ_COMMANDS.map(entry => [entry.method, entry]));
class ReadError extends ControlError {}
const refused = reason => new ReadError('refused', undefined, { reason });
const invalid = field => new ReadError('invalid_params', undefined, field ? { field } : undefined);
const stale = () => new ReadError('stale_reference', undefined, { reason: 'stale_revision' });

function safeError(error) {
  if (error instanceof ReadError) return error;
  if (error?.code === 'stale_revision') return stale();
  if (SEARCH_SKIP_REASONS.includes(error?.code)) return refused(error.code);
  return new ReadError('internal_error');
}

function source(read) {
  try { return read(); } catch (error) { throw safeError(error); }
}

function ready(state) {
  if (state === 'ready') return;
  if (state === 'starting') throw new ReadError('service_starting');
  if (state === 'stopping' || state === 'closed') throw new ReadError('app_stopping');
  throw refused('conversation_failed');
}

function text(value, limit) {
  if (typeof value !== 'string') throw new ReadError('internal_error');
  if (!value.isWellFormed()) throw refused('invalid_encoding');
  if (value.length <= limit) return { value, truncated: false };
  // The limits are UTF-16 units, as in the existing renderer and validator.
  const prefix = value.slice(0, limit);
  return { value: prefix.isWellFormed() ? prefix : prefix.slice(0, -1), truncated: true };
}

function preview(value) {
  // The store's existing 320-unit card limit can land inside an emoji.
  if (value.length === L.preview && /[\ud800-\udbff]$/.test(value)) value = value.slice(0, -1);
  return text(value, L.preview).value;
}

function id(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) throw new ReadError('internal_error');
  return value;
}

function model(item) {
  const provider = text(item?.provider, 256), modelId = text(item?.id, 256);
  if (!provider.value || !modelId.value || provider.truncated || modelId.truncated) throw new ReadError('internal_error');
  return { provider: provider.value, id: modelId.value,
    profileId: item.provider === 'beside-chatgpt' && item.profileId != null ? id(item.profileId) : null };
}

function session(row) {
  const title = text(row.title, L.title);
  return { id: id(row.id), title: title.value, titleTruncated: title.truncated, model: model(row.model), status: row.status, revision: row.revision,
    parent: row.parent ? { id: id(row.parent.id), revision: row.parent.revision, index: row.parent.index } : null,
    thinkingLevel: row.thinkingLevel, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function position(value) {
  if (value === undefined) return null;
  const match = SESSION_POSITION.exec(value);
  const updatedAt = Number(match?.[1]);
  if (!Number.isSafeInteger(updatedAt)) throw invalid('after');
  return { updatedAt, id: match[2] };
}
const cursor = row => row ? `${row.updatedAt}:${row.id}` : null;

function revision(read, row) {
  const current = read.row(row.id);
  if (!current || current.revision !== row.revision) throw stale();
}

// The panel renderer can write into this text-only document. It keeps the
// visible line structure and code indentation without retaining link targets.
const textDocument = {
  createElement(localName) {
    return { nodeType: 1, localName, ownerDocument: textDocument, childNodes: [], className: '', style: {},
      append(...nodes) { this.childNodes.push(...nodes.map(node => typeof node === 'string' ? { nodeType: 3, data: node } : node)); },
      set textContent(data) { this.childNodes = [{ nodeType: 3, data }]; },
      set href(_value) {}, setAttribute() {} };
  },
};

function answerText(record) {
  const root = textDocument.createElement('article');
  const blocks = typeof record.content === 'string' ? [{ type: 'text', text: record.content }] : record.content;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'text' && typeof block.text === 'string') appendMessageText(root, block.text);
  }
  const rendered = shownText(root.childNodes), last = rendered.pieces.at(-1);
  return last ? rendered.text.slice(0, last.start + last.node.data.length) : '';
}

function displayMessage(record) {
  if (record?.role !== 'user' && record?.role !== 'assistant') return null;
  const body = text(record.role === 'user' ? searchText(record) : answerText(record), L.text);
  const state = record.stopReason === 'aborted' ? 'interrupted' : record.stopReason === 'error' ? 'errored' : 'recorded';
  const count = value => Array.isArray(value) ? Math.min(value.length, 5) : 0;
  const attachmentCount = record.role === 'user' ? count(record.files) + count(record.attachments) : 0;
  if (!body.value && state === 'recorded' && !attachmentCount) return null;
  const delivery = record.role === 'user' && typeof record.delivery?.id === 'string' && /^[\w-]{8,64}$/.test(record.delivery.id) &&
    ['queue', 'steer'].includes(record.delivery.mode) ? { id: record.delivery.id, mode: record.delivery.mode } : null;
  return { role: record.role, text: body.value, textTruncated: body.truncated, state, attachmentCount, ...(delivery ? { delivery } : {}) };
}

function room(base) {
  // Reserve room for page fields and the broker's instance ID.
  let left = L.responseBytes - Buffer.byteLength(JSON.stringify(base)) - 128;
  return item => {
    left -= Buffer.byteLength(JSON.stringify(item)) + 1;
    return left >= 0;
  };
}

function list(read, { order = 'desc', after, limit = L.sessions }, checkpoint) {
  const rows = read.rows({ order, after: position(after), limit: limit + 1 });
  const items = [];
  for (const row of rows.slice(0, limit)) {
    checkpoint();
    const item = session(row);
    items.push({ ...item, preview: preview(read.preview(row.id)) });
    revision(read, row);
  }
  const next = cursor(rows.length > limit ? rows[limit - 1] : null);
  return { items, next, truncated: next !== null || items.some(item => item.titleTruncated) };
}

function show(read, { id: sessionId, revision: expected, after = -1, limit = L.messages }, checkpoint) {
  const row = read.row(sessionId);
  if (!row) throw refused('session_not_found');
  if (expected !== undefined && expected !== row.revision) throw stale();
  const header = session(row), records = read.transcript(sessionId, checkpoint);
  if (after >= records.length) {
    revision(read, row);
    throw invalid('after');
  }
  const state = read.live(sessionId, records);
  const live = { activeModel: state.activeModel ? model(state.activeModel) : null, compacting: state.compacting,
    autoCompacting: state.autoCompacting, toolRunning: state.toolRunning, pendingCount: state.pendingCount, held: state.held,
    partial: displayMessage(state.partial) };
  const messages = [], hasRoom = room({ session: header, live, messages });
  let next = null;
  for (let index = after + 1; index < records.length; index++) {
    if (index % 256 === 0) checkpoint();
    const message = displayMessage(records[index]);
    if (!message) continue;
    const item = { index, ...message };
    if (messages.length === limit || !hasRoom(item)) { next = messages.at(-1).index; break; }
    messages.push(item);
  }
  revision(read, row);
  return { session: header, live, messages, next,
    truncated: next !== null || header.titleTruncated || messages.some(item => item.textTruncated) || (live.partial?.textTruncated ?? false) };
}

function snippet(hit) {
  const before = text(hit.before, L.preview), match = text(hit.match, L.preview), after = text(hit.after, L.preview);
  return { before: before.value, match: match.value, after: after.value, truncated: before.truncated || match.truncated || after.truncated };
}

async function search(read, { query, order = 'desc', after, limit = L.sessions }, checkpoint) {
  if (!query.isWellFormed() || Buffer.byteLength(query) > FRAME_LIMIT) throw invalid('query');
  let pattern;
  try { pattern = searchPattern(query); } catch { throw invalid('query'); }
  const rows = read.rows({ order, after: position(after), limit: L.searchScan + 1 });
  const items = [], skipped = [], inspected = [];
  // Size page metadata at its maximum too, so a final skip cannot consume the
  // space needed by next/partial/truncated and force a page-wide read_limit.
  const hasRoom = room({ items, skipped, partial: false, next: '0'.repeat(53), truncated: false });
  const began = Date.now();
  for (const row of rows) {
    checkpoint();
    if (inspected.length === L.searchScan || items.length === limit || (inspected.length && Date.now() - began >= L.searchBudget)) break;
    const rowInfo = session(row);
    revision(read, row);
    let hit;
    try { hit = read.searchSession(row, pattern, checkpoint); }
    catch (error) {
      // Only transcript validation failures from this read are recoverable.
      // Projection, cancellation, lifecycle and revision failures still abort.
      if (!SEARCH_SKIP_REASONS.includes(error?.code)) throw error;
      const entry = { id: rowInfo.id, reason: error.code };
      if (!hasRoom(entry)) break;
      skipped.push(entry);
    }
    if (hit) {
      const item = { ...rowInfo, titleMatch: hit.titleMatch ? snippet(hit.titleMatch) : null, count: hit.count,
        matches: hit.matches.map(match => ({ index: match.index, role: match.role, key: match.key, ...snippet(match) })),
        preview: preview(hit.preview ?? '') };
      if (!hasRoom(item)) break;
      items.push(item);
    }
    inspected.push(row);
    await yieldToService();
  }
  checkpoint();
  for (const row of inspected) revision(read, row);
  const next = cursor(inspected.length < rows.length ? inspected.at(-1) : null);
  // Partial describes this page's skipped conversations, even at end of scan.
  // Callers following next must accumulate it across pages.
  const partial = skipped.length > 0;
  return { items, skipped, partial, next,
    truncated: partial || next !== null || items.some(item => item.titleTruncated || item.titleMatch?.truncated || item.matches.some(match => match.truncated)) };
}

function models(read, { offset = 0, limit = L.models }, checkpoint) {
  const { items: rows, total, chatgptCatalog } = read.models({ offset, limit });
  if (offset > total) throw invalid('offset');
  const items = [], hasRoom = room({ items, total, chatgptCatalog });
  for (const { item, available } of rows) {
    checkpoint();
    const name = text(item.name, L.modelName);
    const projected = { ...model(item), name: name.value, nameTruncated: name.truncated, available: available === true,
      reasoning: item.reasoning === true, thinkingLevels: item.thinkingLevels.filter(isLevel), images: item.images === true };
    if (!hasRoom(projected)) break;
    items.push(projected);
  }
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  return { items, total, nextOffset, truncated: nextOffset !== null || items.some(item => item.nameTruncated), chatgptCatalog };
}

function accounts(read) {
  const snapshot = read.accounts();
  const state = value => ACCOUNT_STATES.includes(value) ? value : 'unknown';
  if (snapshot.profiles.length > L.profiles) throw refused('read_limit');
  return { source: 'memory', freshness: 'unverified', state: state(snapshot.state),
    activeProfileId: snapshot.activeProfileId == null ? null : id(snapshot.activeProfileId),
    profiles: snapshot.profiles.map(profile => ({ id: id(profile.id), displayName: text(profile.displayName || 'ChatGPT 계정', 256).value, state: state(profile.state) })) };
}

function connections(read) {
  const snapshot = read.connections();
  if (!Array.isArray(snapshot.local) || snapshot.local.length > 64) throw refused('read_limit');
  return { source: 'memory', freshness: 'unverified', available: snapshot.available, persistent: snapshot.persistent,
    local: snapshot.local.map(item => ({ id: id(item.id), baseUrl: item.baseUrl, modelId: item.modelId, keyEntered: item.keyEntered })) };
}

const handlers = { 'connections.list': connections, 'models.defaults': read => read.defaults(), 'session.list': list, 'session.show': show, 'session.search': search, 'models.list': models, 'accounts.status': accounts };

// The supplying app entry point owns the instance and startup state; even a
// failure before createConversationServer must be observable without opening it.
export function createAiReadAdapter(getService) {
  return async function dispatch(method, params = {}, { signal, deadline = Infinity } = {}) {
    const command = commands.get(method);
    if (!command) throw new ReadError('unknown_command');
    if (validate(command.params, params)) throw invalid();
    const end = Math.min(deadline, Date.now() + L.deadline);
    const checkWait = () => {
      if (signal?.aborted) throw new ReadError('cancelled');
      if (!(Date.now() < end)) throw new ReadError('wait_timeout');
    };
    checkWait();
    const service = source(getService);
    ready(service?.state);
    if (!service.read) throw refused('conversation_failed');
    const read = service.read;
    const checkpoint = () => { checkWait(); ready(source(() => read.state())); };
    checkpoint();
    let result;
    try { result = await handlers[method](read, params, checkpoint); } catch (error) { throw safeError(error); }
    checkpoint();
    if (validate(command.wireResult, { instanceId: '0'.repeat(24), ...result })) throw new ReadError('internal_error');
    if (Buffer.byteLength(JSON.stringify(result)) + 128 > L.responseBytes) throw refused('read_limit');
    return result;
  };
}
