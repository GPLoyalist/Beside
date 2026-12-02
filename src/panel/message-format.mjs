// Deliberately small Markdown subset. Never interpret HTML or load remote media.
export function safeLink(value) {
  if (typeof value !== 'string' || /[\s\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function appendInline(parent, text, depth = 0) {
  if (depth > 6 || text.length > 20000) { parent.append(text); return; }
  const doc = parent.ownerDocument;
  const pattern = /(`{1,3})([^`\n]{1,2048})\1|\[([^\]\n]{1,512})\]\(([^)\n]{1,2048})\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_/g;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(text.slice(offset, match.index));
    const [raw, ticks, code, label, destination, bold, strong, italic, emphasis] = match;
    const href = destination && safeLink(destination);
    // Image syntax stays literal; it must never cause a request while rendering.
    if (destination && (!href || text[match.index - 1] === '!')) parent.append(raw);
    else {
      const node = doc.createElement(ticks ? 'code' : destination ? 'a' : bold || strong ? 'strong' : 'em');
      if (destination) { node.href = href; node.target = '_blank'; node.rel = 'noopener noreferrer'; }
      if (ticks) node.textContent = code;
      else appendInline(node, label || bold || strong || italic || emphasis, depth + 1);
      parent.append(node);
    }
    offset = match.index + raw.length;
  }
  parent.append(text.slice(offset));
}

export function tableCells(line) {
  if (!line.includes('|') || line.length > 8192) return null;
  const cells = []; let value = '', escaped = false, ticks = 0;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (escaped) { value += char === '|' ? char : '\\' + char; escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '`') {
      let count = 1; while (line[index + 1] === '`') { count++; index++; }
      if (ticks === count) ticks = 0; else if (!ticks) ticks = count;
      value += '`'.repeat(count); continue;
    }
    if (char === '|' && !ticks) { cells.push(value.trim()); value = ''; }
    else value += char;
    if (cells.length > 64) return null;
  }
  cells.push((value + (escaped ? '\\' : '')).trim());
  if (line.trimStart().startsWith('|')) cells.shift();
  if (line.trimEnd().endsWith('|') && cells.at(-1) === '') cells.pop();
  return cells.length ? cells : null;
}

export function appendMessageText(parent, value, { markdown = true, onCopy = null } = {}) {
  const text = String(value || ''), doc = parent.ownerDocument;
  const box = doc.createElement('div'); box.className = markdown ? 'markdown' : 'text'; parent.append(box);
  if (!markdown || text.length > 100000) { box.textContent = text; return; }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [], list = null;
  const flush = () => {
    if (paragraph.length) { const p = doc.createElement('p'); appendInline(p, paragraph.join('\n')); box.append(p); paragraph = []; }
    list = null;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index], fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      flush(); const contents = [], marker = fence[1][0], size = fence[1].length;
      while (++index < lines.length) {
        const closing = lines[index].trim();
        if (closing.length >= size && [...closing].every(char => char === marker)) break;
        contents.push(lines[index]);
      }
      const frame = doc.createElement('div'), header = doc.createElement('div'), label = doc.createElement('span');
      frame.className = 'code-block'; header.className = 'code-header';
      label.textContent = /^[\w.+#-]{1,32}$/.test(fence[2].trim()) ? fence[2].trim() : '코드';
      header.append(label);
      const pre = doc.createElement('pre'), code = doc.createElement('code');
      code.textContent = contents.join('\n'); pre.append(code);
      if (onCopy) {
        const button = doc.createElement('button'); button.type = 'button'; button.className = 'code-copy';
        button.textContent = '복사'; button.setAttribute('aria-label', '코드 복사');
        button.onclick = () => onCopy(code.textContent, button); header.append(button);
      }
      frame.append(header, pre); box.append(frame); continue;
    }
    if (!line.trim()) { flush(); continue; }
    const headers = tableCells(line), separators = index + 1 < lines.length && tableCells(lines[index + 1]);
    if (headers && separators && headers.length === separators.length && separators.every(cell => /^:?-{3,}:?$/.test(cell))) {
      flush(); const wrap = doc.createElement('div'), table = doc.createElement('table'), head = doc.createElement('thead'), body = doc.createElement('tbody');
      wrap.className = 'table-scroll'; wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', '답변 표');
      const appendRow = (target, cells, heading) => {
        const row = doc.createElement('tr');
        headers.forEach((_header, column) => {
          const cell = doc.createElement(heading ? 'th' : 'td');
          if (heading) cell.setAttribute('scope', 'col');
          const rule = separators[column]; cell.style.textAlign = rule.endsWith(':') ? rule.startsWith(':') ? 'center' : 'right' : 'left';
          appendInline(cell, cells[column] || ''); row.append(cell);
        });
        target.append(row);
      };
      appendRow(head, headers, true); index++;
      let count = 0;
      while (index + 1 < lines.length && count < 256) {
        const cells = tableCells(lines[index + 1]);
        if (!cells) break;
        index++; count++; appendRow(body, cells, false);
      }
      table.append(head, body); wrap.append(table); box.append(wrap); continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { flush(); const h = doc.createElement('h' + heading[1].length); appendInline(h, heading[2]); box.append(h); continue; }
    const item = /^\s{0,3}(?:([-+*])|([0-9]{1,9})[.)])\s+(.+)$/.exec(line);
    if (item) {
      const type = item[1] ? 'ul' : 'ol';
      if (!list || list.localName !== type) { flush(); list = doc.createElement(type); if (item[2]) list.start = Number(item[2]); box.append(list); }
      const li = doc.createElement('li'); appendInline(li, item[3]); list.append(li); continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) { flush(); const q = doc.createElement('blockquote'); appendInline(q, quote[1]); box.append(q); continue; }
    if (list) flush();
    paragraph.push(line);
  }
  flush();
}

