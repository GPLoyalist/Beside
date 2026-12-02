// Window capabilities stay outside model messages. Captures bind a turn to one
// exact document; switching tabs never grants access to another document.
const MENTION_LIMIT = 5, MENTION_TABS = 60, WINDOW_MENTIONS = 64, ATTACHED_TEXT = 60000, PAGE_TEXT = 40000;
const uuid = () => Services.uuid.generateUUID().toString().replace(/[{}]/g, '');
const ownerKey = value => value === 'new' || typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const mentionIds = (value, limit = MENTION_LIMIT) => Array.isArray(value) && value.length <= limit &&
  value.every(id => typeof id === 'string' && id.length <= 64) ? value : null;
const PDF_TEXT = 100000, PDF_TIMEOUT = 40000;
function fileReaderTimeout(args) {
  if (args?.timeoutMs === undefined) return PDF_TIMEOUT;
  if (!Number.isInteger(args.timeoutMs) || args.timeoutMs <= 0 || args.timeoutMs > PDF_TIMEOUT) throw new Error('Invalid reader budget');
  return args.timeoutMs;
}
const sameDocument = entry => !entry.stale && entry.browser.isConnected && entry.browser.browsingContext?.currentWindowGlobal === entry.global &&
  entry.browser.currentURI?.spec === entry.url;

// Page reading for the user's direct control (BesideControl: page text and
// page snapshot of the one tab it named), apart from everything of the AI's
// above: no capture, mention, task or AI element reference is read, made,
// spent or cleared by it. The same reading policy as the AI's
// (BesidePageChild.walk), its own bounds, its own snapshots. Nothing of a
// page is kept beyond a snapshot's references (its documents, frames and
// elements; no text), and nothing is logged.
//   bytes     the whole answer's JSON (UTF-8), escapes included: within the
//             pipe's line (512 KiB) and the control response frame (1 MiB)
//   text      characters of one document's text; elements, frames: per read
//   options, optionValue: of one select; timeout: one read, all its frames
//   snapshots, perTab: kept at once (instance, tab); the oldest go first
const CONTROL_PAGE = Object.freeze({ bytes: 384 * 1024, text: 100000, elements: 1000, frames: 16, options: 100, optionValue: 1000, timeout: 8000,
  snapshots: 64, perTab: 8 });
// Which bounds a read stopped at (its `cut`).
const CONTROL_CUTS = ['text', 'nodes', 'elements', 'options', 'frames', 'bytes', 'time'];
const CONTROL_SCOPE = 'Rendered DOM of the tab\'s current document, not the OS accessibility tree: visible text of the composed tree (open shadow roots) and of up to 16 visible HTTP(S) frames of any origin; in a snapshot also its links, buttons, fields, selects and scrollable containers by name. Never read: field values and password fields, editable content, hidden, inert or aria-hidden content, scripts and styles, closed shadow roots, canvas and image content, frames that are not HTTP(S) documents (about:blank, srcdoc, data:, the PDF viewer).';
const utf8 = value => new TextEncoder().encode(value).byteLength;
const hex16 = () => Services.uuid.generateUUID().toString().replace(/[{}-]/g, '').slice(0, 16);
const WAIT_SAMPLE_MS = 125;
const WAIT_ERRORS = new Set(['document_changed', 'frame_changed', 'element_gone', 'wait_timeout', 'wait_busy', 'wait_unavailable', 'wait_protected']);
// As BesidePageChild: a string's bytes inside JSON.stringify's UTF-8 output
// (quotes left out), and the longest start of it within chars and bytes that
// does not end inside a surrogate pair.
const jsonBytes = value => {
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
const fitText = (value, chars, bytes = Infinity) => {
  let end = Math.min(value.length, Math.max(0, chars));
  if (end < value.length && end > 0 && /[\ud800-\udbff]/.test(value[end - 1])) end--;
  const cut = value.slice(0, end);
  if (bytes === Infinity || jsonBytes(cut) <= bytes) return cut;
  let low = 0, high = end;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, middle)) <= bytes) low = middle; else high = middle - 1;
  }
  if (low > 0 && /[\ud800-\udbff]/.test(value[low - 1])) low--;
  return value.slice(0, low);
};
const clip = (value, chars) => typeof value === 'string' ? fitText(value, chars) : '';

