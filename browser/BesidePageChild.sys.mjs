// Compiled first-party actor. References are private capabilities, never page markup.
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';
import { ContentDOMReference } from 'resource://gre/modules/ContentDOMReference.sys.mjs';
const TEXT_BLOCKED = 'script,style,noscript,template,input,textarea,select,option,iframe,object,embed,[contenteditable]:not([contenteditable="false"])';
const CONTROL = 'a[href],button,input,textarea,select,[role="button"],[role="link"]';
const parentOf = element => element.assignedSlot || element.parentElement || element.getRootNode()?.host || null;
const normalized = value => String(value || '').replace(/\s+/g, ' ').trim();
const randomHex = () => Services.uuid.generateUUID().toString().replace(/[{}-]/g, '').slice(0, 16);
// The bytes a string's content takes in JSON.stringify's UTF-8 output, quotes
// left out: escapes (\" \\ \n, \u00XX for other controls and lone surrogates)
// counted as written, so a budget in these bytes bounds the real answer.
export const jsonBytes = value => {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) bytes += 2;
    else if (code < 0x20) bytes += [8, 9, 10, 12, 13].includes(code) ? 2 : 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
};
// The longest start of `value` with at most `chars` UTF-16 units and `bytes`
// JSON bytes, never ending inside a surrogate pair.
export const fitText = (value, chars, bytes = Infinity) => {
  let end = Math.min(value.length, Math.max(0, chars));
  if (end < value.length && end > 0 && /[\ud800-\udbff]/.test(value[end - 1])) end--;
  let cut = value.slice(0, end);
  if (bytes === Infinity || jsonBytes(cut) <= bytes) return cut;
  let low = 0, high = end;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, middle)) <= bytes) low = middle; else high = middle - 1;
  }
  if (low > 0 && /[\ud800-\udbff]/.test(value[low - 1])) low--;
  return value.slice(0, low);
};
// The CLI's snapshots one document keeps. The browser parent keeps at most 8
// per tab and asks for one of a tab at a time, so this bound never takes one
// it still answers with; it only bounds memory.
const CONTROL_SNAPSHOTS = 16;