// A sent message's @ tokens link to the page each attached tab read; the rest
// stays plain text. Longest names win so "@A B" is not split by "@A".
export function appendMentionText(parent, value, attachments = []) {
  const text = String(value || ''), doc = parent.ownerDocument;
  const box = doc.createElement('div'); box.className = 'text'; parent.append(box);
  const names = new Map();
  for (const item of attachments.slice(0, 5)) {
    if (typeof item?.name !== 'string' || !item.name) continue;
    const token = '@' + item.name;
    // Identical titles have no unambiguous inline URL; their separate cards do.
    names.set(token, names.has(token) ? { name: item.name, available: false } : item);
  }
  const tokens = [...names.entries()].sort((a, b) => b[0].length - a[0].length);
  let offset = 0;
  while (tokens.length && offset < text.length && text.length <= 100000) {
    let next = null;
    for (const [token, item] of tokens) {
      const at = text.indexOf(token, offset);
      if (at >= 0 && (!next || at < next.at)) next = { at, token, item };
    }
    if (!next) break;
    box.append(text.slice(offset, next.at));
    const href = next.item.available === true ? safeLink(next.item.url) : null;
    const node = doc.createElement(href ? 'a' : 'span');
    node.className = 'mention'; node.textContent = next.token;
    if (href) { node.href = href; node.target = '_blank'; node.rel = 'noopener noreferrer'; }
    else node.dataset.state = 'unavailable';
    box.append(node);
    offset = next.at + next.token.length;
  }
  box.append(text.slice(offset));
}

// Some macOS IMEs finish composition before delivering its confirming Enter.
export function createEnterGuard(now = () => performance.now()) {
  let composing = false, endedAt = -Infinity;
  return {
    start() { composing = true; },
    end() { composing = false; endedAt = now(); },
    shouldSubmit(event) {
      return event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
        !composing && now() - endedAt > 100;
    },
  };
}