export const BesidePages = {
  windows: new Map(),
  captures: new Map(),
  tasks: new Map(),
  snapshots: new WeakMap(),
  // @ mentions: the conversation sees titles and hosts with opaque references.
  // Only a document the user picked becomes readable, once, for the window and
  // conversation it was picked in.
  mentionChoices: new WeakMap(),
  mentions: new Map(),
  attached: new Map(),
  // Selections Beside makes on the user's behalf; the workspace does not follow them.
  quietSelections: new WeakSet(),
  taskNumber: 0,
  // The CLI's page snapshots: id -> { id, tab, global, url, current, docs, refs }.
  controlSnapshots: new Map(),
  // tab id -> the snapshot read of it in progress (one at a time per tab).
  controlQueues: new Map(),
  controlWaits: new Map(),
  init() {
    ChromeUtils.registerWindowActor('BesidePage', {
      parent: { esModuleURI: 'resource:///modules/BesidePages.sys.mjs' },
      child: { esModuleURI: 'resource:///modules/BesidePageChild.sys.mjs' },
      allFrames: true, includeChrome: false, matches: ['http://*/*', 'https://*/*'],
      safeForUntrustedWebProcess: true,
    });
  },
  attach(win) {
    const context = Services.uuid.generateUUID().toString();
    this.windows.set(context, win);
    const opened = event => {
      const tab = event.target;
      const bc = tab.linkedBrowser?.browsingContext;
      const opener = bc?.crossGroupOpener || bc?.opener;
      if (!opener) return;
      for (const task of this.tasks.values()) {
        if (task.win !== win) continue;
        if ([...task.tabs.values()].some(owned => owned.linkedBrowser.browsingContext === opener.top)) {
          if (task.tabs.size < 8) this.trackTab(task, tab);
          this.keepSelection(win, tab);
          return;
        }
      }
    };
    win.gBrowser.tabContainer.addEventListener('TabOpen', opened);
    win.addEventListener('unload', () => {
      win.gBrowser.tabContainer.removeEventListener('TabOpen', opened);
      this.windows.delete(context);
      for (const [id, capture] of this.captures) if (capture.win === win) this.captures.delete(id);
      for (const [id, task] of this.tasks) if (task.win === win) this.tasks.delete(id);
      for (const map of [this.mentions, this.attached]) for (const [id, entry] of map) if (entry.win === win) map.delete(id);
    }, { once: true });
    return context;
  },
  // Chooser rows for the conversation in this window: loaded HTTP(S) tabs only.
  mentionTabs(win) {
    const choices = new Map(), tabs = [];
    for (const tab of win.gBrowser.tabs) {
      if (tabs.length >= MENTION_TABS) break;
      const browser = tab.linkedBrowser, global = browser?.browsingContext?.currentWindowGlobal, uri = browser?.currentURI;
      if (tab.hidden || !global || !['http', 'https'].includes(uri?.scheme)) continue;
      let host = '';
      try { host = uri.host.slice(0, 253); } catch { continue; }
      const name = String(browser.contentTitle || tab.label || '').replace(/\s+/g, ' ').trim().slice(0, 80) || host;
      const ref = uuid();
      choices.set(ref, { tab, browser, global, url: uri.spec, name, host });
      tabs.push({ ref, name, host, url: uri.spec.slice(0, 200), active: tab === win.gBrowser.selectedTab });
    }
    this.mentionChoices.set(win, choices);
    return tabs;
  },
  // Shared document-bound minting, without touching the GUI picker choices.
  mintMention(win, entry, owner, reuse = true) {
    if (!ownerKey(owner) || win.closed || !sameDocument(entry)) return { error: 'changed' };
    if (reuse) for (const [id, mention] of this.mentions) {
      if (mention.win === win && mention.owner === owner && mention.global === entry.global && mention.url === entry.url && !mention.stale) {
        return { tab: { id, name: mention.name, host: mention.host } };
      }
    }
    // Oldest GUI draft references fall out first; CLI checks capacity first.
    const owned = [...this.mentions].filter(([, mention]) => mention.win === win);
    if (owned.length >= WINDOW_MENTIONS) this.mentions.delete(owned[0][0]);
    const id = uuid();
    this.mentions.set(id, { win, owner, browser: entry.browser, global: entry.global, url: entry.url, name: entry.name, host: entry.host });
    return { tab: { id, name: entry.name, host: entry.host } };
  },
  // Direct public-ID selection shares document binding, never picker state.
  taskMentions(win, tabs, owner) {
    if (!ownerKey(owner) || owner === 'new' || !Array.isArray(tabs) || !tabs.length || tabs.length > MENTION_LIMIT ||
        new Set(tabs).size !== tabs.length || win.closed) return { error: 'invalid_tabs' };
    const entries = [];
    for (const tab of tabs) {
      const browser = tab?.linkedBrowser, global = browser?.browsingContext?.currentWindowGlobal, uri = browser?.currentURI;
      if (!win.gBrowser.tabs.includes(tab) || tab.closing || tab.hidden || !browser?.isConnected || !global ||
          !['http', 'https'].includes(uri?.scheme)) return { error: 'tab_unavailable' };
      let host;
      try { host = uri.host.slice(0, 253); } catch { return { error: 'tab_unavailable' }; }
      entries.push({ browser, global, url: uri.spec, host,
        name: String(browser.contentTitle || tab.label || '').replace(/\s+/g, ' ').trim().slice(0, 80) || host });
    }
    // Unlike a GUI draft, a CLI preparation must not evict another draft.
    if ([...this.mentions.values()].filter(entry => entry.win === win).length + entries.length > WINDOW_MENTIONS) return { error: 'tabs_busy' };
    const refs = [];
    try {
      for (const entry of entries) {
        const value = this.mintMention(win, entry, owner, false);
        if (!value.tab) throw new Error('Document changed');
        refs.push(value.tab.id);
      }
      return { tabs: refs };
    } catch {
      this.releaseTaskMentions(owner, refs);
      return { error: 'tab_unavailable' };
    }
  },
  releaseTaskMentions(owner, refs) {
    if (!ownerKey(owner) || owner === 'new' || refs !== undefined && !mentionIds(refs)) return;
    // A lost preparation reply has no refs to name. Its private per-request
    // owner still permits cleanup without touching any GUI/conversation grant.
    for (const ref of refs ?? [...this.mentions.keys()]) if (this.mentions.get(ref)?.owner === owner) this.mentions.delete(ref);
  },
  async mentionRequest(win, data) {
    const action = data?.action;
    if (action === 'list') return { tabs: this.mentionTabs(win) };
    if (action === 'attach') {
      const entry = this.mentionChoices.get(win)?.get(data.ref);
      if (typeof data.ref !== 'string' || !entry || !ownerKey(data.owner)) return { error: 'invalid' };
      if (win.closed || !sameDocument(entry)) return { error: 'changed' };
      return this.mintMention(win, entry, data.owner);
    }
    const ids = mentionIds(data?.ids, action === 'release' ? WINDOW_MENTIONS : MENTION_LIMIT);
    if (!ids) throw new Error('Invalid tab references');
    if (action === 'release') {
      for (const id of ids) if (this.mentions.get(id)?.win === win) this.mentions.delete(id);
      return {};
    }
    if (!ownerKey(data.owner)) throw new Error('Invalid conversation');
    // A new conversation's draft moves to the conversation it just created.
    if (action === 'adopt' && data.owner !== 'new') {
      for (const id of ids) { const mention = this.mentions.get(id); if (mention?.win === win && mention.owner === 'new') mention.owner = data.owner; }
    } else if (action !== 'check') throw new Error('Unknown tab request');
    return { stale: ids.filter(id => {
      const mention = this.mentions.get(id);
      return !mention || mention.win !== win || mention.owner !== data.owner || mention.stale || win.closed || !sameDocument(mention);
    }) };
  },
  // A navigation, reload or closed tab ends every reference to its document;
  // nothing is moved to whatever the tab shows next.
  invalidateMentions(win, browser) {
    const ids = [];
    for (const [ref, choice] of this.mentionChoices.get(win) || []) {
      if (choice.browser === browser) this.mentionChoices.get(win).delete(ref);
    }
    for (const [id, mention] of this.mentions) {
      if (mention.win === win && mention.browser === browser && !mention.stale) { mention.stale = true; ids.push(id); }
    }
    for (const capture of this.attached.values()) {
      if (capture.win === win) for (const page of capture.pages) if (page.browser === browser) page.stale = true;
    }
    return ids;
  },
  // Text of a PDF the user attached, read by Firefox's own pdf.js viewer in an
  // anonymous, sandboxed hidden browser (PageExtractor's headless path). Only a
  // one-use URL of this app's conversation service is accepted.
  serviceOrigin: null,
  async imageDecode(scope, args) {
    const timeoutMs = fileReaderTimeout(args);
    const win = this.windows.get(scope), url = typeof args?.url === 'string' ? args.url : '';
    if (!win || win.closed || !this.serviceOrigin || !url.startsWith(this.serviceOrigin + '/pdf/') ||
        !/^[a-f0-9]{64}$/.test(url.slice(this.serviceOrigin.length + 5))) throw new Error('Invalid image request');
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    const controller = new win.AbortController();
    let timer, bitmap, expired = false;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
      expired = true; controller.abort(); reject(new Error('Image decode timed out'));
    }, timeoutMs); });
    const decode = async () => {
      const response = await win.fetch(url, { credentials: 'omit', redirect: 'error', signal: controller.signal });
      if (!response.ok || response.url !== url || win.closed || this.windows.get(scope) !== win) throw new Error('Image unavailable');
      const blob = await response.blob();
      if (blob.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(blob.type)) throw new Error('Invalid image');
      const value = await win.createImageBitmap(blob);
      // A decode finishing after the deadline still closes its own bitmap.
      if (expired || win.closed || this.windows.get(scope) !== win) { value.close(); throw new Error('Image unavailable'); }
      bitmap = value;
      if (!(bitmap.width > 0 && bitmap.height > 0)) throw new Error('Invalid image');
      return { decoded: true };
    };
    try { return await Promise.race([timeout, decode()]); }
    finally { clearTimeout(timer); controller.abort(); bitmap?.close(); }
  },
  async pdfText(scope, args) {
    const timeoutMs = fileReaderTimeout(args);
    const win = this.windows.get(scope), url = typeof args?.url === 'string' ? args.url : '';
    if (!win || win.closed || !this.serviceOrigin || !url.startsWith(this.serviceOrigin + '/pdf/') ||
        !/^[a-f0-9]{64}$/.test(url.slice(this.serviceOrigin.length + 5))) throw new Error('Invalid PDF request');
    const { PageExtractorParent } = ChromeUtils.importESModule('resource://gre/actors/PageExtractorParent.sys.mjs');
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('PDF read timed out')), timeoutMs); });
    try {
      const result = await Promise.race([timeout, PageExtractorParent.getHeadlessExtractor({ urlString: url, anonymousFetch: true,
        callback: actor => Promise.race([timeout, actor.getText()]) })]);
      // Controls other than tab/newline would only inflate the reply.
      const text = String(result?.text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
      return { text: text.slice(0, PDF_TEXT), truncated: text.length > PDF_TEXT };
    } finally { clearTimeout(timer); }
  },
  async handle({ op, scope, args }) {
    if (typeof scope !== 'string' || scope.length > 64) throw new Error('Invalid scope');
    if (op === 'pdf-text') return this.pdfText(scope, args);
    if (op === 'image-decode') return this.imageDecode(scope, args);
    if (op === 'attach-capture' || op === 'attach-read' || op === 'attach-release') return this.attachedOperation(op, scope, args);
    if (op === 'task-create') {
      const win = this.windows.get(scope);
      if (!win || win.closed || this.tasks.size >= 64) throw new Error('Invalid window');
      const id = Services.uuid.generateUUID().toString();
      this.tasks.set(id, { win, tabs: new Map(), label: 'AI 작업 ' + ++this.taskNumber,
        userContextId: win.gBrowser.selectedTab?.userContextId || 0 });
      return id;
    }
    if (op === 'task-release' || op === 'list_task_tabs' || op === 'select_task_option' || op === 'list_task_logins' || op === 'fill_task_login' ||
        op.endsWith('_task_tab') || op.endsWith('_task_element')) {
      return this.taskOperation(op, scope, args);
    }
    if (op === 'capture') {
      const win = this.windows.get(scope);
      if (!win || win.closed || this.captures.size >= 64) throw new Error('Invalid window');
      const browser = win.gBrowser.selectedBrowser;
      const global = browser.browsingContext?.currentWindowGlobal;
      if (!global || !/^https?:$/.test(browser.currentURI.scheme + ':')) return null;
      const id = Services.uuid.generateUUID().toString();
      this.captures.set(id, { win, browser, global, url: browser.currentURI.spec });
      return id;
    }
    if (op === 'release') { this.captures.delete(scope); return null; }
    if (op !== 'read') throw new Error('Unknown operation');
    const capture = this.captures.get(scope);
    const valid = () => capture && !capture.win.closed && capture.browser.isConnected &&
      capture.browser.browsingContext?.currentWindowGlobal === capture.global && capture.browser.currentURI.spec === capture.url;
    if (!valid()) throw new Error('Document changed');
    const result = await capture.global.getActor('BesidePage').sendQuery('Beside:ReadPage');
    if (!valid()) throw new Error('Document changed');
    return result;
  },
  // Binds a turn to the attached documents. References are spent here, so a sent
  // or foreign reference cannot be replayed into another turn or conversation.
  async attachedOperation(op, scope, args = {}) {
    if (op === 'attach-capture') {
      const win = this.windows.get(scope), refs = mentionIds(args?.tabs);
      if (!win || win.closed || this.attached.size >= 64) throw new Error('Invalid window');
      if (!refs || !refs.length || typeof args.owner !== 'string' || args.owner === 'new' || !ownerKey(args.owner)) throw new Error('Invalid attachments');
      const pages = [];
      for (const ref of new Set(refs)) {
        const mention = this.mentions.get(ref);
        const owned = mention?.win === win && mention.owner === args.owner;
        if (owned) this.mentions.delete(ref);
        const page = { page: String(pages.length + 1), name: owned ? mention.name : '', host: owned ? mention.host : '' };
        if (owned && !mention.stale && sameDocument(mention)) Object.assign(page, { url: mention.url, browser: mention.browser, global: mention.global, reads: 0 });
        pages.push(page);
      }
      const id = uuid();
      this.attached.set(id, { win, pages });
      return { scope: id, pages: pages.map(({ page, name, host, url, browser }) => ({ page, name, host, ...(browser ? { url: url.slice(0, 4096) } : {}), available: Boolean(browser) })) };
    }
    if (op === 'attach-release') { this.attached.delete(scope); return null; }
    const capture = this.attached.get(scope);
    const entry = capture?.pages.find(page => page.page === args?.page && page.browser);
    if (!entry || capture.win.closed) throw new Error('Unknown attached tab');
    if (!sameDocument(entry)) throw new Error('Document changed');
    if (++entry.reads > 3) throw new Error('Read limit reached');
    const page = await entry.global.getActor('BesidePage').sendQuery('Beside:ReadPage');
    if (!sameDocument(entry)) throw new Error('Document changed');
    // Several pages share one budget so a comparison stays within the model context.
    const budget = Math.min(PAGE_TEXT, Math.floor(ATTACHED_TEXT / capture.pages.filter(item => item.browser).length));
    const text = String(page.text || '');
    return { page: entry.page, title: page.title, url: page.url, text: text.slice(0, budget), truncated: Boolean(page.truncated) || text.length > budget, scope: page.scope };
  },
  // Firefox selects a page's popup right after TabOpen. Hand the selection back so
  // task work never takes the user's tab or leaves the wide conversation.
  keepSelection(win, popup) {
    const previous = win.gBrowser.selectedTab;
    this.quietSelections.add(popup);
    win.setTimeout(() => {
      this.quietSelections.delete(popup);
      if (win.closed || win.gBrowser.selectedTab !== popup || !previous?.isConnected) return;
      this.quietSelections.add(previous);
      win.gBrowser.selectedTab = previous;
      this.quietSelections.delete(previous);
    }, 0);
  },
  trackTab(task, tab) {
    for (const [id, prior] of task.tabs) if (prior === tab) return id;
    const id = Services.uuid.generateUUID().toString();
    task.tabs.set(id, tab);
    const browser = task.win.gBrowser;
    if (task.group?.isConnected) task.group.addTabs([tab]);
    else if (browser.addTabGroup) task.group = browser.addTabGroup([tab], { label: task.label, color: 'blue' });
    return id;
  },
  listTabs(task) {
    return [...task.tabs].filter(([, tab]) => tab.isConnected).map(([id, tab]) => ({ tab: id,
      title: (tab.linkedBrowser.contentTitle || tab.label || '').slice(0, 512), url: tab.linkedBrowser.currentURI.spec.slice(0, 4096) }));
  },
  async snapshot(tab, global) {
    const top = tab.linkedBrowser.browsingContext;
    const page = await global.getActor('BesidePage').sendQuery('Beside:Snapshot');
    const refs = new Map(page.elements.map(element => [element.ref, { global, context: top, chain: [] }]));
    const queue = (page.frames || []).map(frame => ({ frame, parent: top, global, chain: [] }));
    page.frames = [];
    let visited = 0;
    while (queue.length && visited++ < 8) {
      const entry = queue.shift();
      const context = entry.parent.children.find(child => child.id === entry.frame.context);
      const childGlobal = context?.currentWindowGlobal;
      if (!childGlobal || entry.parent.currentWindowGlobal !== entry.global) { page.truncated = true; continue; }
      try {
        const part = await childGlobal.getActor('BesidePage').sendQuery('Beside:Snapshot');
        if (context.currentWindowGlobal !== childGlobal) throw new Error('Frame changed');
        const chain = [...entry.chain, { parent: entry.parent, global: entry.global, ref: entry.frame.ref, context }];
        page.frames.push({ title: part.title, url: part.url, text: part.text.slice(0, 8000), truncated: part.truncated || part.text.length > 8000 });
        for (const element of part.elements) {
          if (page.elements.length >= 200) { page.truncated = true; break; }
          refs.set(element.ref, { global: childGlobal, context, chain });
          page.elements.push({ ...element, frame: part.url });
        }
        for (const frame of part.frames || []) queue.push({ frame, parent: context, global: childGlobal, chain });
      } catch { page.truncated = true; }
    }
    if (queue.length) page.truncated = true;
    if (top.currentWindowGlobal !== global) throw new Error('Document changed');
    page.scope = 'Rendered page, open shadow roots and up to eight visible HTTP(S) frames; existing text field values excluded.';
    this.snapshots.set(tab, { global, refs });
    return page;
  },
  async taskOperation(op, scope, args = {}) {
    const task = this.tasks.get(scope);
    if (!task || task.win.closed) throw new Error('Invalid task');
    const { win, tabs } = task;
    if (op === 'task-release') {
      this.tasks.delete(scope);
      for (const tab of tabs.values()) if (tab.isConnected) win.gBrowser.removeTab(tab);
      return { closed: true };
    }
    for (const [id, tab] of tabs) if (!tab.isConnected) tabs.delete(id);
    if (op === 'list_task_tabs') return { tabs: this.listTabs(task) };
    let id = args.tab, tab = tabs.get(id);
    if (op === 'open_task_tab') {
      if (tabs.size >= 8 || typeof args.url !== 'string' || args.url.length > 4096) throw new Error('Invalid URL or tab limit');
      const uri = Services.io.newURI(args.url);
      if (!['http', 'https'].includes(uri.scheme) || uri.userPass) throw new Error('Only HTTP(S) URLs are allowed');
      tab = win.gBrowser.addTab(uri.spec, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        inBackground: true, skipAnimation: true, userContextId: task.userContextId });
      if (!tab) throw new Error('Cannot open tab');
      id = this.trackTab(task, tab);
    }
    if (!tab?.isConnected) throw new Error('Unknown task tab');
    if (op === 'close_task_tab') {
      tabs.delete(id); win.gBrowser.removeTab(tab);
      return { tab: id, closed: true };
    }
    const browser = tab.linkedBrowser;
    const delay = ms => new Promise(resolve => win.setTimeout(resolve, ms));
    const ready = async () => {
      const deadline = Date.now() + 7000;
      while (browser.webProgress.isLoadingDocument || browser.currentURI.spec === 'about:blank') {
        if (!tab.isConnected || !this.tasks.has(scope) || Date.now() > deadline) throw new Error('Task page unavailable');
        await delay(100);
      }
      if (!['http', 'https'].includes(browser.currentURI.scheme)) throw new Error('Unsupported page');
      return browser.browsingContext.currentWindowGlobal;
    };
    try {
      const global = await ready();
      if (op === 'list_task_logins' || op === 'fill_task_login') {
        if (op === 'fill_task_login' && (typeof args.login !== 'string' || args.login.length > 64)) throw new Error('Invalid login');
        // Saved logins of the top document only; passwords stay in Firefox.
        const { BesidePasswords } = ChromeUtils.importESModule('resource:///modules/BesidePasswords.sys.mjs');
        return { tab: id, ...await BesidePasswords.agentOperation(op, { win, browser, global, task, args }) };
      }
      if (op === 'click_task_element' || op === 'fill_task_element' || op === 'select_task_option') {
        if (typeof args.ref !== 'string' || args.ref.length > 100) throw new Error('Invalid element');
        if (op === 'fill_task_element' && (typeof args.text !== 'string' || args.text.length > 2000)) throw new Error('Invalid text');
        if (op === 'select_task_option' && (typeof args.value !== 'string' || args.value.length > 2000)) throw new Error('Invalid option');
        const snapshot = this.snapshots.get(tab), target = snapshot?.refs.get(args.ref);
        this.snapshots.delete(tab);
        if (!target || snapshot.global !== global || target.context.currentWindowGlobal !== target.global) throw new Error('Stale element');
        for (const frame of target.chain) {
          if (frame.parent.currentWindowGlobal !== frame.global || frame.context.parent !== frame.parent) throw new Error('Frame changed');
          const current = await frame.global.getActor('BesidePage').sendQuery('Beside:FrameReady', { ref: frame.ref });
          if (current !== frame.context.id) throw new Error('Frame changed');
        }
        if (browser.browsingContext.currentWindowGlobal !== global || target.context.currentWindowGlobal !== target.global) throw new Error('Document changed');
        const action = await target.global.getActor('BesidePage').sendQuery('Beside:Act', { action: op, ref: args.ref, text: args.text, value: args.value });
        // Let synchronous popup/navigation events reach the parent before listing.
        await delay(100);
        return { tab: id, ...action, tabs: this.listTabs(task) };
      }
      if (!['open_task_tab', 'read_task_tab'].includes(op)) throw new Error('Unknown task operation');
      const page = await this.snapshot(tab, global);
      if (!tab.isConnected || browser.browsingContext.currentWindowGlobal !== global || !this.tasks.has(scope)) throw new Error('Document changed');
      return { tab: id, ...page };
    } catch (error) {
      // A failed open must not leave an unreachable tab without a returned id.
      if (op === 'open_task_tab') {
        tabs.delete(id);
        if (tab.isConnected) win.gBrowser.removeTab(tab);
      }
      throw error;
    }
  },

  // ── The CLI's page reads (page text, page snapshot) ─────────────────────
  // One read of the document `global` that the CLI's tab `tab` showed at `url`
  // when it was named; current(): that tab's browser now (it may have moved
  // to another window), or null once it closed. Returns a reply-writing
  // function that assembles the read, or { error }:
  // document_changed (the tab closed, or shows another document or URL: no
  // result mixes two), page_unsupported (page: pdf, other), page_unavailable,
  // page_timeout. Snapshots of one tab are read one at a time.
  controlRead({ tab, global, url, snapshot = false, current }) {
    // Start observing before the queue wait, not after it. A->B->A while
    // waiting is still a different URL lifetime, even in the same document.
    let watch;
    try { watch = this.controlWatch(current()?.browsingContext, global, url); }
    catch { return Promise.resolve({ error: 'page_unavailable' }); }
    const read = () => this.controlReadNow({ tab, global, url, snapshot, current, watch });
    if (!snapshot) return read();
    const run = (this.controlQueues.get(tab) || Promise.resolve()).then(read);
    const settled = run.then(() => {}, () => {});
    this.controlQueues.set(tab, settled);
    settled.then(() => { if (this.controlQueues.get(tab) === settled) this.controlQueues.delete(tab); });
    return run;
  },
  // Native progress notifications, not hashchange/popstate events or patched
  // page APIs. nsDocShell reports push/replaceState, fragment and history
  // traversal here; a same-URL state update also reports, so compare the URI.
  // BrowsingContextWebProgress propagates descendants: filter by context.
  // A watch is held by the read, then by its snapshot, and removed on release.
  controlWatch(context, global, url) {
    const progress = context.webProgress;
    let changed = false, released = false;
    const listener = {
      onLocationChange: (source, _request, location) => {
        if (source.browsingContext === context && (location?.spec !== url || context.currentWindowGlobal !== global)) changed = true;
      },
      QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
    };
    progress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_LOCATION);
    return {
      alive: () => {
        if (context.currentWindowGlobal !== global || global.documentURI?.spec !== url) changed = true;
        return !changed;
      },
      release: () => {
        if (released) return;
        released = true;
        try { progress.removeProgressListener(listener); } catch { /* context destroyed */ }
      },
    };
  },
  controlDocAlive(doc) {
    return doc.watch.alive() && doc.chain.every(link => link.watch.alive() && link.parent.currentWindowGlobal === link.global &&
      link.context.parent === link.parent && link.parent.children.includes(link.context));
  },
  async controlReadNow({ tab, global, url, snapshot, current, watch }) {
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    const deadline = Date.now() + CONTROL_PAGE.timeout;
    const id = snapshot ? 's' + hex16() : null;
    const topContext = current()?.browsingContext;
    const valid = () => { const browser = current(); return watch.alive() && Boolean(browser) && browser.browsingContext === topContext && browser.browsingContext?.currentWindowGlobal === global && browser.currentURI?.spec === url; };
    const watches = new Set([watch]);
    // Documents asked for a part of this snapshot; told to forget it unless it is kept.
    const asked = new Set();
    const release = targets => { if (id) for (const target of targets) this.releaseControl(target, id); };
    const query = async (target, budget) => {
      let actor;
      try { actor = target.getActor('BesidePage'); } catch { return { unsupported: 'no_actor' }; }
      asked.add(target);
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(() => resolve({ late: true }), Math.max(0, deadline - Date.now())); });
      try {
        return await Promise.race([actor.sendQuery('Beside:ControlRead', { snapshot: id, options: CONTROL_PAGE.options, optionValue: CONTROL_PAGE.optionValue, ...budget }), late]);
      } catch { return { failed: true }; } finally { clearTimeout(timer); }
    };
    const fail = error => { release(asked); asked.clear(); for (const item of watches) item.release(); watches.clear(); return error; };
    try {
      if (!valid()) return fail({ error: 'document_changed' });
      const skeleton = { tab, document: 'd' + global.innerWindowId, url: fitText(url, 2048), urlTruncated: url.length > 2048, title: '', loading: false,
        text: '', textTruncated: false, truncated: false, cut: [], frames: [], skippedFrames: { limit: 0, notWeb: 0, changed: 0, failed: 0 },
        ...(id ? { snapshot: id, elements: [] } : {}), scope: CONTROL_SCOPE };
      // The answer without page content, as large as it can get (every cut,
      // counts of five digits, a title of 200 characters of 6 bytes): what is
      // left is the room for text, frames and elements.
      const base = utf8(JSON.stringify({ ...skeleton, textTruncated: false, truncated: false, cut: CONTROL_CUTS, skippedFrames: { limit: 99999, notWeb: 99999, changed: 99999, failed: 99999 } })) + 1200;
      let estimate = 0, elementCount = 0;
      const room = () => Math.max(0, CONTROL_PAGE.bytes - base - estimate);
      const top = await query(global, { text: CONTROL_PAGE.text, bytes: room(), elements: CONTROL_PAGE.elements, frames: CONTROL_PAGE.frames });
      if (!valid()) return fail({ error: 'document_changed' });
      if (top.late) return fail({ error: 'page_timeout' });
      if (top.unsupported) return fail({ error: 'page_unsupported', page: top.unsupported === 'pdf' ? 'pdf' : 'other' });
      const first = this.controlPart(top);
      if (!first) return fail({ error: 'page_unavailable' });
      if (first.url !== fitText(url, 2048)) return fail({ error: 'document_changed' });
      const docs = [{ global, context: topContext, watch, parent: null, chain: [], part: first }];
      estimate += first.bytes; elementCount += first.elements.length;
      const cuts = new Set(), skipped = { limit: first.framesLeft, notWeb: 0, changed: 0, failed: 0 };
      const queue = first.frames.map(frame => ({ frame, parent: 0 }));
      // Frames breadth first, each checked to be where it was found: the frame
      // element's browsing context still a child of the document it was read
      // in, that document still its parent's current one, before and after its
      // own read. A frame that changed meanwhile (navigated, detached) is left
      // out (skippedFrames.changed), never mixed in; the top document changing
      // fails the whole read.
      while (queue.length) {
        if (docs.length - 1 >= CONTROL_PAGE.frames) { skipped.limit += queue.length; cuts.add('frames'); break; }
        if (Date.now() >= deadline) { skipped.failed += queue.length; cuts.add('time'); break; }
        const { frame, parent } = queue.shift(), owner = docs[parent];
        const context = owner.context?.children?.find(child => child.id === frame.context);
        const frameGlobal = context?.currentWindowGlobal;
        if (!frameGlobal || !this.controlDocAlive(owner)) { skipped.changed++; continue; }
        const frameURL = frameGlobal.documentURI?.spec;
        let frameWatch;
        try { frameWatch = this.controlWatch(context, frameGlobal, frameURL); watches.add(frameWatch); }
        catch { skipped.failed++; continue; }
        const read = await query(frameGlobal, { text: CONTROL_PAGE.text, bytes: Math.max(0, room() - 2600), elements: CONTROL_PAGE.elements - elementCount, frames: CONTROL_PAGE.frames });
        if (!valid()) return fail({ error: 'document_changed' });
        const moved = !frameWatch.alive() || context.parent !== owner.context || !owner.context.children.includes(context) || !this.controlDocAlive(owner);
        if (moved) { skipped.changed++; continue; }
        if (read.late) { skipped.failed++; cuts.add('time'); continue; }
        if (read.unsupported) { skipped.notWeb++; continue; }
        if (read.failed) { skipped.failed++; continue; }
        const part = this.controlPart(read);
        if (!part) { skipped.failed++; continue; }
        // The actor may already report a changed URL before native progress
        // reaches the parent. Never label that part with the earlier URL.
        if (part.url !== fitText(frameURL, 2048)) { skipped.changed++; continue; }
        docs.push({ global: frameGlobal, context, watch: frameWatch, parent,
          chain: [...owner.chain, { parent: owner.context, global: owner.global, watch: owner.watch, ref: frame.ref, context }], part, url: frameURL });
        estimate += part.bytes + 2600; elementCount += part.elements.length; skipped.limit += part.framesLeft;
        for (const inner of part.frames) queue.push({ frame: inner, parent: docs.length - 1 });
      }
      // Assemble in the synchronous step that writes the reply. Recheck ALL
      // earlier documents after the last awaited query, including each parent
      // chain. No old frame part/ref can survive an already observed change.
      return () => {
        try {
          if (!valid()) return fail({ error: 'document_changed' });
          const live = [], indexes = new Map();
          for (const [index, doc] of docs.entries()) {
            if (index && (!indexes.has(doc.parent) || !this.controlDocAlive(doc))) { skipped.changed++; continue; }
            indexes.set(index, live.length);
            live.push({ ...doc, parent: index ? indexes.get(doc.parent) : null });
          }
          const { result, refs, kept } = this.controlAssemble(skeleton, live, cuts, skipped);
          const keptDocs = live.slice(0, kept), keptGlobals = new Set(keptDocs.map(doc => doc.global));
          release([...asked].filter(target => !keptGlobals.has(target)));
          asked.clear();
          const keptWatches = new Set(id ? keptDocs.map(doc => doc.watch) : []);
          for (const item of watches) if (!keptWatches.has(item)) { item.release(); watches.delete(item); }
          if (id) this.keepControlSnapshot({ id, tab, global, url, current, refs, alive: valid,
            docs: keptDocs.map(({ global: docGlobal, context, chain, watch: docWatch }) => ({ global: docGlobal, context, chain, watch: docWatch })) });
          return result;
        } catch (error) { fail(null); throw error; }
      };
    } catch (error) { fail(null); throw error; }
  },
  // One document's part as its child answered it, bounded again here (a
  // content process does not choose the size or shape of the answer); null
  // when it is not a part at all.
  controlPart(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string' || !Array.isArray(raw.elements) || !Array.isArray(raw.frames) || !Array.isArray(raw.cut)) return null;
    const text = fitText(raw.text, CONTROL_PAGE.text);
    const elements = raw.elements.slice(0, CONTROL_PAGE.elements).filter(row => row && typeof row.ref === 'string' && row.ref.length <= 64).map(row => ({
      ref: row.ref, role: clip(row.role, 64), ...(typeof row.type === 'string' ? { type: clip(row.type, 64) } : {}), name: clip(row.name, 200),
      ...(row.scrollable === true ? { scrollable: true } : {}),
      ...(Array.isArray(row.options) ? { options: row.options.slice(0, CONTROL_PAGE.options).map(option => ({ value: clip(option?.value, CONTROL_PAGE.optionValue),
        label: clip(option?.label, 200), disabled: option?.disabled === true })), optionsTruncated: row.optionsTruncated === true || row.options.length > CONTROL_PAGE.options } : {}) }));
    const frames = raw.frames.slice(0, CONTROL_PAGE.frames).filter(frame => frame && typeof frame.ref === 'string' && frame.ref.length <= 64 && Number.isSafeInteger(frame.context));
    return { text, textTruncated: raw.textTruncated === true || text.length < raw.text.length, title: clip(raw.title, 200), url: clip(raw.url, 2048),
      urlTruncated: raw.urlTruncated === true, cut: raw.cut.filter(item => CONTROL_CUTS.includes(item)), elements, frames,
      // Visible frames it found past its frame bound (not listed, never read).
      framesLeft: Number.isSafeInteger(raw.framesLeft) && raw.framesLeft > 0 ? Math.min(raw.framesLeft, 100000) : 0,
      bytes: jsonBytes(text) + elements.reduce((sum, row) => sum + utf8(JSON.stringify(row)) + 48, 0) };
  },
  // The answer, in read order (the top document's text, its elements, then
  // each frame and its elements) for as long as it fits CONTROL_PAGE.bytes,
  // counted exactly; what does not fit is left out from there on (cut bytes),
  // a text cut where it fits. Every element answered gets its ref here, so no
  // ref is answered that this snapshot does not hold.
  controlAssemble(skeleton, docs, cuts, skipped) {
    const result = { ...skeleton, title: docs[0].part.title, skippedFrames: { ...skipped } };
    const elements = skeleton.elements ? [] : null, frames = [], refs = new Map();
    for (const doc of docs) for (const item of doc.part.cut) cuts.add(item);
    // Every cut a read can add here already counted, and one byte of slack per number.
    let size = utf8(JSON.stringify({ ...result, truncated: false, textTruncated: false, cut: [...new Set([...cuts, 'bytes'])] })) + 8;
    const limit = CONTROL_PAGE.bytes;
    let full = false, kept = 0;
    const addElements = (doc, index) => {
      if (!elements) return;
      for (const { ref: own, ...row } of doc.part.elements) {
        // The CLI's ref is made here; the child's own stays inside the app.
        const item = { ref: 'e' + hex16(), frame: index, ...row };
        const cost = utf8(JSON.stringify(item)) + 1;
        if (size + cost > limit) { full = true; cuts.add('bytes'); return; }
        size += cost; elements.push(item); refs.set(item.ref, { frame: index, ref: own });
      }
    };
    for (const [index, doc] of docs.entries()) {
      if (full) break;
      if (index === 0) {
        let text = doc.part.text;
        if (size + jsonBytes(text) > limit) { text = fitText(text, text.length, limit - size); full = true; cuts.add('bytes'); }
        size += jsonBytes(text);
        Object.assign(result, { text, textTruncated: doc.part.textTruncated || text.length < doc.part.text.length });
        kept = 1;
        if (!full) addElements(doc, 0);
        continue;
      }
      const entry = { frame: index, parent: doc.parent, document: 'd' + doc.global.innerWindowId, url: fitText(doc.url, 2048), urlTruncated: doc.url.length > 2048 || doc.part.urlTruncated,
        title: doc.part.title, text: '', textTruncated: doc.part.textTruncated };
      const empty = utf8(JSON.stringify(entry)) + 1;
      if (size + empty > limit) { full = true; cuts.add('bytes'); break; }
      let text = doc.part.text;
      if (size + empty + jsonBytes(text) > limit) { text = fitText(text, text.length, limit - size - empty); full = true; cuts.add('bytes'); }
      Object.assign(entry, { text, textTruncated: entry.textTruncated || text.length < doc.part.text.length });
      size += empty + jsonBytes(text);
      frames.push(entry); kept = index + 1;
      if (!full) addElements(doc, index);
    }
    // Frames left out at the byte bound are not counted as read.
    if (kept < docs.length) skipped.limit += docs.length - kept;
    result.frames = frames;
    result.skippedFrames = { ...skipped };
    if (elements) result.elements = elements;
    result.cut = CONTROL_CUTS.filter(item => cuts.has(item));
    result.truncated = result.cut.length > 0;
    if (utf8(JSON.stringify(result)) > limit) throw new Error('Page answer over its bound');
    return { result, refs, kept };
  },
  releaseControl(target, id) {
    try { target.getActor('BesidePage').sendAsyncMessage('Beside:ControlRelease', { snapshot: id }); } catch { /* the document is gone, and its snapshots with it */ }
  },
  // Kept until its document goes (checked whenever one is kept), or the
  // oldest beyond CONTROL_PAGE.perTab of its tab or snapshots of all: never
  // the one just made, so every ref it answered names what it named.
  keepControlSnapshot(entry) {
    for (const [key, old] of this.controlSnapshots) if (!old.alive()) this.dropControlSnapshot(key);
    this.controlSnapshots.set(entry.id, entry);
    const own = [...this.controlSnapshots.values()].filter(item => item.tab === entry.tab);
    for (const old of own.slice(0, Math.max(0, own.length - CONTROL_PAGE.perTab))) this.dropControlSnapshot(old.id);
    while (this.controlSnapshots.size > CONTROL_PAGE.snapshots) this.dropControlSnapshot(this.controlSnapshots.keys().next().value);
  },
  dropControlSnapshot(id) {
    const entry = this.controlSnapshots.get(id);
    if (!entry) return;
    this.controlSnapshots.delete(id);
    for (const doc of entry.docs) { this.releaseControl(doc.global, id); doc.watch.release(); }
  },
  // Whether the element `ref` of the CLI's snapshot `snapshot` of tab `tab`
  // still names the element it listed: the snapshot is this tab's, its
  // document still shown at the same URL and not hidden since (a tab moved
  // to another window keeps it), every frame on the way still the same
  // document in the same frame element, and the element still in its
  // document. Reads only. For the commands that act on an element (page
  // click, fill, select: not implemented yet) and the verifier. { ok, frame,
  // document } or { error: snapshot_unknown, ref_unknown, document_changed,
  // frame_changed, element_gone }. AI references are not CLI refs here, and
  // CLI refs are not the AI's (BesidePageChild keeps them apart).
  async controlRef({ tab, snapshot, ref }) {
    const entry = typeof snapshot === 'string' ? this.controlSnapshots.get(snapshot) : null;
    if (!entry || entry.tab !== tab) return { error: 'snapshot_unknown' };
    if (!entry.alive()) { this.dropControlSnapshot(snapshot); return { error: 'document_changed' }; }
    const target = typeof ref === 'string' ? entry.refs.get(ref) : null;
    if (!target) return { error: 'ref_unknown' };
    const ask = async (global, data) => {
      try { return await global.getActor('BesidePage').sendQuery('Beside:ControlCheck', { snapshot, ...data }); } catch { return { valid: false, reason: 'gone' }; }
    };
    if ((await ask(entry.global, {})).valid !== true || !entry.alive()) { this.dropControlSnapshot(snapshot); return { error: 'document_changed' }; }
    const doc = entry.docs[target.frame];
    if (!this.controlDocAlive(doc)) return { error: 'frame_changed' };
    for (const link of doc.chain) {
      if (link.parent.currentWindowGlobal !== link.global || link.context.parent !== link.parent) return { error: 'frame_changed' };
      if ((await ask(link.global, { frame: link.ref, context: link.context.id })).valid !== true) return { error: 'frame_changed' };
    }
    if (doc.context.currentWindowGlobal !== doc.global) return { error: 'frame_changed' };
    const answer = await ask(doc.global, { ref: target.ref });
    if (!entry.alive()) { this.dropControlSnapshot(snapshot); return { error: 'document_changed' }; }
    if (!this.controlDocAlive(doc)) return { error: 'frame_changed' };
    if (answer.valid !== true) return { error: answer.reason === 'element' ? 'element_gone' : target.frame ? 'frame_changed' : 'document_changed' };
    return { ok: true, frame: target.frame, document: 'd' + doc.global.innerWindowId };
  },
  controlWait(args, current, status) {
    const { tab, snapshot, ref, ready, state, token, started, deadline } = args;
    const browser = current(), top = browser?.browsingContext, global = top?.currentWindowGlobal;
    if (!global) return { error: 'page_unavailable' };
    const url = browser.currentURI.spec;
    const entry = snapshot ? this.controlSnapshots.get(snapshot) : null;
    if (snapshot && entry?.tab !== tab) return { error: 'snapshot_unknown' };
    if (entry && (!entry.alive() || entry.global !== global)) return { error: 'document_changed' };
    const target = entry?.refs.get(ref);
    if (entry && !target) return { error: 'ref_unknown' };
    const doc = target && entry.docs[target.frame];
    if (doc && !this.controlDocAlive(doc)) return { error: 'frame_changed' };
    if (this.controlWaits.size >= 32 || this.controlWaits.has(token)) return { error: 'wait_busy' };
    const identity = context => ({ context: context.id, document: context.currentWindowGlobal.innerWindowId });
    const owners = doc ? [...doc.chain.map(link => ({ global: link.global, context: link.parent, url: link.global.documentURI.spec,
      kind: 'frame', frame: link.ref, child: link.context.id })), { global: doc.global, context: doc.context, url: doc.global.documentURI.spec, kind: 'element' }]
      : [{ global, context: top, url, kind: 'document' }];
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    const watch = this.controlWatch(top, global, url);
    const guard = () => {
      try {
        const failure = status();
        if (failure) return failure;
        const now = current();
        if (now?.browsingContext !== top || now.currentURI?.spec !== url || !watch.alive()) return 'document_changed';
        if (entry && (this.controlSnapshots.get(snapshot) !== entry || !entry.alive())) return 'document_changed';
        if (doc && !this.controlDocAlive(doc)) return 'frame_changed';
        return Date.now() >= deadline ? 'wait_timeout' : null;
      } catch { return 'document_changed'; }
    };
    return new Promise(resolve => {
      const actors = new Map(), samples = new Map();
      let timer, lifetime, roundStarted, round = 0, ended = false;
      const finish = result => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        clearTimeout(lifetime);
        this.controlWaits.delete(token);
        for (const actor of actors.keys()) {
          try { actor.sendAsyncMessage('Beside:ControlWaitCancel', { token }); } catch { /* actor gone */ }
        }
        resolve(result);
        // The final pipe step still needs the top URL watch when reporting a match.
        if (typeof result !== 'function') watch.release();
      };
      const tick = () => {
        try {
          const error = guard();
          if (error) { finish({ error }); return; }
          if (!round || samples.size === actors.size) {
            samples.clear();
            round++;
            roundStarted = Date.now();
            for (const [actor, owner] of actors) {
              actor.sendAsyncMessage('Beside:ControlWaitProbe', round === 1 ? {
                token, round, deadline, url: owner.url, kind: owner.kind, snapshot, ref: target?.ref, frame: owner.frame, context: owner.child,
                condition: state, document: owner.global.innerWindowId, chain: owner.chain,
              } : { token, round });
            }
          }
          if (!ended) timer = setTimeout(tick, WAIT_SAMPLE_MS);
        } catch { finish({ error: guard() || 'wait_unavailable' }); }
      };
      const reply = (actor, data) => {
        const owner = actors.get(actor);
        if (ended || !owner || (data.round !== null && (data.round !== round || samples.has(actor)))) return;
        const error = guard();
        if (error) { finish({ error }); return; }
        if (data.error) {
          const reason = WAIT_ERRORS.has(data.error) ? data.error : 'wait_unavailable';
          finish({ error: owner.global !== global && reason === 'document_changed' ? 'frame_changed' : reason });
          return;
        }
        const allowed = owner.kind === 'document' ? ['loading', 'interactive', 'complete']
          : owner.kind === 'frame' || state === 'visible' || state === 'hidden' ? ['visible', 'hidden'] : ['enabled', 'disabled'];
        if (data.round === null || !allowed.includes(data.state)) { finish({ error: 'wait_unavailable' }); return; }
        samples.set(actor, data.state);
        if (samples.size !== actors.size) return;
        // A delayed embedding reply must not turn older visibility samples
        // from other content processes into a match.
        if (actors.size > 1 && Date.now() - roundStarted > 2 * WAIT_SAMPLE_MS) return;
        const values = [...actors.keys()].map(item => samples.get(item));
        const targetState = values.at(-1), hiddenFrame = values.slice(0, -1).includes('hidden');
        const observed = hiddenFrame && ['visible', 'hidden'].includes(state) ? 'hidden' : targetState;
        const matched = ready ? observed === ready || ready === 'interactive' && observed === 'complete'
          : observed === state && (!hiddenFrame || state === 'hidden');
        if (matched) finish(() => {
          try {
            const failure = guard();
            if (failure) return { error: failure };
            return { tab, document: 'd' + (doc?.global || global).innerWindowId, matched: true, state: observed, elapsedMs: Date.now() - started,
              ...(entry ? { snapshot, ref } : {}) };
          } finally { watch.release(); }
        });
      };
      try {
        for (const [i, owner] of owners.entries()) {
          owner.chain = owners.slice(0, i + 1).reverse().map(item => identity(item.context));
          actors.set(owner.global.getActor('BesidePage'), owner);
        }
        this.controlWaits.set(token, { reply, finish });
        lifetime = setTimeout(() => finish({ error: guard() || 'wait_timeout' }), Math.max(0, deadline - Date.now()));
        tick();
      } catch { finish({ error: 'wait_unavailable' }); }
    });
  },
  controlActionQueues: new Map(),
  controlScroll(args, current, available) {
    // Pin identity and start URL watches BEFORE the per-tab queue. A queued
    // request never retargets the document shown later under the same tab ID.
    const deadline = Date.now() + CONTROL_PAGE.timeout, browser = current();
    const top = browser?.browsingContext, global = top?.currentWindowGlobal;
    const entry = args.snapshot ? this.controlSnapshots.get(args.snapshot) : null;
    if (args.snapshot && (!entry || entry.tab !== args.tab)) return Promise.resolve({ error: 'snapshot_unknown' });
    const ref = entry?.refs.get(args.ref);
    if (entry && !ref) return Promise.resolve({ error: 'ref_unknown' });
    let context = entry ? entry.docs[ref.frame].context : top;
    if (!entry && args.document && args.document !== 'd' + global?.innerWindowId) {
      const queue = top ? [top] : [];
      context = null;
      let limited = false;
      for (let index = 0; index < queue.length; index++) {
        const item = queue[index];
        if ('d' + item.currentWindowGlobal?.innerWindowId === args.document) { context = item; break; }
        for (const child of item.children) {
          if (queue.length >= 256) { limited = true; break; }
          queue.push(child);
        }
      }
      if (!context) return Promise.resolve({ error: 'scroll_refused', reason: limited ? 'frame_limit' : 'document_unknown' });
    }
    const docs = [], watches = [];
    try {
      for (let item = context; item; item = item.parent) {
        if (docs.length > CONTROL_PAGE.frames) throw new Error('frame_limit');
        const owner = item.currentWindowGlobal;
        if (!owner) throw new Error('document_changed');
        const url = owner.documentURI?.spec;
        if (!/^https?:\/\//.test(url) || owner.documentPrincipal?.schemeIs?.('resource')) throw new Error('page_kind');
        const watch = this.controlWatch(item, owner, url);
        watches.push(watch);
        docs.push({ context: item, global: owner, watch });
      }
      if (docs.at(-1)?.context !== top) throw new Error('frame_changed');
    } catch (error) {
      for (const watch of watches) watch.release();
      return Promise.resolve({ error: 'scroll_refused', reason: ['frame_limit', 'document_changed', 'page_kind', 'frame_changed'].includes(error.message) ? error.message : 'actor_lost' });
    }
    const run = (this.controlActionQueues.get(args.tab) || Promise.resolve()).then(() =>
      this.controlScrollNow(args, { current, available, top, global, entry, ref, docs, deadline }));
    const settled = run.then(() => {}, () => {}).finally(() => { for (const watch of watches) watch.release(); });
    this.controlActionQueues.set(args.tab, settled);
    settled.then(() => { if (this.controlActionQueues.get(args.tab) === settled) this.controlActionQueues.delete(args.tab); });
    return run;
  },
  async controlScrollNow(args, { current, available, top, global, entry, ref, docs, deadline }) {
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    const prepared = [];
    let ended = false, dispatched = false, timer;
    const fail = reason => ({ error: dispatched ? 'scroll_unknown' : 'scroll_refused', reason });
    const guard = () => {
      const absent = available();
      if (absent) return absent.error === 'scroll_refused' ? absent.reason : absent.error;
      if (ended || Date.now() >= deadline) return 'deadline';
      if (current()?.browsingContext !== top || top.currentWindowGlobal !== global || !docs.at(-1).watch.alive()) return 'document_changed';
      if (entry && (this.controlSnapshots.get(args.snapshot) !== entry || !entry.alive())) return 'document_changed';
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i], parent = docs[i + 1];
        if (!doc.watch.alive() || parent && (doc.context.parent !== parent.context || !parent.context.children.includes(doc.context))) return 'frame_changed';
      }
      return null;
    };
    const cancel = () => { for (const item of prepared) { try { item.actor.sendAsyncMessage('Beside:ControlCancel', { token: item.token }); } catch { /* gone */ } } };
    const work = async () => {
      let reason = guard();
      if (reason) return fail(reason);
      if (entry) {
        const checked = await this.controlRef({ tab: args.tab, snapshot: args.snapshot, ref: args.ref });
        if (checked.error) return checked;
      }
      // Target then each embedding, with no focus/scroll. Tokens pin node
      // identity even for document viewport requests without a public snapshot.
      for (let i = 0; i < docs.length; i++) {
        reason = guard();
        if (reason) return fail(reason);
        const doc = docs[i], actor = doc.global.getActor('BesidePage');
        const link = entry && i ? entry.docs[ref.frame].chain.find(item => item.global === doc.global) : null;
        const result = await actor.sendQuery('Beside:ControlScrollPrepare', {
          kind: i ? 'frame' : entry ? 'element' : 'viewport', document: doc.global.innerWindowId, deadline,
          chain: docs.slice(i).map(item => ({ context: item.context.id, document: item.global.innerWindowId })),
          ...(entry ? { snapshot: args.snapshot, ...(i ? { frame: link?.ref } : { ref: ref.ref }) } : {}),
          ...(i ? { context: docs[i - 1].context.id } : {}),
        });
        if (/^a[a-f0-9]{16}$/.test(result?.token)) prepared.push({ actor, token: result.token });
        reason = guard();
        if (reason) return fail(reason);
        if (result?.error) return result;
        if (!result?.token || prepared.length !== i + 1) return fail('reply_invalid');
      }
      for (const item of prepared) {
        const checked = await item.actor.sendQuery('Beside:ControlScrollCheck', { token: item.token });
        reason = guard();
        if (reason || checked?.valid !== true) return fail(reason || checked?.reason || 'frame_changed');
      }
      reason = guard();
      if (reason) return fail(reason);
      const target = prepared[0];
      dispatched = true;
      const result = await target.actor.sendQuery('Beside:ControlScrollCommit', { token: target.token, mode: args.mode, x: args.x, y: args.y });
      if (result?.error) return result; // actor distinguishes pre-effect refusal
      reason = guard();
      if (reason) return fail(reason);
      for (const item of prepared.slice(1)) {
        const checked = await item.actor.sendQuery('Beside:ControlScrollCheck', { token: item.token });
        reason = guard();
        if (reason || checked?.valid !== true) return fail(reason || checked?.reason || 'frame_changed');
      }
      const validPosition = value => value && ['x', 'y'].every(key => Number.isFinite(value[key]) && Math.abs(value[key]) <= 1000000000);
      if (!validPosition(result?.before) || !validPosition(result?.after) || result.changed !== (result.before.x !== result.after.x || result.before.y !== result.after.y)) return fail('reply_invalid');
      return { tab: args.tab, document: 'd' + docs[0].global.innerWindowId, target: entry ? 'element' : 'viewport', mode: args.mode || 'by',
        ...(entry ? { snapshot: args.snapshot, ref: args.ref } : {}), before: result.before, after: result.after, changed: result.changed };
    };
    try {
      return await Promise.race([work().finally(cancel), new Promise(resolve => { timer = setTimeout(() => resolve(fail('deadline')), Math.max(0, deadline - Date.now())); })]);
    } catch { return fail(guard() || 'actor_lost'); }
    finally { ended = true; clearTimeout(timer); cancel(); }
  },
  controlAction(args, available) {
    // Serialize only CLI actions on this tab; independent tabs and the AI's
    // task protocol keep their own ownership. A queued action has the same
    // deadline as when received, so it cannot start after its timeout reply.
    const deadline = Date.now() + CONTROL_PAGE.timeout;
    const run = (this.controlActionQueues.get(args.tab) || Promise.resolve()).then(() => this.controlActionNow(args, available, deadline));
    const settled = run.then(() => {}, () => {});
    this.controlActionQueues.set(args.tab, settled);
    settled.then(() => { if (this.controlActionQueues.get(args.tab) === settled) this.controlActionQueues.delete(args.tab); });
    return run;
  },
  async controlActionNow({ tab, snapshot, ref, action, text, value }, available, deadline) {
    const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
    let touched = false, ended = false, token = null, actor = null, timer;
    const embeddings = [];
    const expired = () => Date.now() >= deadline;
    const stale = () => available() || (ended || expired() ? { error: 'page_timeout' } : null);
    const entry = this.controlSnapshots.get(snapshot), target = entry?.tab === tab ? entry.refs.get(ref) : null;
    if (!entry || entry.tab !== tab) return { error: 'snapshot_unknown' };
    if (!target) return { error: 'ref_unknown' };
    const doc = entry.docs[target.frame];
    const interrupt = reason => ({ error: 'action_unknown', reason });
    const cancel = () => {
      if (token && actor) { try { actor.sendAsyncMessage('Beside:ControlCancel', { token }); } catch { /* actor gone */ } }
      for (const item of embeddings) { try { item.actor.sendAsyncMessage('Beside:ControlCancel', { token: item.token }); } catch { /* actor gone */ } }
    };
    const chain = item => [{ context: item.context.id, document: item.global.innerWindowId },
      ...[...item.chain].reverse().map(link => ({ context: link.parent.id, document: link.global.innerWindowId }))];
    const work = async () => {
      let error = stale();
      if (error) return error;
      const initial = await this.controlRef({ tab, snapshot, ref });
      if (initial.error) return initial;
      error = stale();
      if (error) return error;
      // Scroll first, then freeze. Gecko's target scrollIntoView propagates
      // across remote embeddings; freezing before that would reject our own
      // intentional scroll. Every wait still checks the original lifetime.
      const prepareFrames = async positionOnly => { for (const link of doc.chain) {
        if (!entry.alive() || !this.controlDocAlive(doc)) return touched ? interrupt('frame_changed') : { error: 'frame_changed' };
        const owner = entry.docs.find(item => item.global === link.global);
        touched = true;
        const frameActor = link.global.getActor('BesidePage');
        const ready = await frameActor.sendQuery('Beside:ControlPrepare', {
          snapshot, frame: link.ref, context: link.context.id, action: 'frame', chain: chain(owner), deadline, positionOnly, positioned: !positionOnly,
        });
        if (typeof ready?.token === 'string') embeddings.push({ actor: frameActor, token: ready.token });
        if (ready?.ready !== true || !positionOnly && !/^a[a-f0-9]{16}$/.test(ready?.token)) return interrupt(ready?.reason || 'frame_changed');
        error = stale();
        if (error) return interrupt(error.error);
        if (!entry.alive() || !this.controlDocAlive(doc)) return interrupt('frame_changed');
      } return null; };
      actor = doc.global.getActor('BesidePage');
      touched = true;
      const args = { snapshot, ref: target.ref, action, text, value, chain: chain(doc), deadline };
      if (doc.chain.length) {
        error = await prepareFrames(true);
        if (error) return error;
        const positioned = await actor.sendQuery('Beside:ControlPrepare', { ...args, positionOnly: true });
        error = stale();
        if (error || !entry.alive() || !this.controlDocAlive(doc)) return interrupt(error?.error || 'frame_changed');
        if (positioned?.ready !== true) return positioned?.error ? positioned : interrupt('preparation_failed');
        error = await prepareFrames(false);
        if (error) return error;
      }
      const prepared = await actor.sendQuery('Beside:ControlPrepare', { ...args, positioned: !!doc.chain.length });
      if (prepared?.error) return prepared;
      if (typeof prepared?.token !== 'string' || !/^a[a-f0-9]{16}$/.test(prepared.token)) return interrupt('preparation_failed');
      token = prepared.token;
      const checked = await this.controlRef({ tab, snapshot, ref });
      error = stale();
      if (checked.error || error) return interrupt(checked.error || error.error);
      // Map the original token's client point from the innermost content box
      // outward. Each embedding token pins its node, geometry and lifetime.
      // Recheck the same points after the round trip; no centre substitution.
      let point = prepared.point;
      for (const item of [...embeddings].reverse()) {
        item.point = point;
        const checkedFrame = await item.actor.sendQuery('Beside:ControlCheck', { token: item.token, point });
        error = stale();
        if (error || checkedFrame?.valid !== true || !entry.alive() || !this.controlDocAlive(doc)) return interrupt(error?.error || checkedFrame?.reason || 'frame_changed');
        point = checkedFrame.point;
      }
      for (const item of embeddings) {
        const checkedFrame = await item.actor.sendQuery('Beside:ControlCheck', { token: item.token, point: item.point });
        error = stale();
        if (error || checkedFrame?.valid !== true || !entry.alive() || !this.controlDocAlive(doc)) return interrupt(error?.error || checkedFrame?.reason || 'frame_changed');
      }
      if (this.controlSnapshots.get(snapshot) !== entry || !entry.alive() || !this.controlDocAlive(doc)) return interrupt('document_changed');
      // The commit consumes a single-use token in that original actor. It
      // never resolves a public ref again or routes through the AI's refs.
      const result = await actor.sendQuery('Beside:ControlCommit', { token });
      if (result?.error) return result;
      if (!result || !['matched', 'adjusted', 'rejected', 'dispatched'].includes(result.status)) return interrupt('reply_invalid');
      const after = available()?.error === 'tab_not_found' ? 'tab_closed' : !entry.alive() ? 'document_changed'
        : !this.controlDocAlive(doc) ? 'frame_changed' : result.after;
      // A click acknowledges dispatch only. Its navigation/popup may already
      // have changed the target; tabs list observes it, no invented navigation
      // id and no automatic dialog handling or retry. A value result requires
      // its owning document still be observable at the parent as well.
      if (action !== 'click' && after !== 'same') return interrupt(after);
      return { tab, snapshot, ref, action, frame: target.frame, document: 'd' + doc.global.innerWindowId,
        status: result.status, changed: result.changed, events: result.events, after };
    };
    try {
      return await Promise.race([work().finally(cancel), new Promise(resolve => { timer = setTimeout(() => resolve(touched ? interrupt('deadline') : { error: 'page_timeout' }), Math.max(0, deadline - Date.now())); })]);
    } catch { return touched ? interrupt('actor_lost') : { error: 'page_unavailable' }; }
    finally {
      ended = true;
      clearTimeout(timer);
      cancel();
    }
  },
};

// Node imports BesidePages for its bridge tests. Only Gecko instantiates the
// window actor; ordinary AI and CLI queries still use the same child actor.
export const BesidePageParent = typeof JSWindowActorParent === 'undefined' ? undefined : class BesidePageParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    if (name === 'Beside:ControlWaitReply') BesidePages.controlWaits.get(data?.token)?.reply(this, data);
  }
};