export class BesidePageChild extends JSWindowActorChild {
  // The AI's references (read_task_tab), replaced by each of its snapshots.
  refs = new Map();
  frameRefs = new Map();
  // The CLI's snapshots (page snapshot), apart from the AI's: neither reads,
  // replaces nor clears the other's. snapshot id -> { url, elements, frames }.
  controlSnapshots = new Map();
  // Short lived, single-use preparations hold the exact node, never a selector
  // or an AI ref. Values are not stored in a snapshot or sent back to callers.
  controlActions = new Map();
  controlWaits = new Map();
  controlEpoch = 0;
  async receiveMessage(message) {
    if (message.name === 'Beside:Act') return this.act(message.data);
    if (message.name === 'Beside:LoginField') return this.loginField();
    if (message.name === 'Beside:LoginFilled') return this.loginFilled();
    if (message.name === 'Beside:FrameReady') {
      const frame = this.frameRefs.get(message.data?.ref);
      if (!frame || this.snapshotURL !== this.document.location.href || !this.visible(frame)) throw new Error('Frame changed');
      await this.point(frame);
      if (this.snapshotURL !== this.document.location.href) throw new Error('Frame changed');
      return frame.browsingContext?.id;
    }
    if (message.name === 'Beside:ControlRead') return this.controlRead(message.data || {});
    if (message.name === 'Beside:ControlCheck') return this.controlCheck(message.data || {});
    if (message.name === 'Beside:ControlPrepare') return this.controlPrepare(message.data || {});
    if (message.name === 'Beside:ControlCommit') return this.controlCommit(message.data || {});
    if (message.name === 'Beside:ControlScrollPrepare') return this.controlScrollPrepare(message.data || {});
    if (message.name === 'Beside:ControlScrollCheck') return this.controlScrollCheck(message.data || {});
    if (message.name === 'Beside:ControlScrollCommit') return this.controlScrollCommit(message.data || {});
    if (message.name === 'Beside:ControlWaitProbe') { this.controlWaitProbe(message.data || {}); return null; }
    if (message.name === 'Beside:ControlWaitCancel') { this.dropControlWait(message.data?.token); return null; }
    if (message.name === 'Beside:ControlCancel') { this.dropControlAction(message.data?.token); return null; }
    if (message.name === 'Beside:ControlRelease') { this.controlSnapshots.delete(message.data?.snapshot); return null; }
    if (!['Beside:ReadPage', 'Beside:Snapshot'].includes(message.name)) throw new Error('Unknown page command');
    return this.read(message.name === 'Beside:Snapshot');
  }
  // The AI's read (Beside:ReadPage) and snapshot (Beside:Snapshot), as before:
  // 40000 characters of text, 200 elements, 8 frames per document.
  read(snapshot) {
    const doc = this.document;
    if (!/^https?:$/.test(doc.location.protocol) || !doc.body) throw new Error('Unsupported page');
    if (snapshot) {
      this.refs.clear(); this.frameRefs.clear(); this.snapshotURL = doc.location.href;
    }
    const elements = [], frames = [];
    let text = '', truncated = false;
    const stopped = this.walk(doc, {
      text: value => {
        if (text.length < 40000) text += value.slice(0, Math.max(0, 39999 - text.length)) + '\n';
        if (text.length >= 40000) truncated = true;
      },
      frame: snapshot ? node => {
        if (frames.length < 8) {
          const ref = Services.uuid.generateUUID().toString();
          this.frameRefs.set(ref, node);
          frames.push({ ref, context: node.browsingContext.id });
        } else truncated = true;
      } : null,
      control: snapshot ? node => {
        if (elements.length < 200) {
          const ref = Services.uuid.generateUUID().toString();
          this.refs.set(ref, node);
          elements.push({ ref, ...this.describe(node) });
        } else truncated = true;
      } : null,
    });
    if (stopped) truncated = true;
    return { title: doc.title.slice(0, 512), url: doc.location.href.slice(0, 4096), text, truncated,
      ...(snapshot ? { elements, frames } : {}),
      scope: 'Rendered document and open shadow roots; existing text field values excluded.' };
  }
  // The one reading policy both readers use: the composed tree from the body
  // (open shadow roots, slots once), visible nodes only (not hidden, inert,
  // aria-hidden, display:none, visibility hidden/collapse, opacity 0, or under
  // such a node), the text of TEXT_BLOCKED elements left out (scripts, styles,
  // form fields and their values, editable content, embedded frames). sink.text
  // gets each text node's normalized text, sink.frame each visible iframe with
  // a box and a browsing context, sink.control each actionable control
  // (actionable(): never a password, file or hidden field). true when it
  // stopped at `limit` nodes.
  walk(doc, sink, limit = 15000) {
    const stack = [doc.body], seen = new WeakSet(), visibility = new WeakMap();
    let visited = 0;
    const visible = element => {
      if (!element) return true;
      if (visibility.has(element)) return visibility.get(element);
      const style = this.contentWindow.getComputedStyle(element);
      const result = !element.matches('[hidden],[inert],[aria-hidden="true"]') && style.display !== 'none' &&
        style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0' && visible(parentOf(element));
      visibility.set(element, result); return result;
    };
    while (stack.length) {
      const node = stack.pop();
      if (seen.has(node)) continue;
      seen.add(node);
      if (++visited > limit) return true;
      if (node.nodeType === 3) {
        const value = normalized(node.textContent);
        if (value) sink.text(value);
        continue;
      }
      if (node.nodeType !== 1 || !visible(node)) continue;
      if (sink.frame && node.localName === 'iframe' && this.hasBox(node) && node.browsingContext) sink.frame(node);
      const scrollable = sink.scrollable && this.controlScrollable(node);
      if (sink.control && (node.matches(CONTROL) && this.actionable(node) || scrollable)) sink.control(node, scrollable);
      if (node.matches(TEXT_BLOCKED)) continue;
      // Follow the composed tree so slots do not duplicate light-DOM text.
      const assigned = node.localName === 'slot' ? node.assignedNodes({ flatten: true }) : null;
      const list = assigned?.length ? assigned : node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]);
    }
    return false;
  }
  // What a control is called and offers, never what it holds: a field's name
  // comes from its label, aria-label, placeholder or title, never its value.
  // limits: the CLI's bounds (role, type, option count and value); the AI's
  // read keeps its own (none for role and type, 100 options of 2000).
  describe(node, limits = null) {
    const labelled = (node.getAttribute('aria-labelledby') || '').split(/\s+/).slice(0, 8)
      .map(id => node.getRootNode().getElementById?.(id)?.textContent || '').join(' ');
    const name = node.getAttribute('aria-label') || labelled.trim() || [...(node.labels || [])].map(label => label.textContent).join(' ') ||
      node.getAttribute('placeholder') || node.getAttribute('title') || (node.matches('input,textarea,select') ? '' : node.textContent);
    const row = { role: node.getAttribute('role') || node.localName, type: node.getAttribute('type') || undefined, name: normalized(name).slice(0, 200) };
    if (node.localName !== 'select') return limits ? { ...row, role: fitText(row.role, 64), type: row.type === undefined ? undefined : fitText(row.type, 64), name: fitText(normalized(name), 200) } : row;
    const count = Math.min(node.options.length, limits ? limits.options : 100), options = [];
    let cut = node.options.length > count;
    for (let i = 0; i < count; i++) {
      const option = node.options[i], value = String(option.value);
      if (limits && value.length > limits.optionValue) cut = true;
      options.push({ value: limits ? fitText(value, limits.optionValue) : value.slice(0, 2000), label: limits ? fitText(normalized(option.textContent), 200) : normalized(option.textContent).slice(0, 200),
        disabled: option.disabled || option.parentElement?.disabled === true });
    }
    if (!limits) return { ...row, options };
    return { role: fitText(row.role, 64), type: row.type === undefined ? undefined : fitText(row.type, 64), name: fitText(normalized(name), 200), options, optionsTruncated: cut };
  }
  // One document's part of a CLI page read (page text, page snapshot), within
  // the bounds the browser parent gives: text characters, JSON bytes for the
  // text and the elements (text at most half of them in a snapshot), elements
  // and frames. Nothing on the page changes: no scrolling, focus, selection or
  // events; a snapshot only keeps references to the elements it lists, apart
  // from the AI's. A document the actor reads but that is not a web page
  // (Firefox's PDF viewer: its principal is resource://pdf.js) or has no body
  // is named, not read.
  controlRead({ snapshot = null, text: textLimit = 0, bytes = 0, elements: elementLimit = 0, frames: frameLimit = 0, options = 100, optionValue = 1000 }) {
    const doc = this.document, href = doc.location.href;
    if (!/^https?:$/.test(doc.location.protocol)) return { unsupported: 'not_web' };
    if (doc.nodePrincipal?.schemeIs?.('resource')) return { unsupported: 'pdf' };
    if (!doc.body) return { unsupported: 'no_body' };
    const keep = typeof snapshot === 'string' && snapshot.length <= 64 ? { url: href, elements: new Map(), frames: new Map() } : null;
    if (keep) this.trackControlDocument();
    const pieces = [], elements = [], frames = [], cut = new Set();
    const textBytes = keep ? Math.floor(bytes / 2) : bytes;
    let used = 0, usedText = 0, length = 0, textDone = false, framesLeft = 0;
    const stopped = this.walk(doc, {
      text: value => {
        if (textDone) return;
        let piece = value + '\n';
        if (length + piece.length > textLimit) { piece = fitText(piece, textLimit - length); cut.add('text'); textDone = true; }
        const room = Math.min(textBytes - usedText, bytes - used);
        if (jsonBytes(piece) > room) { piece = fitText(piece, piece.length, room); cut.add('bytes'); textDone = true; }
        const cost = jsonBytes(piece);
        pieces.push(piece); length += piece.length; used += cost; usedText += cost;
      },
      frame: node => {
        if (frames.length >= frameLimit) { cut.add('frames'); framesLeft++; return; }
        const ref = 'f' + randomHex();
        keep?.frames.set(ref, node);
        frames.push({ ref, context: node.browsingContext.id });
      },
      scrollable: !!keep,
      control: keep ? (node, scrollable) => {
        if (cut.has('elements') || cut.has('elementBytes')) return;
        if (elements.length >= elementLimit) { cut.add('elements'); return; }
        // A container's subtree may include fields; its name never falls back
        // to textContent. Existing controls keep their original naming policy.
        const description = node.matches(CONTROL) ? this.describe(node, { options, optionValue }) : {
          role: fitText(node.getAttribute('role') || node.localName, 64),
          name: fitText(normalized(node.getAttribute('aria-label') || node.getAttribute('title')), 200),
        };
        const row = { ref: 'c' + randomHex(), ...description, ...(scrollable ? { scrollable: true } : {}) };
        // The parent adds its own ref and the frame index: about 40 bytes.
        const cost = new TextEncoder().encode(JSON.stringify(row)).byteLength + 48;
        if (used + cost > bytes) { cut.add('elementBytes'); return; }
        if (row.optionsTruncated) cut.add('options');
        used += cost;
        keep.elements.set(row.ref, node);
        elements.push(row);
      } : null,
    });
    if (stopped) cut.add('nodes');
    if (cut.delete('elementBytes')) cut.add('bytes');
    if (keep) this.keepControl(snapshot, keep);
    return { title: fitText(normalized(doc.title), 200), url: fitText(href, 2048), urlTruncated: href.length > 2048, text: pieces.join(''),
      textTruncated: textDone || stopped, cut: [...cut], elements, frames, framesLeft };
  }
  trackControlDocument(temporary = false) {
    if (!temporary) this.controlTrackingPermanent = true;
    if (!this.controlProgress) {
      // nsDocShell::UpdateURLAndHistory and same-document navigation notify
      // nsIWebProgress synchronously, including push/replaceState. DOM events
      // do not cover these changes. Same-URL state updates send a dummy
      // notification: they do NOT end a URL lifetime.
      const progress = this.docShell.QueryInterface(Ci.nsIWebProgress);
      this.controlURL = this.document.location.href;
      const listener = {
        onLocationChange: (source, _request, location) => {
          if (source.browsingContext !== this.browsingContext) return;
          if (location?.spec !== this.controlURL) {
            this.controlURL = location?.spec;
            this.controlEpoch++;
            this.controlSnapshots.clear();
            this.invalidateControlWaits('document_changed');
          }
        },
        QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
      };
      progress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_LOCATION);
      this.controlProgress = { progress, listener };
    }
    if (!this.hideListener) {
      // The document is hidden: a navigation away (also into the back-forward
      // cache, whose restore is the same document again) ends its snapshots;
      // a tab moving to another window (a frame loader swap) keeps them.
      // Firefox's own trusted pagehide only, in the system group, where the
      // page cannot stop it.
      this.hideListener = event => {
        if (event.isTrusted && !event.inFrameSwap && event.target === this.document) {
          this.controlEpoch++;
          this.controlSnapshots.clear();
          this.invalidateControlWaits('document_changed');
        }
      };
      this.contentWindow.addEventListener('pagehide', this.hideListener, { mozSystemGroup: true });
    }
  }
  untrackControlDocument() {
    if (this.controlProgress) {
      const { progress, listener } = this.controlProgress;
      try { progress.removeProgressListener(listener); } catch { /* docshell gone */ }
      this.controlProgress = null;
    }
    if (this.hideListener) {
      try { this.contentWindow.removeEventListener('pagehide', this.hideListener, { mozSystemGroup: true }); } catch { /* window gone */ }
      this.hideListener = null;
    }
  }
  didDestroy() {
    for (const token of this.controlActions.keys()) this.dropControlAction(token);
    for (const token of this.controlWaits.keys()) this.dropControlWait(token);
    this.untrackControlDocument();
    this.controlSnapshots.clear();
  }
  keepControl(id, entry) {
    this.controlSnapshots.set(id, entry);
    while (this.controlSnapshots.size > CONTROL_SNAPSHOTS) this.controlSnapshots.delete(this.controlSnapshots.keys().next().value);
  }
  // Whether a CLI snapshot still names what it named in this document: the
  // snapshot (the document not hidden since, the same URL), an element of it
  // (still in this document) or a frame element of it (still holding that
  // browsing context). Reads only; nothing is scrolled or focused.
  controlCheck({ snapshot, ref, frame, context, token, point }) {
    if (token !== undefined) return this.controlFramePoint(token, point);
    const entry = this.controlSnapshots.get(snapshot), doc = this.document;
    if (!entry || entry.url !== doc.location.href) return { valid: false, reason: 'document' };
    if (frame !== undefined) {
      const node = entry.frames.get(frame);
      return node?.isConnected && node.ownerDocument === doc && node.browsingContext?.id === context ? { valid: true } : { valid: false, reason: 'frame' };
    }
    if (ref !== undefined) {
      const node = entry.elements.get(ref);
      return node?.isConnected && node.ownerDocument === doc ? { valid: true } : { valid: false, reason: 'element' };
    }
    return { valid: true };
  }
  // The parent and child exchange bounded messages, with no outstanding
  // JSWindowActor query to retain when the caller cancels or a process stalls.
  sendControlWait(token, round, reply) {
    try { this.sendAsyncMessage('Beside:ControlWaitReply', { token, round, ...reply }); } catch { /* actor gone */ }
  }
  dropControlWait(token) {
    const item = this.controlWaits.get(token);
    if (!item) return;
    this.controlWaits.delete(token);
    clearTimeout(item.timer);
    item.observer?.disconnect();
    if (!this.controlTrackingPermanent && !this.controlWaits.size) this.untrackControlDocument();
  }
  invalidateControlWaits(error) {
    for (const [token, item] of this.controlWaits) this.invalidateControlWait(token, item, error);
  }
  invalidateControlWait(token, item, error) {
    this.dropControlWait(token);
    this.sendControlWait(token, null, { error: item.kind === 'frame' && error === 'element_gone' ? 'frame_changed' : error });
  }
  // Observe removals on the node's actual DOM path only. Mutation records
  // preserve a detach/reinsert even if it happened between observation ticks.
  watchControlWaitNode(token, item) {
    const edges = new Map();
    for (let child = item.node; child; ) {
      const parent = child.parentNode;
      if (parent) { edges.set(parent, child); child = parent; }
      else child = child.host || null;
    }
    const removed = records => records.some(record => Array.from(record.removedNodes).includes(edges.get(record.target)));
    const observer = new this.contentWindow.MutationObserver(records => {
      if (removed(records) && this.controlWaits.get(token) === item) this.invalidateControlWait(token, item, 'element_gone');
    });
    item.observer = observer;
    item.removed = () => removed(observer.takeRecords());
    for (const parent of edges.keys()) observer.observe(parent, { childList: true });
  }
  controlWaitPrepare(data) {
    const { token, deadline, document, url, chain, kind, snapshot, ref, frame, context, condition } = data;
    const doc = this.document;
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return { error: 'wait_timeout' };
    if (deadline > Date.now() + 15000 || !['document', 'frame', 'element'].includes(kind)) return { error: 'wait_unavailable' };
    if (doc.location.href !== url || document !== this.browsingContext.currentWindowContext?.innerWindowId) return { error: 'document_changed' };
    if (!/^https?:$/.test(doc.location.protocol) || doc.nodePrincipal?.schemeIs?.('resource')) return { error: 'document_changed' };
    if (!this.controlChain(chain)) return { error: 'frame_changed' };
    const entry = snapshot ? this.controlSnapshots.get(snapshot) : null;
    if (kind !== 'document' && (!entry || entry.url !== url)) return { error: 'document_changed' };
    const node = kind === 'element' ? entry.elements.get(ref) : kind === 'frame' ? entry.frames.get(frame) : null;
    if (kind !== 'document' && !node) return { error: kind === 'frame' ? 'frame_changed' : 'element_gone' };
    if (this.controlWaits.size >= 32 || this.controlWaits.has(token)) return { error: 'wait_busy' };
    const item = { doc, url, chain, kind, deadline, snapshot, entry, node, context, condition, epoch: this.controlEpoch };
    this.controlWaits.set(token, item);
    this.trackControlDocument(true);
    if (node) this.watchControlWaitNode(token, item);
    item.timer = setTimeout(() => this.dropControlWait(token), Math.max(0, deadline - Date.now()));
    return this.controlWaitSample(item);
  }
  controlWaitSample(item) {
    if (!item || Date.now() >= item.deadline) return { error: 'wait_timeout' };
    if (this.document !== item.doc || this.controlEpoch !== item.epoch || item.doc.location.href !== item.url ||
        item.snapshot && this.controlSnapshots.get(item.snapshot) !== item.entry) return { error: 'document_changed' };
    if (!this.controlChain(item.chain)) return { error: 'frame_changed' };
    if (item.kind === 'document') return { state: item.doc.readyState };
    const { node } = item;
    const frame = item.kind === 'frame';
    if (!node.isConnected || node.ownerDocument !== item.doc || item.removed() || frame && node.browsingContext?.id !== item.context) {
      return { error: frame ? 'frame_changed' : 'element_gone' };
    }
    if (this.controlClosedShadow(node)) return { error: frame ? 'frame_changed' : 'element_gone' };
    if (node.matches('input[type="password"],input[type="file"]')) return { error: 'wait_protected' };
    const hiddenInput = node.matches('input[type="hidden"]');
    if (frame || ['visible', 'hidden'].includes(item.condition)) return { state: !hiddenInput && this.visible(node) ? 'visible' : 'hidden' };
    if (hiddenInput) return { error: 'wait_protected' };
    return { state: node.matches(':disabled,[aria-disabled="true"]') ? 'disabled' : 'enabled' };
  }
  controlWaitProbe(data) {
    const { token, round } = data;
    if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token) || !Number.isSafeInteger(round) || round < 1) return;
    let result;
    try {
      result = round === 1 ? this.controlWaitPrepare(data) : this.controlWaitSample(this.controlWaits.get(token));
    } catch { result = { error: 'wait_unavailable' }; }
    if (result.error) this.dropControlWait(token);
    this.sendControlWait(token, round, result);
  }
  dropControlAction(token) {
    const action = this.controlActions.get(token);
    if (action) clearTimeout(action.timer);
    this.controlActions.delete(token);
    return action;
  }
  // Gecko's actual scroll range (CSS pixels, including negative RTL origins),
  // rather than scrollWidth arithmetic or an overflow style guess. Root/body
  // can delegate to the viewport in Gecko; never offer those as element refs.
  controlScrollable(node) {
    if (node.matches(TEXT_BLOCKED) || ['html', 'body'].includes(node.localName)) return false;
    // Most walked elements have no native range. Reject them before walking
    // their ancestor style/shadow chains; this is not a cached guard result.
    const { scrollTopMax: maxY, scrollTopMin: minY, scrollLeftMax: maxX, scrollLeftMin: minX } = node;
    if (![maxY, minY, maxX, minX].every(Number.isFinite) || !(maxY > minY || maxX > minX)) return false;
    return this.actionable(node) && !this.controlClosedShadow(node);
  }
  controlClosedShadow(node) {
    for (let current = node; current; current = parentOf(current)) if (current.getRootNode()?.mode === 'closed') return true;
    return false;
  }
  controlScrollGuard(item) {
    if (Date.now() >= item.deadline) return 'deadline';
    if (this.document !== item.doc || this.controlEpoch !== item.epoch || this.document.location.href !== item.url) return 'document_changed';
    if (!this.controlChain(item.chain)) return 'frame_changed';
    if (item.snapshot && this.controlSnapshots.get(item.snapshot) !== item.entry) return 'document_changed';
    if (item.node) {
      if (!item.node.isConnected || item.node.ownerDocument !== this.document) return item.kind === 'frame' ? 'frame_changed' : 'element_gone';
      if (item.kind === 'frame' && item.node.browsingContext?.id !== item.context) return 'frame_changed';
      if (this.controlClosedShadow(item.node)) return 'closed_shadow';
      if (!this.visible(item.node)) return 'hidden';
      if (item.kind === 'element' && !this.controlScrollable(item.node)) return 'not_scrollable';
    }
    return null;
  }
  controlScrollPrepare({ document, snapshot, ref, frame, context, chain, deadline, kind }) {
    if (!['viewport', 'element', 'frame'].includes(kind) || !Number.isFinite(deadline) || deadline > Date.now() + 10000) return { error: 'scroll_invalid' };
    const doc = this.document;
    if (document !== this.browsingContext.currentWindowContext?.innerWindowId) return { error: 'document_changed' };
    if (!/^https?:$/.test(doc.location.protocol) || doc.nodePrincipal?.schemeIs?.('resource') || !doc.body) return { error: 'scroll_refused', reason: 'page_kind' };
    this.trackControlDocument();
    const entry = snapshot ? this.controlSnapshots.get(snapshot) : null;
    if (snapshot && (!entry || entry.url !== doc.location.href)) return { error: 'document_changed' };
    let node = kind === 'element' ? entry?.elements.get(ref) : kind === 'frame' && entry ? entry.frames.get(frame) : null;
    if (kind === 'frame' && !snapshot) {
      // Read only the composed embedding nodes, not page text or values. A
      // bounded walk cannot load an absent/hidden frame or enter a closed root.
      this.walk(doc, { text() {}, frame: candidate => { if (candidate.browsingContext.id === context) node = candidate; } });
    }
    if (kind !== 'viewport' && !node) return { error: kind === 'frame' ? 'frame_changed' : 'ref_unknown' };
    const item = { kind, doc, url: doc.location.href, epoch: this.controlEpoch, snapshot, entry, node, context, chain, deadline };
    const reason = this.controlScrollGuard(item);
    if (reason) return { error: 'scroll_refused', reason };
    if (this.controlActions.size >= 16) return { error: 'scroll_refused', reason: 'busy' };
    const token = 'a' + randomHex();
    item.timer = setTimeout(() => this.dropControlAction(token), Math.max(0, deadline - Date.now()));
    this.controlActions.set(token, item);
    return { token };
  }
  controlScrollCheck({ token }) {
    const item = this.controlActions.get(token);
    const reason = item?.kind ? this.controlScrollGuard(item) : 'preparation_expired';
    return reason ? { error: 'scroll_refused', reason } : { valid: true };
  }
  controlScrollCommit({ token, mode = 'by', x, y }) {
    const item = this.dropControlAction(token);
    if (!item?.kind || item.kind === 'frame') return { error: 'scroll_refused', reason: 'preparation_expired' };
    if (!['by', 'to'].includes(mode) || x === undefined && y === undefined ||
        [x, y].some(n => n !== undefined && (!Number.isFinite(n) || Math.abs(n) > 10000000))) return { error: 'scroll_invalid' };
    const position = () => item.kind === 'element' ? { x: item.node.scrollLeft, y: item.node.scrollTop } : { x: this.contentWindow.scrollX, y: this.contentWindow.scrollY };
    const bounded = value => Object.values(value).every(n => Number.isFinite(n) && Math.abs(n) <= 1000000000);
    let dispatched = false;
    try {
      const before = position(), reason = this.controlScrollGuard(item);
      if (reason) return { error: 'scroll_refused', reason };
      if (!bounded(before)) return { error: 'scroll_refused', reason: 'coordinate_range' };
      // No await, focus, scrollIntoView, event synthesis or alternate lookup.
      // Xray DOM methods call Gecko's implementation. Omitted axes retain
      // native semantics: zero delta for by, current position for to.
      const target = item.kind === 'element' ? item.node : this.contentWindow;
      dispatched = true;
      target[mode === 'by' ? 'scrollBy' : 'scrollTo']({ behavior: 'instant', ...(x !== undefined ? { left: x } : {}), ...(y !== undefined ? { top: y } : {}) });
      const after = position(), changed = this.controlScrollGuard(item);
      if (changed || !bounded(after)) return { error: 'scroll_unknown', reason: changed || 'coordinate_range' };
      return { before, after, changed: before.x !== after.x || before.y !== after.y };
    } catch { return { error: dispatched ? 'scroll_unknown' : 'scroll_refused', reason: 'actor_lost' }; }
  }
  // Replicated WindowContexts are available across content processes. They
  // cannot provide an atomic view of remote URL history; the parent checks
  // its native URL watches and every embedding actor again before commit.
  controlChain(chain) {
    let context = this.browsingContext;
    for (const item of chain || []) {
      if (!context || context.ancestorsAreCurrent === false || context.id !== item.context || context.currentWindowContext?.innerWindowId !== item.document ||
          context.currentWindowContext?.isInBFCache) return false;
      context = context.parent;
    }
    return context === null;
  }
  controlGuard(prepared) {
    const { snapshot, entry, node, frame, context, chain, deadline } = prepared;
    if (Date.now() >= deadline) return 'deadline';
    if (this.controlSnapshots.get(snapshot) !== entry || entry.url !== this.document.location.href) return 'document_changed';
    if (!this.controlChain(chain)) return 'frame_changed';
    if (!node.isConnected || node.ownerDocument !== this.document) return frame ? 'frame_changed' : 'element_gone';
    if (frame && node.browsingContext?.id !== context) return 'frame_changed';
    return null;
  }
  controlPolicy(node, action, value) {
    if (node.localName === 'input' && ['password', 'file', 'hidden'].includes(node.type)) return node.type;
    if (node.matches(':disabled,[aria-disabled="true"]')) return 'disabled';
    if (node.matches('[readonly]')) return 'readonly';
    if (!this.visible(node)) return 'hidden';
    if (node.isContentEditable) return 'editable';
    if (action === 'fill' && !(node.localName === 'textarea' || node.localName === 'input' &&
        ['text', 'search', 'url', 'tel', 'email', 'number'].includes(node.type))) return 'field_type';
    if (action === 'select') {
      if (node.localName !== 'select') return 'select_type';
      if (node.multiple) return 'multiple';
      const options = [...node.options].filter(option => option.value === value);
      // Duplicate values are ambiguous even if one occurrence is disabled.
      if (options.length !== 1) return options.length ? 'option_ambiguous' : 'option_missing';
      if (options[0].disabled || options[0].parentElement?.disabled) return 'option_disabled';
    }
    if (action === 'click' && node.localName === 'a') {
      try { if (!/^https?:$/.test(new URL(node.href, this.document.location.href).protocol)) return 'link_scheme'; }
      catch { return 'link_scheme'; }
    }
    return null;
  }
  async controlPrepare({ snapshot, ref, frame, context, chain, action, text, value, deadline, positionOnly = false, positioned = false }) {
    if (!Number.isFinite(deadline) || deadline > Date.now() + 10000 || !['click', 'fill', 'select', 'frame'].includes(action) ||
        (action === 'fill' && (typeof text !== 'string' || text.length > 2000)) ||
        (action === 'select' && (typeof value !== 'string' || value.length > 2000))) return { error: 'action_invalid' };
    const entry = this.controlSnapshots.get(snapshot);
    const node = frame !== undefined ? entry?.frames.get(frame) : entry?.elements.get(ref);
    if (!entry) return { error: 'document_changed' };
    if (!node) return { error: frame !== undefined ? 'frame_changed' : 'ref_unknown' };
    const prepared = { snapshot, entry, node, frame, context, chain, action, text, value, deadline };
    const check = () => this.controlGuard(prepared) || (action === 'frame' ? (!this.visible(node) ? 'hidden' : null) : this.controlPolicy(node, action, value));
    const lifetime = this.controlGuard(prepared);
    if (lifetime) return lifetime === 'deadline' ? { error: 'action_interrupted', reason: lifetime } : { error: lifetime };
    const before = check();
    if (before) return { error: 'action_refused', reason: before };
    try {
      // point calls the guard before scrolling and after each wait. It keeps
      // the node identity; layout changes never cause a new ref lookup.
      if (action === 'frame') {
        // The iframe centre says nothing about the target inside it. Scroll
        // only here; hit-test the projected target point after preparation.
        if (!positioned) node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const until = Math.min(deadline, Date.now() + 1500);
        let previous;
        while (true) {
          await new Promise(resolve => setTimeout(resolve, 25));
          const reason = check();
          if (reason) return { error: 'action_interrupted', reason };
          const geometry = this.controlGeometry(node, true);
          if (!geometry) return { error: 'action_interrupted', reason: 'unsupported_geometry' };
          const current = JSON.stringify(geometry);
          if (current === previous) break;
          if (Date.now() >= until) return { error: 'action_interrupted', reason: 'point_changed' };
          previous = current;
        }
      } else if (!positioned) await this.point(node, () => { const reason = check(); if (reason) throw new Error(reason); });
      let reason = check();
      if (reason) return { error: 'action_interrupted', reason };
      if (!positioned && (action === 'fill' || action === 'select')) {
        // No FLAG_RAISE and no switching to another frame/tab. In an inactive
        // document Gecko remembers its focused node without selecting its tab.
        Services.focus.setFocus(node, Ci.nsIFocusManager.FLAG_NOSCROLL | Ci.nsIFocusManager.FLAG_NOSWITCHFRAME);
        reason = check();
        if (reason) return { error: 'action_interrupted', reason };
      }
      // Finish all intentional cross-document scrolling before any frame
      // geometry is frozen. The snapshot's map retains this exact node; the
      // final pass never finds a replacement through a DOM lookup.
      if (positionOnly) return { ready: true };
      prepared.geometry = this.controlGeometry(node, action === 'frame');
      if (!prepared.geometry) return { error: 'action_interrupted', reason: 'unsupported_geometry' };
      if (action !== 'frame') {
        prepared.point = this.controlHit(node);
        if (!prepared.point) return { error: 'action_interrupted', reason: 'not_pointable' };
      }
      if (this.controlActions.size >= 16) return { error: 'action_interrupted', reason: 'busy' };
      const token = 'a' + randomHex();
      prepared.timer = setTimeout(() => this.dropControlAction(token), Math.max(0, deadline - Date.now()));
      this.controlActions.set(token, prepared);
      return { token, ...(action === 'frame' ? { ready: true } : { point: { ...prepared.point, viewport: prepared.geometry.viewport } }) };
    } catch (error) {
      return { error: 'action_interrupted', reason: check() || 'not_pointable' };
    }
  }
  // No await between the last identity/hit test and input. Event handlers can
  // still run synchronously, so check again after focus/input/mousedown and
  // never send mouseup into a replacement node/document at the old point.
  controlCommit({ token }) {
    const prepared = this.dropControlAction(token);
    if (!prepared) return { error: 'action_interrupted', reason: 'preparation_expired' };
    const { node, action, text, value } = prepared, win = this.contentWindow;
    const check = () => this.controlGuard(prepared) || this.controlPolicy(node, action, value);
    const before = check();
    if (before) return { error: 'action_interrupted', reason: before };
    if (action === 'frame') return { error: 'action_invalid' };
    const geometry = this.controlGeometry(node);
    if (!geometry || JSON.stringify(geometry) !== JSON.stringify(prepared.geometry)) return { error: 'action_interrupted', reason: 'point_changed' };
    if (!this.controlHit(node, prepared.point)) return { error: 'action_interrupted', reason: 'not_pointable' };
    const final = check();
    if (final) return { error: 'action_interrupted', reason: final };
    const events = { input: 0, change: 0, click: 0 };
    const observe = event => {
      // select dispatches documented DOM events; fill/click use Gecko input.
      if ((action === 'select' || event.isTrusted) && event.composedPath().includes(node)) events[event.type] = Math.min(1000, events[event.type] + 1);
    };
    for (const type of Object.keys(events)) node.addEventListener(type, observe, { capture: true, mozSystemGroup: true });
    let dispatched = false;
    try {
      if (action === 'click') {
        const point = prepared.point;
        dispatched = true;
        win.synthesizeMouseEvent('mousedown', point.x, point.y, { button: 0, clickCount: 1 }, { toWindow: true });
        const reason = check(), next = !reason && this.controlHit(node, point);
        if (reason || !next || JSON.stringify(this.controlGeometry(node)) !== JSON.stringify(prepared.geometry)) return { error: 'action_unknown', reason: reason || 'point_changed', dispatched };
        win.synthesizeMouseEvent('mouseup', point.x, point.y, { button: 0, clickCount: 1 }, { toWindow: true });
        if (!events.click) return { error: 'action_unknown', reason: 'click_unobserved', dispatched };
        return { status: 'dispatched', changed: null, events, after: this.controlGuard(prepared) || 'same' };
      }
      const old = node.value;
      dispatched = true;
      if (action === 'fill') node.setUserInput(text);
      else {
        node.value = value;
        // A same-value selection is a no-op, like choosing the current option.
        if (node.value !== old) {
          node.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
          const reason = check();
          if (reason) return { error: 'action_unknown', reason, dispatched };
          node.dispatchEvent(new win.Event('change', { bubbles: true }));
        }
      }
      const reason = check();
      if (reason) return { error: 'action_unknown', reason, dispatched };
      const current = node.value, wanted = action === 'fill' ? text : value;
      return { status: current === wanted ? 'matched' : current === old ? 'rejected' : 'adjusted', changed: current !== old, events, after: 'same' };
    } catch { return { error: 'action_unknown', reason: 'dispatch_failed', dispatched }; }
    finally {
      for (const type of Object.keys(events)) node.removeEventListener(type, observe, { capture: true, mozSystemGroup: true });
    }
  }
  controlGeometry(node, frame = false) {
    try {
      // Gecko's document box gives the layout viewport. Content quads exclude
      // border/padding and include ancestor scrolling/transforms. System DPR
      // is the PresContext CSS/device ratio, including embedder CSS zoom.
      const box = this.document.getBoxQuads(), win = this.contentWindow;
      if (box.length !== 1) return null;
      const v = box[0], width = v.p2.x - v.p1.x, height = v.p4.y - v.p1.y;
      if (v.p1.x !== 0 || v.p1.y !== 0 || v.p2.y !== 0 || v.p4.x !== 0 || v.p3.x !== width || v.p3.y !== height || width <= 0 || height <= 0) return null;
      const rect = node.getBoundingClientRect();
      const scale = win.devicePixelRatio;
      if (!Number.isFinite(scale) || scale <= 0) return null;
      const geometry = { viewport: { width, height, scale }, scroll: [win.scrollX, win.scrollY], rect: [rect.left, rect.top, rect.right, rect.bottom] };
      if (frame) {
        // The subdocument destination can differ from the content box for
        // non-default replaced-content fitting. Do not infer that offset.
        if (win.getComputedStyle(node).objectFit !== 'fill') return null;
        const quads = node.getBoxQuads({ box: 'content' }), local = node.getBoxQuads({ box: 'content', relativeTo: node });
        if (quads.length !== 1 || local.length !== 1) return null;
        const q = local[0];
        geometry.size = [q.p2.x-q.p1.x, q.p4.y-q.p1.y];
        if (geometry.size.some(n => !Number.isFinite(n) || n <= 0) || q.p2.y !== q.p1.y || q.p4.x !== q.p1.x ||
            q.p3.x !== q.p2.x || q.p3.y !== q.p4.y) return null;
        geometry.quad = ['p1', 'p2', 'p3', 'p4'].map(p => [quads[0][p].x, quads[0][p].y]);
        const [a, b, c, d] = geometry.quad;
        // Only invertible affine planes: reject perspective/non-affine and
        // degenerate boxes rather than guess from an axis-aligned rect.
        if (Math.abs(a[0] + c[0] - b[0] - d[0]) > 0.001 || Math.abs(a[1] + c[1] - b[1] - d[1]) > 0.001 ||
            Math.abs((b[0]-a[0])*(d[1]-a[1]) - (b[1]-a[1])*(d[0]-a[0])) < 0.001) return null;
      }
      return [...geometry.rect, ...geometry.scroll, width, height, ...(geometry.quad || []).flat()].every(Number.isFinite) ? geometry : null;
    } catch { return null; }
  }
  controlFramePoint(token, point) {
    const prepared = this.controlActions.get(token);
    if (!prepared || prepared.action !== 'frame') return { valid: false, reason: 'preparation_expired' };
    const reason = this.controlGuard(prepared);
    if (reason) return { valid: false, reason };
    const geometry = this.controlGeometry(prepared.node, true);
    if (!geometry || JSON.stringify(geometry) !== JSON.stringify(prepared.geometry)) return { valid: false, reason: 'point_changed' };
    const { x, y, viewport } = point || {};
    if (![x, y, viewport?.width, viewport?.height, viewport?.scale].every(Number.isFinite) || viewport.width <= 0 || viewport.height <= 0 || viewport.scale <= 0 ||
        x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return { valid: false, reason: 'unsupported_geometry' };
    const [a, b, , d] = geometry.quad;
    // Do not stretch the rounded child viewport to fit the iframe. Firefox
    // rounds subdocument sizes to device pixels; native input uses the CSS /
    // device scale, not the ratio of those independently rounded widths.
    const ratio = viewport.scale / geometry.viewport.scale;
    const u = x * ratio / geometry.size[0], v = y * ratio / geometry.size[1];
    const mapped = { x: a[0] + (b[0]-a[0])*u + (d[0]-a[0])*v,
      y: a[1] + (b[1]-a[1])*u + (d[1]-a[1])*v };
    if (!this.controlHit(prepared.node, mapped)) return { valid: false, reason: 'not_pointable' };
    return { valid: true, point: { ...mapped, viewport: geometry.viewport } };
  }
  controlHit(element, point) {
    const rect = element.getBoundingClientRect(), win = this.contentWindow;
    const left = Math.max(0, rect.left), right = Math.min(win.innerWidth, rect.right), top = Math.max(0, rect.top), bottom = Math.min(win.innerHeight, rect.bottom);
    if (!this.visible(element) || right <= left || bottom <= top) return null;
    const x = point?.x ?? (left + right) / 2, y = point?.y ?? (top + bottom) / 2;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < left || x >= right || y < top || y >= bottom) return null;
    let hit = this.document.elementFromPoint(x, y);
    while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
    for (let node = hit; node; node = parentOf(node)) if (node === element) return { x, y };
    return null;
  }
  // Pick the field Firefox's login fill starts from. Starting at a password
  // field fills only the password, so prefer the username field of the same
  // form; a username-first step has no password field yet.
  loginField() {
    const doc = this.document;
    if (!/^https?:$/.test(doc.location.protocol)) throw new Error('Unsupported page');
    const inputs = [...doc.querySelectorAll('input')].filter(input => !input.disabled && !input.readOnly && this.visible(input));
    const password = inputs.find(input => input.type === 'password' && input.autocomplete !== 'new-password') || null;
    const textual = inputs.filter(input => ['text', 'email', 'tel'].includes(input.type) && (!password || input.form === password.form));
    const named = input => /user|login|email|account|ident/i.test([input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' '));
    const before = password ? textual.filter(input => input.compareDocumentPosition(password) & this.contentWindow.Node.DOCUMENT_POSITION_FOLLOWING) : [];
    const user = textual.find(input => /\b(username|email)\b/.test(input.autocomplete) || input.type === 'email') ||
      textual.find(named) || before.at(-1) || null;
    const target = user || password;
    this.loginTarget = target ? { password, user, url: doc.location.href } : null;
    return target ? { identifier: ContentDOMReference.get(target), kind: user ? 'username' : 'password' } : null;
  }
  // Report only whether fields hold a value; values never leave the page.
  loginFilled() {
    const target = this.loginTarget;
    this.loginTarget = null;
    if (!target || target.url !== this.document.location.href) throw new Error('Document changed');
    return { username: Boolean(target.user?.isConnected && target.user.value), password: Boolean(target.password?.isConnected && target.password.value) };
  }
  hasBox(element) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  visible(element) {
    if (!element.isConnected || !this.hasBox(element)) return false;
    for (let parent = element; parent; parent = parentOf(parent)) {
      const style = this.contentWindow.getComputedStyle(parent);
      if (parent.matches('[hidden],[inert],[aria-hidden="true"]') || style.display === 'none' ||
          style.visibility !== 'visible' || style.opacity === '0') return false;
    }
    return true;
  }
  actionable(element) {
    return !element.matches(':disabled,[readonly],[aria-disabled="true"],input[type="password"],input[type="file"],input[type="hidden"]') && this.visible(element);
  }
  async point(element, guard = () => {}) {
    const win = this.contentWindow;
    guard();
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const deadline = Date.now() + 1500;
    let previous = null, reason = 'Element outside viewport';
    while (Date.now() < deadline) {
      // Layout/scroll completion can lag behind scrollIntoView in background
      // tabs and remote frames. Wait for two stable, unobscured positions.
      await new Promise(resolve => setTimeout(resolve, 25));
      guard();
      if (!element.isConnected) throw new Error('Element detached');
      const rect = element.getBoundingClientRect();
      const left = Math.max(0, rect.left), right = Math.min(win.innerWidth, rect.right);
      const top = Math.max(0, rect.top), bottom = Math.min(win.innerHeight, rect.bottom);
      if (!this.visible(element) || right <= left || bottom <= top) { previous = null; continue; }
      const x = (left + right) / 2, y = (top + bottom) / 2;
      let hit = this.document.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      let ancestor = hit;
      while (ancestor && ancestor !== element) ancestor = parentOf(ancestor);
      if (!ancestor) { previous = null; reason = 'Element is obscured'; continue; }
      const current = [rect.left, rect.top, rect.width, rect.height];
      if (previous && current.every((value, index) => Math.abs(value - previous[index]) < 1)) return { x, y };
      previous = current;
    }
    throw new Error(reason);
  }
  async act({ action, ref, text, value }) {
    const element = this.refs.get(ref), doc = this.document, win = this.contentWindow;
    if (!element || this.snapshotURL !== doc.location.href || !this.actionable(element)) throw new Error('Stale or unavailable element; read the tab again');
    if (!/^https?:$/.test(doc.location.protocol)) throw new Error('Unsupported page');
    const { x, y } = await this.point(element);
    if (this.snapshotURL !== doc.location.href || !this.actionable(element)) throw new Error('Element changed');
    this.refs.clear(); this.frameRefs.clear();
    if (action === 'fill_task_element') {
      if (!(element.localName === 'textarea' || element.localName === 'input' && ['text', 'search', 'url', 'tel', 'email', 'number'].includes(element.type)) ||
          typeof text !== 'string' || text.length > 2000) throw new Error('Unsupported text field');
      element.focus({ preventScroll: true }); element.setUserInput(text);
      return { filled: true };
    }
    if (action === 'select_task_option') {
      if (element.localName !== 'select' || element.multiple || typeof value !== 'string' || value.length > 2000) throw new Error('Unsupported select');
      const matches = [...element.options].filter(option => option.value === value && !option.disabled && !option.parentElement?.disabled);
      if (matches.length !== 1) throw new Error('Unavailable or ambiguous option');
      element.focus({ preventScroll: true }); element.value = value;
      element.dispatchEvent(new win.Event('input', { bubbles: true }));
      element.dispatchEvent(new win.Event('change', { bubbles: true }));
      return { selected: true };
    }
    if (action !== 'click_task_element') throw new Error('Unknown action');
    if (element.localName === 'a' && !/^https?:$/.test(new URL(element.href, doc.location.href).protocol)) throw new Error('Unsupported link');
    // Dispatch to this document, never to the user's desktop event queue.
    win.synthesizeMouseEvent('mousedown', x, y, { button: 0, clickCount: 1 }, { toWindow: true });
    win.synthesizeMouseEvent('mouseup', x, y, { button: 0, clickCount: 1 }, { toWindow: true });
    return { clicked: true };
  }
}