// Conversation search, shared by the service (store.mjs), which matches stored
// text, and the panel, which checks a result and marks it in the message.
// Aside's limit: a query is at most 200 characters.
export const SEARCH_QUERY_LIMIT = 200;
const searchFailure = code => Object.assign(new Error('Invalid search'), { code });
// A literal, case-insensitive pattern: no character of the query is syntax,
// and a run of spaces in it matches any run of white space in the text.
export function searchPattern(query) {
  const value = typeof query === 'string' ? query.normalize('NFC').trim() : '';
  if (!value) throw searchFailure('search_empty');
  if (value.length > SEARCH_QUERY_LIMIT) throw searchFailure('search_too_long');
  return new RegExp(value.split(/\s+/u).map(word => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('\\s+'), 'iu');
}
// A stored question's or answer's text blocks. Never hidden reasoning, tool
// calls or results, summaries, markers or errors.
function textBlocks(message) {
  if (message?.role !== 'user' && message?.role !== 'assistant') return [];
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
}
export const searchText = message => textBlocks(message).join('\n');

// Search reads a message as the panel shows it. The service renders stored text
// with appendMessageText, as the panel does, into this document, which keeps
// only elements and their text; shownText then reads either the same way.
class ShownElement {
  constructor(localName) { this.nodeType = 1; this.localName = localName; this.className = ''; this.childNodes = []; this.style = {}; this.dataset = {}; }
  get ownerDocument() { return shownDocument; }
  append(...nodes) { for (const node of nodes) this.childNodes.push(typeof node === 'string' ? { nodeType: 3, data: node } : node); }
  get textContent() { return this.childNodes.map(node => node.nodeType === 3 ? node.data : node.textContent).join(''); }
  set textContent(value) { this.childNodes = [{ nodeType: 3, data: String(value) }]; }
  setAttribute() {}
}
const shownDocument = { createElement: name => new ShownElement(name) };
// Elements laid out as their own block. Their text is kept apart by a line
// break, as on screen, so a phrase may run on from one block into the next
// but a word never does.
const SHOWN_BLOCKS = new Set(['article', 'div', 'p', 'pre', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
// The text of rendered message boxes in order, and where each text node starts
// in it. A code block's header (its label and copy button) is not message text.
export function shownText(boxes) {
  const pieces = [];
  let text = '';
  const gap = () => { if (text && !/\s$/u.test(text)) text += '\n'; };
  const visit = node => {
    if (node.nodeType === 3) { if (node.data) { pieces.push({ node, start: text.length }); text += node.data; } return; }
    if (node.nodeType !== 1 || node.className === 'code-header') return;
    const block = SHOWN_BLOCKS.has(node.localName);
    if (block) gap();
    for (const child of node.childNodes) visit(child);
    if (block) gap();
  };
  for (const box of boxes) visit(box);
  return { text, pieces };
}
// Shown text in composed form (NFC), as a typed query is, and for each of its
// code units where that character is in the shown text: stored text can be
// decomposed (NFD, as macOS file names are). Each user-perceived character is
// composed on its own, so a match maps back to whole characters.
const graphemes = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
function composed(text, mapped = false) {
  if (text === text.normalize('NFC')) return { text, from: index => index, to: index => index };
  if (!graphemes) return { text: text.normalize('NFC'), from: null, to: null };
  let value = '';
  const begins = [], ends = [];
  for (const { segment, index } of graphemes.segment(text)) {
    const part = segment.normalize('NFC');
    value += part;
    if (mapped) for (let unit = 0; unit < part.length; unit++) { begins.push(index); ends.push(index + segment.length); }
  }
  return { text: value, from: index => begins[index], to: index => ends[index - 1] };
}
// What the service matches: a question as typed, an answer's Markdown as the
// panel renders it, composed, every run of white space one space.
export function shownMessageText(message) {
  const root = shownDocument.createElement('article');
  for (const text of textBlocks(message)) appendMessageText(root, text, { markdown: message.role === 'assistant' });
  return composed(shownText(root.childNodes).text).text.replace(/\s+/gu, ' ').trim();
}
// Where a query matches in shown text, as the text nodes each match covers
// ({node, start, end} per node), for at most `limit` matches.
export function shownMatches({ text, pieces }, query, limit = 50) {
  const pattern = new RegExp(searchPattern(query).source, 'giu'), shown = composed(text, true), found = [];
  if (!shown.from) return found;
  let piece = 0;
  for (const hit of shown.text.matchAll(pattern)) {
    const start = shown.from(hit.index), end = shown.to(hit.index + hit[0].length), parts = [];
    while (piece < pieces.length - 1 && pieces[piece].start + pieces[piece].node.data.length <= start) piece++;
    for (let at = piece; at < pieces.length && pieces[at].start < end; at++) {
      const { node, start: offset } = pieces[at];
      const from = Math.max(start, offset) - offset, to = Math.min(end, offset + node.data.length) - offset;
      if (to > from) parts.push({ node, start: from, end: to });
    }
    if (parts.length) found.push(parts);
    if (found.length >= limit) break;
  }
  return found;
}
// Names one stored message by its role, time and text. A result opens its
// message only while the message at that position still has this key.
export function messageKey(message) {
  const text = searchText(message);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return [message?.role, Number.isSafeInteger(message?.timestamp) ? message.timestamp : '', text.length, (hash >>> 0).toString(16)].join(':');
}
