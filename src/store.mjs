import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, readSync, fstatSync, statSync, unlinkSync, copyFileSync, constants, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { isLevel } from './panel/thinking-levels.mjs';
import { searchPattern, shownMessageText, messageKey } from './panel/message-format.mjs';

// What a message sent while a response runs does: Aside's Queue (the default) or Steer.
export const FOLLOW_UPS = ['queue', 'steer'];

// Cards show answer text, not its Markdown: fences, headings, list/quote
// markers, table rules and pipes, link targets and emphasis marks are dropped.
export function plainPreview(text) {
  return text.replace(/^\s*```.*$/gm, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^[\s|:-]*-{3,}[\s|:-]*$/gm, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '').replace(/\|/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Conversation search. Aside's (sessions.listPreviewItems with q) finds a
// case-insensitive substring in each conversation's title and latest answer,
// newest first, 30 at a time. Beside also reads what was said: every question
// and answer in the active transcript, as the panel shows it (shownMessageText:
// the panel's own renderer). Never the copies an edit left in <id>.history/,
// never hidden reasoning, tool calls or results, summaries or errors. Query and
// text are matched in this process only; nothing here reaches a model or any
// other service.
export const SEARCH_PAGE = 30;
const SEARCH_SHOWN = 3, SEARCH_CACHE_CHARS = 16 * 1024 * 1024;
// About 40 characters before the match and 90 after, cut at a nearby space and
// never inside a character.
function excerpt(text, start, end) {
  const low = at => { const code = text.charCodeAt(at); return code >= 0xdc00 && code <= 0xdfff; };
  let from = Math.max(0, start - 40), to = Math.min(text.length, end + 90);
  if (from > 0) { const space = text.indexOf(' ', from); if (space >= 0 && space < start && space - from <= 12) from = space + 1; }
  if (to < text.length) { const space = text.lastIndexOf(' ', to); if (space >= end && to - space <= 12) to = space; }
  if (from > 0 && low(from)) from--;
  if (to < text.length && low(to)) to--;
  return { before: (from > 0 ? '…' : '') + text.slice(from, start), match: text.slice(start, end), after: text.slice(end, to) + (to < text.length ? '…' : '') };
}
// Where a page ended: the last conversation it read.
function searchPosition(value) {
  const match = typeof value === 'string' ? /^(\d{1,16}):([a-f0-9-]{36})$/.exec(value) : null;
  return match ? { updatedAt: Number(match[1]), id: match[2] } : null;
}

function durable(path, text, flag, opened) {
  const bytes = Buffer.from(text), fd = openSync(path, flag, 0o600);
  try {
    opened?.();
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function parentOf(value) {
  try {
    const parent = value ? JSON.parse(value) : null;
    return parent && /^[a-f0-9-]{36}$/.test(parent.id) ? { id: parent.id, revision: parent.revision, index: parent.index } : null;
  } catch { return null; }
}

// The transcript is authoritative. SQLite holds the conversation list and state,
// following the split observed in Aside's SessionStore / JSONL message store.
export class SessionStore {
  constructor(directory) {
    this.directory = directory;
    this.previews = new Map();
    // Each conversation's searchable text, kept until its transcript changes.
    this.searched = new Map(); this.searchedChars = 0;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'sessions.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL,
        status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    // The transcript revision changes only when earlier history is replaced (an
    // edited question). Between revisions the transcript only grows, so a message
    // index names the same message for as long as its revision is current.
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'revision')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'transcript')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN transcript TEXT');
    }
    // A branch records the conversation, revision and answer it started from.
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'parent')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN parent TEXT');
    }
    // The conversation's reasoning level; NULL for conversations from before the
    // choice existed. It changes on its own, and with the model.
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'thinking')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN thinking TEXT');
    }
    // ChatGPT answers name the account they came from. Those from before the
    // model could change name none; they came from the conversation's account
    // as it was the first time its model changed, kept here then.
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'legacy_profile')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN legacy_profile TEXT');
    }
    // Messages sent while a response runs and not yet delivered (Aside's
    // queued_messages/steering_messages), in order, as one JSON array.
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'pending')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pending TEXT');
    }
    // An interrupted process cannot assert that its previous model run completed.
    this.db.prepare("UPDATE sessions SET status='interrupted' WHERE status='running'").run();
  }

  create(model, title = '새 대화', { thinkingLevel = null } = {}) {
    if (thinkingLevel !== null && !isLevel(thinkingLevel)) throw new Error('Invalid reasoning level');
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO sessions (id, title, model, status, created_at, updated_at, thinking) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, JSON.stringify(model), 'idle', now, now, thinkingLevel);
    return this.get(id);
  }

  decode(row) {
    return row && { id: row.id, title: row.title, model: JSON.parse(row.model),
      status: row.status, revision: row.revision ?? 0, parent: parentOf(row.parent),
      thinkingLevel: isLevel(row.thinking) ? row.thinking : null, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
    if (!row) throw new Error('Conversation not found');
    return this.decode(row);
  }

  list() {
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all().map((row, index) => ({
      ...this.decode(row), preview: index < 30 ? this.preview(row.id) : '',
    }));
  }

  preview(id) {
    // Read only a bounded tail of recent, app-owned transcripts. Never display
    // tool arguments, hidden reasoning, credentials or raw provider errors.
    const path = this.transcriptPath(id);
    if (!existsSync(path)) return '';
    const fd = openSync(path, 'r');
    try {
      const file = fstatSync(fd), key = file.size + ':' + file.mtimeMs;
      if (this.previews.get(id)?.key === key) return this.previews.get(id).text;
      const size = Math.min(file.size, 65536), offset = file.size - size;
      const bytes = Buffer.alloc(size);
      const count = readSync(fd, bytes, 0, size, offset);
      const lines = bytes.subarray(0, count).toString('utf8').split('\n');
      if (offset) lines.shift();
      lines.pop(); // Only complete durable records can contribute a preview.
      let text = '';
      for (const line of lines.reverse()) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (!['user', 'assistant'].includes(message.role) || message.errorMessage) continue;
        const blocks = typeof message.content === 'string' ? [{type:'text',text:message.content}] : message.content;
        text = Array.isArray(blocks) ? plainPreview(blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')).slice(0, 320) : '';
        if (text) break;
      }
      if (this.previews.size >= 30) this.previews.delete(this.previews.keys().next().value);
      this.previews.set(id, {key, text}); return text;
    } finally { closeSync(fd); }
  }

  // Conversations in list order (latest activity first, or oldest first) after
  // the one a page ended at; ties keep one fixed order. One that changes in
  // between moves ahead of that point, where a new search finds it.
  ordered(order = 'desc', after = null) {
    const [direction, past] = order === 'asc' ? ['ASC', '>'] : ['DESC', '<'];
    const where = after ? `WHERE updated_at ${past} ? OR (updated_at = ? AND id ${past} ?) ` : '';
    return this.db.prepare(`SELECT * FROM sessions ${where}ORDER BY updated_at ${direction}, id ${direction}`)
      .all(...(after ? [after.updatedAt, after.updatedAt, after.id] : [])).map(row => this.decode(row));
  }

  // The questions and answers of a conversation's active transcript, at their
  // positions there (as messages() numbers them), read again only once that
  // transcript changed. One that cannot be opened offers none.
  searchEntries(id) {
    let path, file;
    try { path = this.transcriptPath(id); if (!existsSync(path)) return []; file = statSync(path); } catch { return []; }
    const key = path + ':' + file.size + ':' + file.mtimeMs, cached = this.searched.get(id);
    if (cached) { this.searched.delete(id); this.searchedChars -= cached.chars; }
    if (cached?.key === key) { this.searched.set(id, cached); this.searchedChars += cached.chars; return cached.entries; }
    let entries = [];
    try {
      const text = readFileSync(path, 'utf8');
      if (text && !text.endsWith('\n')) throw new Error('Incomplete transcript record');
      for (const [index, line] of text.split('\n').filter(Boolean).entries()) {
        if (line.startsWith('{"role":"toolResult"')) continue; // Never searched, and can be large.
        const record = JSON.parse(line), shown = shownMessageText(record);
        if (shown) entries.push({ index, role: record.role, key: messageKey(record), text: shown });
      }
    } catch { entries = []; }
    const chars = entries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (chars <= SEARCH_CACHE_CHARS) {
      this.searched.set(id, { key, entries, chars }); this.searchedChars += chars;
      for (const [other, value] of this.searched) {
        if (this.searchedChars <= SEARCH_CACHE_CHARS) break;
        this.searched.delete(other); this.searchedChars -= value.chars;
      }
    }
    return entries;
  }

  // One conversation as a result: where its title matches, how many of its
  // messages match, and the latest three of those with a short excerpt each.
  searchSession(session, pattern) {
    const title = session.title.normalize('NFC'), named = pattern.exec(title), found = [];
    let count = 0;
    for (const entry of this.searchEntries(session.id)) {
      const hit = pattern.exec(entry.text);
      if (!hit) continue;
      count++; found.push({ entry, hit });
      if (found.length > SEARCH_SHOWN) found.shift();
    }
    if (!named && !count) return null;
    let preview = '';
    if (!count) try { preview = this.preview(session.id); } catch { /* removed meanwhile */ }
    return { id: session.id, title: session.title, model: session.model, parent: session.parent, updatedAt: session.updatedAt,
      titleMatch: named ? { before: title.slice(0, named.index), match: named[0], after: title.slice(named.index + named[0].length) } : null,
      count, matches: found.reverse().map(({ entry, hit }) => ({ index: entry.index, role: entry.role, key: entry.key,
        ...excerpt(entry.text, hit.index, hit.index + hit[0].length) })), ...(count ? {} : { preview }) };
  }

  // One page of matching conversations in list order, after the position an
  // earlier page ended at. It stops at a full page, or after about `budget` ms,
  // yielding between conversations so running responses keep streaming; `next`
  // is where to go on, null once every conversation was read. A stopped search
  // (`signal`) answers null.
  async search(query, { order = 'desc', after = null, limit = SEARCH_PAGE, budget = 150, signal } = {}) {
    const pattern = searchPattern(query), position = searchPosition(after);
    if (!['desc', 'asc'].includes(order) || after !== null && !position) throw Object.assign(new Error('Invalid search'), { code: 'request_failed' });
    const rows = this.ordered(order, position), items = [], started = Date.now();
    let read = 0;
    while (read < rows.length && items.length < limit && (read === 0 || Date.now() - started < budget)) {
      if (signal?.aborted) return null;
      const item = this.searchSession(rows[read++], pattern);
      if (item) items.push(item);
      await new Promise(resolve => setImmediate(resolve));
    }
    if (signal?.aborted) return null;
    return { items, next: read < rows.length ? `${rows[read - 1].updatedAt}:${rows[read - 1].id}` : null };
  }

  preference(key) { return this.db.prepare('SELECT value FROM preferences WHERE key=?').get(key)?.value; }
  setPreference(key, value) { this.db.prepare('INSERT OR REPLACE INTO preferences (key,value) VALUES (?,?)').run(key, value); }

  update(id, { status, title } = {}) {
    const prior = this.get(id);
    if (status && !['idle', 'running', 'interrupted', 'errored'].includes(status)) {
      throw new Error('Invalid conversation status');
    }
    this.db.prepare('UPDATE sessions SET status=?, title=?, updated_at=? WHERE id=?')
      .run(status ?? prior.status, title ?? prior.title, Date.now(), id);
    return this.get(id);
  }

  // A settings change, not conversation activity: the list order stays.
  setThinkingLevel(id, level) {
    if (!isLevel(level)) throw new Error('Invalid reasoning level');
    if (this.db.prepare('UPDATE sessions SET thinking=? WHERE id=?').run(level, id).changes !== 1) throw new Error('Conversation not found');
    return this.get(id);
  }
  // Aside's model change in a conversation: the model and the level it starts
  // at, in one update; the list order stays. The history is not touched.
  setModel(id, model, level) {
    if (!isLevel(level)) throw new Error('Invalid reasoning level');
    const prior = this.get(id), legacy = prior.model.provider === 'beside-chatgpt' && typeof prior.model.profileId === 'string' ? prior.model.profileId : null;
    if (this.db.prepare('UPDATE sessions SET model=?, thinking=?, legacy_profile=COALESCE(legacy_profile, ?) WHERE id=?')
      .run(JSON.stringify(model), level, legacy, id).changes !== 1) throw new Error('Conversation not found');
    return this.get(id);
  }
  legacyProfile(id) {
    const row = this.db.prepare('SELECT legacy_profile FROM sessions WHERE id=?').get(id);
    if (!row) throw new Error('Conversation not found');
    return typeof row.legacy_profile === 'string' ? row.legacy_profile : null;
  }
  // Where a new conversation starts: the last level picked, null until one is.
  // It is not tied to a model; the panel keeps it within the model's levels.
  thinkingDefault() { const level = this.preference('thinking-default'); return isLevel(level) ? level : null; }
  setThinkingDefault(level) {
    if (!isLevel(level)) throw new Error('Invalid reasoning level');
    this.setPreference('thinking-default', level);
    return level;
  }
  followUpDefault() { const value = this.preference('follow-up'); return FOLLOW_UPS.includes(value) ? value : 'queue'; }
  setFollowUpDefault(value) {
    if (!FOLLOW_UPS.includes(value)) throw new Error('Invalid follow-up behavior');
    this.setPreference('follow-up', value);
    return value;
  }

  // Undelivered messages, oldest first. A malformed entry is dropped, never sent.
  pendingMessages(id) {
    const row = this.db.prepare('SELECT pending FROM sessions WHERE id=?').get(id);
    if (!row) throw new Error('Conversation not found');
    let list;
    try { list = row.pending ? JSON.parse(row.pending) : []; } catch { list = []; }
    return (Array.isArray(list) ? list : []).filter(item => /^[\w-]{8,64}$/.test(item?.id || '') && ['queue', 'steer'].includes(item.mode) &&
      typeof item.text === 'string' && Array.isArray(item.files) && Array.isArray(item.tabs));
  }
  // A settings change, not conversation activity: the list order stays.
  setPendingMessages(id, list) {
    if (this.db.prepare('UPDATE sessions SET pending=? WHERE id=?').run(list.length ? JSON.stringify(list) : null, id).changes !== 1) throw new Error('Conversation not found');
  }

  transcriptPath(id) {
    this.get(id);
    // A caller cannot turn a conversation ID into a path outside this store.
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid conversation ID');
    const name = this.db.prepare('SELECT transcript FROM sessions WHERE id=?').get(id).transcript;
    if (name && (!name.startsWith(id + '.r') || !/^[a-f0-9-]{36}\.r\d+-[a-f0-9-]{36}\.jsonl$/.test(name))) throw new Error('Invalid transcript generation');
    return join(this.directory, name || `${id}.jsonl`);
  }

  // Replaces the transcript with its first `keep` records plus `message`, for the
  // revision the caller saw. The whole previous transcript is kept, byte for
  // byte, in <id>.history/ first. Write a new durable generation, then publish
  // its filename and revision in ONE SQLite update. A crash/failed DB write can
  // only leave an unused generation, never new messages with an old revision.
  rewrite(id, { revision, keep, message }) {
    const path = this.transcriptPath(id), session = this.get(id);
    if (session.revision !== revision) throw Object.assign(new Error('Transcript revision changed'), { code: 'stale_revision' });
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (text && !text.endsWith('\n')) throw new Error('Incomplete transcript record; recovery required');
    const lines = text.split('\n').filter(Boolean);
    if (!Number.isSafeInteger(keep) || keep < 0 || keep > lines.length) throw new Error('Invalid transcript position');
    const history = join(this.directory, `${id}.history`);
    mkdirSync(history, { recursive: true, mode: 0o700 });
    durable(join(history, `${String(revision).padStart(6, '0')}-${Date.now()}-${randomUUID().slice(0, 8)}.jsonl`), text, 'wx');
    syncDirectory(history);
    const next = `${id}.r${revision + 1}-${randomUUID()}.jsonl`;
    durable(join(this.directory, next), lines.slice(0, keep).map(line => line + '\n').join('') + JSON.stringify(message) + '\n', 'wx');
    syncDirectory(this.directory);
    const result = this.db.prepare('UPDATE sessions SET revision=?, transcript=?, updated_at=? WHERE id=? AND revision=?')
      .run(revision + 1, next, Date.now(), id, revision);
    if (result.changes !== 1) throw Object.assign(new Error('Transcript revision changed'), { code: 'stale_revision' });
    this.previews.delete(id);
    return this.get(id);
  }

  // Aside's Branch: a new conversation holding the source's active transcript up
  // to and including record `index`, byte for byte, and the stored content of
  // the files those records name, with its model and reasoning level as they
  // are now (and the account its oldest ChatGPT answers came from). Nothing
  // after that point and no browser permission comes along. The new row is
  // published last; any failure before it removes what was written and leaves
  // no conversation behind.
  branch(id, { revision, index }) {
    const source = this.get(id), path = this.transcriptPath(id);
    if (source.revision !== revision) throw Object.assign(new Error('Transcript revision changed'), { code: 'stale_revision' });
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (text && !text.endsWith('\n')) throw new Error('Incomplete transcript record; recovery required');
    const lines = text.split('\n').filter(Boolean);
    if (!Number.isSafeInteger(index) || index < 0 || index >= lines.length) throw new Error('Invalid transcript position');
    const kept = lines.slice(0, index + 1), branchId = randomUUID(), now = Date.now();
    const files = new Map();
    for (const record of kept.map(line => JSON.parse(line))) {
      for (const file of Array.isArray(record.files) ? record.files : []) if (/^[a-f0-9]{32}$/.test(file?.id || '')) files.set(file.id, file.kind === 'image' ? '' : '.txt');
    }
    const marker = { role: 'branch', parent: { id, title: source.title }, timestamp: now };
    const written = [], folder = join(this.directory, `${branchId}.files`);
    try {
      if (files.size) {
        mkdirSync(folder, { mode: 0o700 }); written.push(folder);
        for (const [fileId, suffix] of files) {
          const from = join(this.directory, `${id}.files`, fileId + suffix), to = join(folder, fileId + suffix);
          if (!existsSync(from)) continue; // Already missing in the source; the branch says so the same way.
          written.push(to); copyFileSync(from, to, constants.COPYFILE_EXCL);
          const fd = openSync(to, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
        }
        syncDirectory(folder);
      }
      const transcript = join(this.directory, `${branchId}.jsonl`);
      durable(transcript, kept.map(line => line + '\n').join('') + JSON.stringify(marker) + '\n', 'wx', () => written.push(transcript));
      syncDirectory(this.directory);
      this.db.prepare('INSERT INTO sessions (id, title, model, status, created_at, updated_at, parent, thinking, legacy_profile) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(branchId, source.title, JSON.stringify(source.model), 'idle', now, now, JSON.stringify({ id, revision, index }), source.thinkingLevel, this.legacyProfile(id));
    } catch (error) {
      for (const item of written.reverse()) { try { item === folder ? rmdirSync(item) : unlinkSync(item); } catch { /* best effort */ } }
      throw error;
    }
    return this.get(branchId);
  }

  hasFile(id, file) {
    if (!/^[a-f0-9]{32}$/.test(file?.id || '')) return false;
    return existsSync(join(this.fileDirectory(id), file.id + (file.kind === 'image' ? '' : '.txt')));
  }

  append(id, message, { atomic = false } = {}) {
    const path = this.transcriptPath(id);
    const bytes = Buffer.from(JSON.stringify(message) + '\n');
    if (atomic) {
      // Compaction changes future model context. Publish its complete record
      // only after a new generation is durable; a partial write/fsync/DB failure
      // leaves the active transcript untouched, including across restart.
      const prior = existsSync(path) ? readFileSync(path, 'utf8') : '';
      if (prior && !prior.endsWith('\n')) throw new Error('Incomplete transcript record; recovery required');
      const row = this.db.prepare('SELECT revision, transcript FROM sessions WHERE id=?').get(id);
      const next = `${id}.r${row.revision}-${randomUUID()}.jsonl`;
      durable(join(this.directory, next), prior + bytes.toString('utf8'), 'wx');
      syncDirectory(this.directory);
      const result = this.db.prepare('UPDATE sessions SET transcript=?, updated_at=? WHERE id=? AND revision=? AND transcript IS ?')
        .run(next, Date.now(), id, row.revision, row.transcript);
      if (result.changes !== 1) throw new Error('Conversation changed during append');
      this.previews.delete(id);
      return;
    }
    const fd = openSync(path, 'a', 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }

  // Attached file content lives beside its transcript, never inside it: image
  // bytes as <file id>, text and extracted PDF text as <file id>.txt.
  fileDirectory(id) {
    this.transcriptPath(id);
    return join(this.directory, `${id}.files`);
  }

  saveFiles(id, files) {
    const directory = this.fileDirectory(id), written = [];
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      for (const file of files) {
        if (!/^[a-f0-9]{32}$/.test(file.id)) throw new Error('Invalid file ID');
        const path = join(directory, file.id + (file.kind === 'image' ? '' : '.txt'));
        const bytes = file.kind === 'image' ? file.bytes : Buffer.from(file.text, 'utf8');
        const fd = openSync(path, 'wx', 0o600);
        written.push(path);
        try {
          let offset = 0;
          while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
          fsyncSync(fd);
        } finally { closeSync(fd); }
      }
    } catch (error) {
      for (const path of written) { try { unlinkSync(path); } catch { /* already gone */ } }
      throw error;
    }
  }

  // Content saved for a message that was never sent (a cancelled queued one).
  dropFiles(id, files) {
    const directory = this.fileDirectory(id);
    for (const file of files) {
      if (!/^[a-f0-9]{32}$/.test(file?.id || '')) continue;
      try { unlinkSync(join(directory, file.id + (file.kind === 'image' ? '' : '.txt'))); } catch { /* already gone */ }
    }
  }

  readFile(id, file) {
    if (!/^[a-f0-9]{32}$/.test(file?.id || '')) return null;
    const path = join(this.fileDirectory(id), file.id + (file.kind === 'image' ? '' : '.txt'));
    if (!existsSync(path)) return null;
    return file.kind === 'image' ? { bytes: readFileSync(path) } : { text: readFileSync(path, 'utf8') };
  }

  messages(id) {
    const path = this.transcriptPath(id);
    if (!existsSync(path)) return [];
    const text = readFileSync(path, 'utf8');
    if (text && !text.endsWith('\n')) throw new Error('Incomplete transcript record; recovery required');
    return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  }

  close() { this.db.close(); }
}
