// page text and page snapshot from the CLI down to the page actor, run from
// their real sources: the CLI (child process), broker, control adapter and
// BrowserBridge; the browser parent's BesideControl and BesidePages; and the
// page actor BesidePageChild, each document's own instance, on a small DOM
// fixture (elements, text, open and closed shadow roots, slots, iframes,
// computed style and boxes; every value read, scroll, focus or event on it is
// recorded). The parent's Firefox objects are fixtures too: windows and tabs,
// browsing contexts (children, parent, currentWindowGlobal), window globals
// whose actors answer in order with structured clones, and navigations that
// replace a global, fire pagehide (also into the back-forward cache, and a
// frame loader swap's) and destroy the old actor. Firefox itself is
// verify-headless's job (build/verify_cli.py page_scenarios).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ELEMENT_REF, SNAPSHOT_ID } from '../src/control/protocol.mjs';
import { PAGE_LIMITS, cliOutput, command, validate } from '../src/control/registry.mjs';
import { BrowserBridge, browserTurn } from '../src/browser-bridge.mjs';
import { browserControl } from '../src/control/browser.mjs';
import { startControlBroker } from '../src/control/broker.mjs';
import { connect } from '../src/control/client.mjs';
import { readRecords } from '../src/control/discovery.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const controlDir = () => join(mkdtempSync(join(realpathSync('/tmp'), 'beside-test-')), 'c');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const turn = () => new Promise(resolve => setImmediate(resolve));
const bytes = value => Buffer.byteLength(JSON.stringify(value));

// A parent module's real source, with its imports passed in as values.
function load(file, names, imports) {
  const source = readFileSync(join(root, file), 'utf8').replace(/^import [^;]*;\n/gm, '').replace(/^export (const|class) /gm, '$1 ');
  return new Function(...Object.keys(imports), `${source}\nreturn { ${names.join(', ')} };`)(...Object.values(imports));
}

const Services = {
  startup: { shuttingDown: false },
  focus: { setFocus(node, flags) { assert.equal(flags, 6); node.focus(); } },
  uuid: { generateUUID: () => ({ toString: () => '{' + randomUUID() + '}' }) },
  prefs: { getStringPref: () => '', setStringPref() {}, getBoolPref: (_, value) => value, getIntPref: (_, value) => value },
  appinfo: { version: '157.0' }, obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
  wm: { getEnumerator: () => world.windows },
};
// Timer for BesidePages' page reads: its waits run a hundred times faster here.
const timers = { scale: 1 };
const ChromeUtils = { generateQI: () => function () { return this; }, importESModule: () => ({ setTimeout: (fn, ms) => setTimeout(fn, ms / timers.scale), clearTimeout }) };
const Ci = { nsIWebProgress: { NOTIFY_LOCATION: 0x80 }, nsIFocusManager: { FLAG_NOSCROLL: 2, FLAG_NOSWITCHFRAME: 4 } };
const { BesidePageChild, jsonBytes, fitText } = load('browser/BesidePageChild.sys.mjs', ['BesidePageChild', 'jsonBytes', 'fitText'],
  { setTimeout, clearTimeout, ContentDOMReference: { get: () => ({}) }, JSWindowActorChild: class {}, Services, ChromeUtils, Ci });
const { BesidePages, BesidePageParent, CONTROL_PAGE, jsonBytes: parentBytes, fitText: parentFit } = load('browser/BesidePages.sys.mjs',
  ['BesidePages', 'BesidePageParent', 'CONTROL_PAGE', 'jsonBytes', 'fitText'], { Services, ChromeUtils, Ci, JSWindowActorParent: class {} });
const { BesideControl, PipeWriter } = load('browser/BesideControl.sys.mjs', ['BesideControl', 'PipeWriter'], {
  Services, ChromeUtils, Ci: {}, Cc: {}, Cr: {}, Components: {}, setTimeout, clearTimeout, createDownloadsControl: () => ({ dispose() {} }), BesidePages,
  PrivateBrowsingUtils: { isWindowPrivate: win => win.private === true }, BrowserWindowTracker: {}, SitePermissions: {}, SessionStore: {} });

// ── A DOM fixture ─────────────────────────────────────────────────────────
// The selectors the page actor uses, and nothing else.
function matches(element, selector) {
  return selector.split(/,(?![^[]*\])/).some(part => compound(element, part.trim()));
}
function compound(element, selector) {
  let rest = selector;
  const tag = /^[a-z]+/.exec(rest)?.[0];
  if (tag) { if (element.localName !== tag) return false; rest = rest.slice(tag.length); }
  while (rest) {
    let match;
    if ((match = /^\[([a-z-]+)(?:="([^"]*)")?\]/.exec(rest))) {
      const value = element.getAttribute(match[1]);
      if (value === null || (match[2] !== undefined && value !== match[2])) return false;
    } else if ((match = /^:not\(([^)]*)\)/.exec(rest))) {
      if (compound(element, match[1])) return false;
    } else if ((match = /^:disabled/.exec(rest))) {
      if (!element.hasAttribute('disabled') || !['button', 'input', 'select', 'textarea', 'option'].includes(element.localName)) return false;
    } else throw new Error('selector not in the fixture: ' + selector);
    rest = rest.slice(match[0].length);
  }
  return true;
}
const mutationObservers = new Set();
class MutationObserver {
  targets = new Set();
  records = [];
  constructor(callback) { this.callback = callback; }
  observe(target, options) { assert.deepEqual(options, { childList: true }); this.targets.add(target); mutationObservers.add(this); }
  disconnect() { this.takeRecords(); this.targets.clear(); mutationObservers.delete(this); }
  takeRecords() { return this.records.splice(0); }
  static removed(target, node) {
    for (const observer of mutationObservers) {
      if (!observer.targets.has(target)) continue;
      observer.records.push({ target, removedNodes: [node] });
      if (observer.records.length === 1) queueMicrotask(() => {
        const records = observer.takeRecords();
        if (records.length) observer.callback(records);
      });
    }
  }
}
class Node {
  constructor(doc) { this.doc = doc; this.parentNode = null; }
  get ownerDocument() { return this.doc; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  getRootNode() { let node = this; while (node.parentNode) node = node.parentNode; return node; }
  get isConnected() {
    let node = this;
    while (node) { if (node === this.doc.root) return true; node = node.parentNode ?? node.host; }
    return false;
  }
  remove() {
    if (this.parentNode) {
      MutationObserver.removed(this.parentNode, this);
      this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
      this.parentNode = null;
    }
  }
}
class Text extends Node {
  constructor(doc, value) { super(doc); this.nodeType = 3; this.value = value; }
  get textContent() { return this.value; }
}
class Element extends Node {
  constructor(doc, localName, attributes = {}) {
    super(doc);
    this.nodeType = 1; this.localName = localName; this.attributes = new Map(Object.entries(attributes).map(([key, value]) => [key, String(value)]));
    this.childNodes = []; this.shadowRoot = null; this.assignedSlot = null; this.style = {}; this.rect = { width: 100, height: 20 };
    this.listeners = [];
    this.scrollTop = 0; this.scrollLeft = 0;
    this.scrollTopMin = 0; this.scrollTopMax = 0; this.scrollLeftMin = 0; this.scrollLeftMax = 0;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  matches(selector) { return matches(this, selector); }
  append(...nodes) { for (const node of nodes) { node.remove?.(); node.parentNode = this; this.childNodes.push(node); } return this; }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  getBoundingClientRect() { const { left = 0, top = 0, width, height } = this.rect; return { left, top, width, height, right: left + width, bottom: top + height }; }
  getBoxQuads({ box, relativeTo } = {}) {
    const r = this.getBoundingClientRect(), inset = box === 'content' ? this.inset || 0 : 0;
    return [relativeTo === this ? quad(inset, inset, r.width-inset*2, r.height-inset*2) : this.quad || quad(r.left + inset, r.top + inset, r.width - inset * 2, r.height - inset * 2)];
  }
  attachShadow({ mode }) {
    const shadow = { mode, childNodes: [], host: this, parentNode: null, getElementById: id => find(shadow, node => node.getAttribute?.('id') === id),
      append(...nodes) { for (const node of nodes) { node.parentNode = shadow; shadow.childNodes.push(node); } return shadow; } };
    if (mode === 'open') this.shadowRoot = shadow;
    return shadow;
  }
  assignedNodes() { return this.assigned || []; }
  get options() { return this.localName === 'select' ? all(this, node => node.localName === 'option') : undefined; }
  get disabled() { return this.hasAttribute('disabled'); }
  get labels() { return this.labelElements; }
  get type() { return this.getAttribute('type') || 'text'; }
  get multiple() { return this.hasAttribute('multiple'); }
  get isContentEditable() { return this.hasAttribute('contenteditable'); }
  get href() { return new URL(this.getAttribute('href'), this.doc.location.href).href; }
  // What a field holds: never to be read by a page read.
  get value() {
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent;
    this.doc.effects.push('value read: ' + this.localName); return this.held ?? (this.localName === 'select' ? this.options[0]?.value || '' : '');
  }
  set value(value) { this.held = value; }
  // Anything that would change the page or its focus.
  scrollIntoView() { this.doc.effects.push('scroll'); this.doc.hitElement = this; this.doc.scrollHook?.(this); }
  scrollTo(options) { scrollModel(this, options, false); }
  scrollBy(options) { scrollModel(this, options, true); }
  focus() { this.doc.effects.push('focus'); this.doc.activeElement = this; this.doc.focusHook?.(this); }
  click() { this.doc.effects.push('click'); }
  addEventListener(type, fn) { this.listeners.push({ type, fn }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter(item => item.type !== type || item.fn !== fn); }
  dispatchEvent(event) {
    // These Element dispatches run from the privileged actor, not a page
    // script. Firefox EventDispatcher::DispatchDOMEvent promotes the event
    // even though the content-window Event constructor starts untrusted.
    if (event instanceof ContentEvent) event.isTrusted = true;
    event.composedPath = () => [this];
    event.preventDefault = () => { if (event.cancelable !== false) event.defaultPrevented = true; };
    this.doc.effects.push('event ' + event.type);
    this.doc.eventHook?.(event, this);
    for (const item of [...this.listeners]) if (item.type === event.type) item.fn(event);
    return event.defaultPrevented !== true;
  }
  setUserInput(value) {
    this.doc.effects.push('input');
    if (this.value !== value && this.dispatchEvent({ type: 'beforeinput', isTrusted: true, cancelable: false })) {
      this.value = this.type === 'number' && !/^-?\d+(\.\d+)?$/.test(value) ? '' : value;
      this.dispatchEvent({ type: 'input', isTrusted: true });
    }
  }
}
const find = (node, test) => { for (const child of node.childNodes || []) { if (test(child)) return child; const inner = find(child, test); if (inner) return inner; } return null; };
const all = (node, test, out = []) => { for (const child of node.childNodes || []) { if (test(child)) out.push(child); all(child, test, out); } return out; };
const quad = (x, y, width, height) => ({ p1: { x, y }, p2: { x: x + width, y }, p3: { x: x + width, y: y + height }, p4: { x, y: y + height } });

let innerIds = 100, contextIds = 1;
// A document: html > body > children (built by build(doc)).
function makeDocument(url, build = () => [], { title = 'Fixture', principal = new URL(url).protocol.slice(0, -1), body = true } = {}) {
  const doc = { effects: [], title, principal, nodeType: 9, readyState: 'complete' };
  doc.location = { get href() { return url; }, set href(value) { url = value; doc.locationChanged?.(value); }, get protocol() { return new URL(doc.location.href).protocol; } };
  doc.nodePrincipal = { schemeIs: scheme => doc.principal === scheme };
  doc.root = new Element(doc, 'html');
  doc.body = body ? new Element(doc, 'body') : null;
  if (doc.body) doc.root.append(doc.body);
  doc.getElementById = id => find(doc.root, node => node.getAttribute?.('id') === id);
  doc.elementFromPoint = (x, y) => doc.obscured ? null : doc.hitTest ? doc.hitTest(x, y) : doc.hitElement;
  doc.getBoxQuads = () => [quad(0, 0, doc.viewport?.width ?? 1200, doc.viewport?.height ?? 800)];
  const el = (tag, attributes = {}, ...children) => {
    const node = new Element(doc, tag, attributes);
    for (const child of children) node.append(typeof child === 'string' ? new Text(doc, child) : child);
    return node;
  };
  if (doc.body) doc.body.append(...build(el, doc));
  return doc;
}
class ContentEvent {
  constructor(type, init) { this.type = type; this.isTrusted = false; this.bubbles = false; this.composed = false; Object.assign(this, init); }
}
class Win {
  constructor(doc) { this.doc = doc; this.listeners = []; this.innerWidth = 1200; this.innerHeight = 800; this.scrollX = 0; this.scrollY = 0; this.devicePixelRatio = 2; this.Event = ContentEvent; this.MutationObserver = MutationObserver; }
  scrollTo(options) { scrollModel(this, options, false); }
  scrollBy(options) { scrollModel(this, options, true); }
  synthesizeMouseEvent(type, x, y, data, options) {
    assert.deepEqual(options, { toWindow: true }); assert.deepEqual(data, { button: 0, clickCount: 1 });
    const node = this.doc.elementFromPoint(x, y);
    this.doc.effects.push('native ' + type); node?.dispatchEvent({ type, isTrusted: true });
    if (type === 'mouseup') node?.dispatchEvent({ type: 'click', isTrusted: true });
  }
  getComputedStyle(element) {
    return { display: element.style.display ?? 'block', visibility: element.style.visibility ?? 'visible', opacity: element.style.opacity ?? '1', objectFit: element.style.objectFit ?? 'fill' };
  }
  addEventListener(type, fn, options) { this.listeners.push({ type, fn, options }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter(item => item.type !== type || item.fn !== fn); }
  pagehide({ inFrameSwap = false, isTrusted = true } = {}) {
    for (const item of this.listeners.filter(entry => entry.type === 'pagehide')) item.fn({ type: 'pagehide', isTrusted, inFrameSwap, target: this.doc, persisted: true });
  }
}
// Layout/scroll double, independent of the requested result: clamp against
// per-axis ranges and optionally snap. Real Gecko rounding/zoom/events are
// exercised by the regular verifier, never claimed by this model.
function scrollModel(target, options, by) {
  assert.equal(options.behavior, 'instant');
  const viewport = target instanceof Win;
  for (const [option, field, min, max] of [['left', viewport ? 'scrollX' : 'scrollLeft', 'scrollLeftMin', 'scrollLeftMax'],
    ['top', viewport ? 'scrollY' : 'scrollTop', 'scrollTopMin', 'scrollTopMax']]) {
    if (options[option] === undefined) continue;
    let value = options[option] + (by ? target[field] : 0);
    value = Math.min(target[max] ?? 1000, Math.max(target[min] ?? 0, value));
    if (target.snap) value = Math.round(value / target.snap) * target.snap;
    target[field] = value;
  }
  target.doc.effects.push(viewport ? 'viewport-scroll' : 'element-scroll');
  target.doc.scrollEffectHook?.(target);
}
// A window global: its document, its own page actor (none for a document
// the actor does not match) answering one message at a time.
function makeGlobal(doc, { actor = true } = {}) {
  const win = new Win(doc);
  const child = actor ? Object.assign(new BesidePageChild(), { document: doc, contentWindow: win }) : null;
  let order = Promise.resolve();
  const parent = new BesidePageParent();
  const global = { innerWindowId: ++innerIds, doc, win, child, destroyed: false, hold: null, queries: [], messages: [],
    documentURI: { get spec() { return doc.location.href; } }, documentPrincipal: doc.nodePrincipal,
    getActor(name) {
      if (!child || name !== 'BesidePage' || global.destroyed) throw Object.assign(new Error('No actor'), { name: 'NotSupportedError' });
      return parent;
    } };
  Object.assign(parent, {
        sendQuery: (message, data) => {
          global.queries.push(message);
          const run = order.then(async () => {
            if (global.hold) await global.hold(message);
            if (global.destroyed) throw new Error('Actor destroyed before query was resolved');
            return structuredClone(await child.receiveMessage({ name: message, data: structuredClone(data) }));
          });
          order = run.catch(() => {});
          return run.then(value => { if (global.destroyed) throw new Error('Actor destroyed'); return value; });
        },
        sendAsyncMessage: (message, data) => {
          global.messages.push({ message, data: structuredClone(data) });
          order = order.then(() => { if (!global.destroyed) return child.receiveMessage({ name: message, data: structuredClone(data) }); }).catch(() => {});
        },
  });
  if (child) child.sendAsyncMessage = (message, data) => {
    const deliver = () => parent.receiveMessage({ name: message, data: structuredClone(data) });
    if (global.onWaitReply) global.onWaitReply(data, deliver);
    else setImmediate(deliver);
  };
  return global;
}
// Native progress is modelled separately from DOM events. These notifications
// carry the intermediate URI even if documentURI has already reached A again.
function makeContext(parent, global) {
  const context = { id: ++contextIds, parent, children: [] };
  const progress = {
    browsingContext: context, listeners: new Set(), QueryInterface() { return this; },
    addProgressListener(listener, mask) { assert.equal(mask, 0x80); this.listeners.add(listener); },
    removeProgressListener(listener) { this.listeners.delete(listener); },
    notify(url, source = this) {
      for (const listener of this.listeners) listener.onLocationChange(source, null, { spec: url });
      context.parent?.webProgress.notify(url, source);
    },
  };
  context.webProgress = progress;
  Object.defineProperty(context, 'currentWindowContext', { get: () => global ? { innerWindowId: global.innerWindowId, isInBFCache: false } : null });
  Object.defineProperty(context, 'currentWindowGlobal', {
    get: () => global,
    set(value) {
      global = value;
      if (!value) return;
      if (value.child) Object.assign(value.child, { docShell: progress, browsingContext: context });
      value.doc.locationChanged = url => progress.notify(url);
    },
  });
  context.currentWindowGlobal = global;
  return context;
}
// A frame: the iframe element in its parent's document holds the browsing
// context (its id); the parent's browsing context lists it as a child.
function frame(parentContext, iframe, doc, options) {
  const context = makeContext(parentContext, makeGlobal(doc, options));
  parentContext.children.push(context);
  iframe.browsingContext = { id: context.id };
  return context;
}

// ── Windows and tabs ──────────────────────────────────────────────────────
const world = { windows: [] };
function makeWindow() {
  const win = { closed: false, private: false, gBrowserInit: { delayedStartupFinished: true }, gBrowser: { tabs: [], selectedTab: null, tabGroups: [] } };
  world.windows.push(win);
  return win;
}
function addTab(win, doc, { lazy = false, select = false } = {}) {
  const context = makeContext(null, lazy ? null : makeGlobal(doc));
  const reads = [];
  const browser = { browsingContext: context, webProgress: { isLoadingDocument: false },
    get currentURI() { const spec = context.currentWindowGlobal?.doc.location.href ?? doc.location.href; return { spec, scheme: spec.split(':')[0] }; },
    get documentURI() { const spec = context.currentWindowGlobal?.documentURI.spec ?? 'about:blank'; return { spec }; } };
  // A lazy tab's browser: every property read is recorded (Firefox would
  // insert, and so load, the browser for most of them).
  const linked = lazy ? new Proxy(browser, { get(target, key) { reads.push(String(key)); return target[key]; } }) : browser;
  const tab = { linkedPanel: lazy ? '' : 'panel' + contextIds, linkedBrowser: linked, attributes: new Set(lazy ? ['pending'] : []), closing: false, isConnected: true,
    permanentKey: {}, pinned: false, hidden: false, label: doc.title, documentGlobal: win, reads,
    hasAttribute(name) { return this.attributes.has(name); }, getAttribute() { return null; } };
  win.gBrowser.tabs.push(tab);
  if (select || !win.gBrowser.selectedTab) win.gBrowser.selectedTab = tab;
  return { tab, browser, context, id: BesideControl.tabId(tab), get global() { return context.currentWindowGlobal; } };
}
// The tab shows another document: its old actor goes (pagehide first; into
// the back-forward cache when kept: the old global comes back by restore()).
function navigate(page, doc, { keep = false } = {}) {
  const old = page.context.currentWindowGlobal;
  old.win.pagehide();
  if (!keep) { old.child?.didDestroy(); old.destroyed = true; }
  page.context.children = [];
  page.context.currentWindowGlobal = makeGlobal(doc);
  return old;
}
function restore(page, global) { page.context.currentWindowGlobal.win.pagehide(); page.context.currentWindowGlobal = global; }

// The page every scenario reads: what is read, and every kind of what never is.
function richPage(url = 'https://site.test/page') {
  return makeDocument(url, (el, doc) => {
    const hidden = el('p', { hidden: '' }, 'HIDDEN_ATTR_MARKER');
    const none = el('p', {}, 'DISPLAY_NONE_MARKER'); none.style.display = 'none';
    const invisible = el('p', {}, 'VISIBILITY_MARKER'); invisible.style.visibility = 'hidden';
    const transparent = el('p', {}, 'OPACITY_MARKER'); transparent.style.opacity = '0';
    const label = el('label', {}, 'Your name');
    const name = el('input', { id: 'name', type: 'text' }); name.held = 'TYPED_VALUE_MARKER'; name.labelElements = [label];
    const password = el('input', { type: 'password', 'aria-label': 'Password' }); password.held = 'PASSWORD_VALUE_MARKER';
    const area = el('textarea', { 'aria-label': 'Notes' }, 'TEXTAREA_MARKER');
    const choice = el('select', { 'aria-label': 'Choice' }, el('option', { value: 'a' }, 'Alpha'), el('option', { value: 'b', disabled: '' }, 'Beta'));
    const host = el('div', { id: 'host' });
    host.attachShadow({ mode: 'open' }).append(el('p', {}, 'SHADOW_VISIBLE_MARKER'), el('button', {}, 'Shadow button'));
    const closed = el('div');
    closed.attachShadow({ mode: 'closed' }).append(el('p', {}, 'CLOSED_SHADOW_MARKER'));
    const frameElement = el('iframe', { id: 'frame' }); frameElement.rect = { width: 400, height: 200 };
    const hiddenFrame = el('iframe', { id: 'hidden-frame' }); hiddenFrame.style.display = 'none';
    const blankFrame = el('iframe', { id: 'blank-frame' });
    return [el('h1', {}, 'Rich fixture'), el('p', {}, 'VISIBLE_MARKER  with   spaces'), hidden, none, invisible, transparent,
      el('p', { 'aria-hidden': 'true' }, 'ARIA_HIDDEN_MARKER'), el('div', { inert: '' }, el('button', {}, 'INERT_BUTTON_MARKER')),
      el('script', {}, 'SCRIPT_MARKER'), el('style', {}, 'STYLE_MARKER'), el('div', { contenteditable: '' }, 'EDITABLE_MARKER'),
      label, name, password, area, choice, el('input', { type: 'file', 'aria-label': 'Upload' }), el('input', { type: 'hidden', 'aria-label': 'Token' }),
      el('button', { disabled: '' }, 'Disabled button'), el('a', { href: '/next' }, 'Next page'), el('button', { id: 'apply' }, 'Apply'),
      host, closed, frameElement, hiddenFrame, blankFrame];
  });
}
const NEVER = ['HIDDEN_ATTR_MARKER', 'DISPLAY_NONE_MARKER', 'VISIBILITY_MARKER', 'OPACITY_MARKER', 'ARIA_HIDDEN_MARKER', 'INERT_BUTTON_MARKER', 'SCRIPT_MARKER', 'STYLE_MARKER',
  'EDITABLE_MARKER', 'TYPED_VALUE_MARKER', 'PASSWORD_VALUE_MARKER', 'TEXTAREA_MARKER', 'CLOSED_SHADOW_MARKER', 'HIDDEN_FRAME_MARKER', 'FRAME_TYPED_MARKER'];
// The rich page in a tab, with its frames: a visible frame of another origin
// with a nested one, a hidden frame and an about:blank frame (no actor).
function richTab(win, url) {
  const page = addTab(win, richPage(url));
  const doc = page.global.doc;
  const inner = makeDocument('https://inner.test/nested', el => [el('p', {}, 'NESTED_MARKER')], { title: 'Nested' });
  const frameDoc = makeDocument('https://frames.test/frame', el => {
    const nested = el('iframe', { id: 'nested' }); nested.rect = { width: 200, height: 100 };
    const field = el('input', { 'aria-label': 'Frame field' }); field.held = 'FRAME_TYPED_MARKER';
    return [el('p', {}, 'FRAME_MARKER'), field, el('button', {}, 'Frame button'), nested];
  }, { title: 'Frame' });
  const frameContext = frame(page.context, doc.getElementById('frame'), frameDoc);
  const nestedContext = frame(frameContext, frameDoc.getElementById('nested'), inner);
  frame(page.context, doc.getElementById('hidden-frame'), makeDocument('https://site.test/hidden', el => [el('p', {}, 'HIDDEN_FRAME_MARKER')]));
  frame(page.context, doc.getElementById('blank-frame'), makeDocument('about:blank', () => []), { actor: false });
  return { ...page, frameContext, nestedContext };
}

// ── The service side, connected to the parent like Beside.readCommands ────
async function system(t) {
  world.windows = [];
  for (const id of BesidePages.controlSnapshots.keys()) BesidePages.dropControlSnapshot(id);
  BesidePages.controlQueues.clear(); BesidePages.tasks.clear();
  const input = new PassThrough();
  const writer = new PipeWriter(data => { input.write(new TextDecoder().decode(data)); return Promise.resolve({ bytesWritten: data.byteLength }); });
  BesideControl.connect(writer);
  const bridge = new BrowserBridge(input, message => {
    const request = JSON.parse(JSON.stringify(message));
    setImmediate(() => BesideControl.respond(request));
  });
  const directory = controlDir();
  const broker = await startControlBroker({ directory, profile: { id: 'c4'.repeat(16), idSource: 'profile' }, browser: browserControl(bridge, () => true) });
  t.after(async () => { await broker.close(); bridge.close(); BesideControl.disconnect(writer); timers.scale = 1; });
  return { directory, bridge, broker };
}
function cli(args, { directory }) {
  return new Promise(resolve => {
    execFile(process.execPath, [`--import=${pathToFileURL(join(root, 'tests/launch-boundary.mjs')).href}`, join(root, 'cli/beside.mjs'), ...args],
      { env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', BESIDE_CONTROL_DIR: directory }, encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, json: (() => { try { return JSON.parse(stdout); } catch { return null; } })() }));
  });
}
// One page command through the CLI; its stdout checked against the published contract.
async function page(directory, name, tab, ...extra) {
  const result = await cli(['page', name, tab, '--json', ...extra], { directory });
  assert.equal(validate(cliOutput('page.' + name).stdout, result.json), null, result.stdout.slice(0, 300));
  return result;
}
const ref = (pageTab, snapshot, element) => BesideControl.pageRef({ tab: pageTab.id, snapshot, ref: element });

const actionParams = (tab, shot, name, extra = {}) => ({ tab: tab.id, snapshot: shot.snapshot, ref: shot.elements.find(item => item.name === name).ref, ...extra });

async function waitForModel(check) {
  const end = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < end, 'synthetic wait did not reach the expected state');
    await pause(5);
  }
}
const waitRef = (client, tab, shot, name, state, extra = {}) => client.request('page.wait',
  { params: actionParams(tab, shot, name, { state, ...extra }) });

test('page wait CLI validates explicit modes and observes ready without loading or changing the chosen tab', async t => {
  const { directory } = await system(t), win = makeWindow();
  const selected = addTab(win, makeDocument('https://selected.test/')), tab = richTab(win);
  const lazy = addTab(win, makeDocument('https://lazy.test/'), { lazy: true });
  const [client] = await clients(t, directory);
  const ready = await page(directory, 'wait', tab.id, '--ready', 'interactive', '--timeout', '2s');
  assert.equal(ready.code, 0);
  assert.equal(ready.json.result.state, 'complete');
  assert.equal(ready.json.result.document, 'd' + tab.global.innerWindowId);
  assert.equal(win.gBrowser.selectedTab, selected.tab);
  assert.deepEqual(tab.global.doc.effects, []);
  assert.equal(tab.context.webProgress.listeners.size, 0);
  assert.equal(tab.global.win.listeners.length, 0);
  assert.deepEqual(tab.global.queries, []);
  const help = await cli(['help', 'page', 'wait'], { directory });
  assert.match(help.stdout, /마지막 client.*서버 대기.*8개/);
  tab.global.doc.readyState = 'loading';
  const timeout = await page(directory, 'wait', tab.id, '--ready', 'complete', '--timeout', '100ms');
  assert.equal(timeout.code, 124); assert.equal(timeout.json.error.details.reason, 'condition_unconfirmed');
  assert.match(timeout.json.error.message, /현재 문서 상태/);
  tab.global.doc.readyState = 'complete';
  for (const options of [[], ['--state', 'hidden'], ['--ready', 'complete', '--state', 'enabled'],
    ['--timeout', '15001ms', '--ready', 'complete'], ['--ready', 'loading']]) {
    const result = await page(directory, 'wait', tab.id, ...options);
    assert.equal(result.code, 2);
    assert.equal(result.json.error.code, 'usage_error');
  }
  await assert.rejects(client.request('page.wait', { params: { tab: tab.id, ready: 'complete', timeout: 0 } }), { code: 'invalid_params' });
  const unloaded = await page(directory, 'wait', lazy.id, '--ready', 'complete');
  assert.equal(unloaded.json.error.details.reason, 'not_loaded');
  assert.deepEqual(lazy.tab.reads, []);
});

test('page wait reads live condition transitions on the same reusable ref and respects frame and shadow boundaries', async t => {
  const { directory } = await system(t), win = makeWindow(), selected = addTab(win, makeDocument('https://selected.test/'));
  win.private = true;
  const tab = richTab(win), [client, second] = await clients(t, directory);
  const doc = tab.global.doc, child = tab.global.child;
  child.read(true);
  const ai = [...child.refs];
  const shot = (await client.request('page.snapshot', { params: { tab: tab.id } })).result;
  const button = doc.getElementById('apply');
  const hidden = waitRef(client, tab, shot, 'Apply', 'hidden');
  const disabled = waitRef(second, tab, shot, 'Apply', 'disabled');
  await waitForModel(() => child.controlWaits.size === 2);
  button.style.visibility = 'hidden';
  button.attributes.set('disabled', '');
  assert.equal((await hidden).result.state, 'hidden');
  assert.equal((await disabled).result.state, 'disabled');
  button.style.visibility = 'visible';
  button.attributes.delete('disabled');
  assert.equal((await waitRef(client, tab, shot, 'Apply', 'enabled')).result.state, 'enabled');
  assert.equal((await waitRef(client, tab, shot, 'Shadow button', 'visible')).result.document, shot.document);
  assert.equal((await waitRef(client, tab, shot, 'Frame button', 'visible')).result.document, 'd' + tab.frameContext.currentWindowGlobal.innerWindowId);
  doc.getElementById('frame').style.display = 'none';
  assert.equal((await waitRef(client, tab, shot, 'Frame button', 'hidden')).result.state, 'hidden');
  await waitForModel(() => !BesidePages.controlWaits.size && !child.controlWaits.size && !mutationObservers.size);
  assert.deepEqual([...child.refs], ai);
  assert.equal(win.gBrowser.selectedTab, selected.tab);
  assert.deepEqual(doc.effects, []);
  assert.deepEqual(tab.frameContext.currentWindowGlobal.doc.effects, []);
});

test('page wait ends the original document, node and frame lifetime even when the URL or exact node returns', async t => {
  const { directory } = await system(t), win = makeWindow(), tab = richTab(win), [client] = await clients(t, directory);
  const shot = () => client.request('page.snapshot', { params: { tab: tab.id } }).then(answer => answer.result);
  let snap = await shot();
  const doc = tab.global.doc, button = doc.getElementById('apply');
  let pending = waitRef(client, tab, snap, 'Apply', 'hidden');
  let rejected = assert.rejects(pending, { code: 'stale_reference', details: { reason: 'element_gone' } });
  await waitForModel(() => tab.global.child.controlWaits.size === 1);
  button.remove();
  doc.body.append(button);
  button.style.display = 'none';
  await rejected;
  button.style.display = 'block';
  snap = await shot();
  pending = waitRef(client, tab, snap, 'Frame button', 'hidden');
  rejected = assert.rejects(pending, { code: 'stale_reference', details: { reason: 'frame_changed' } });
  await waitForModel(() => tab.frameContext.currentWindowGlobal.child.controlWaits.size === 1);
  doc.getElementById('frame').remove();
  tab.frameContext.parent = null;
  tab.context.children = tab.context.children.filter(item => item !== tab.frameContext);
  await rejected;
  for (const change of [() => { const old = doc.location.href; doc.location.href += '#away'; doc.location.href = old; },
    () => { const old = navigate(tab, richPage(doc.location.href), { keep: true }); restore(tab, old); }]) {
    doc.readyState = 'interactive';
    pending = client.request('page.wait', { params: { tab: tab.id, ready: 'complete' } });
    rejected = assert.rejects(pending, { code: 'stale_reference', details: { reason: 'document_changed' } });
    await waitForModel(() => tab.global.child.controlWaits.size === 1);
    change();
    doc.readyState = 'complete';
    await rejected;
  }
  assert.equal(BesidePages.controlWaits.size, 0);
  assert.equal(mutationObservers.size, 0);
});

test('page wait keeps a moved tab with its original document and refuses a navigated frame or adopted node', async t => {
  const { directory } = await system(t), first = makeWindow(), second = makeWindow();
  const tab = richTab(first), other = richTab(second), [client] = await clients(t, directory);
  const shot = (await client.request('page.snapshot', { params: { tab: tab.id } })).result;
  const button = tab.global.doc.getElementById('apply');
  const stays = waitRef(client, tab, shot, 'Apply', 'hidden');
  await waitForModel(() => tab.global.child.controlWaits.size === 1);
  tab.global.win.pagehide({ inFrameSwap: true });
  first.gBrowser.tabs = first.gBrowser.tabs.filter(item => item !== tab.tab);
  second.gBrowser.tabs.push(tab.tab);
  button.style.display = 'none';
  assert.equal((await stays).result.document, shot.document);
  assert.equal(second.gBrowser.selectedTab, other.tab);
  const frame = tab.frameContext.currentWindowGlobal;
  const navigated = assert.rejects(waitRef(client, tab, shot, 'Frame button', 'hidden'),
    { code: 'stale_reference', details: { reason: 'frame_changed' } });
  await waitForModel(() => frame.child.controlWaits.size === 1);
  frame.win.pagehide();
  tab.frameContext.currentWindowGlobal = makeGlobal(makeDocument(frame.doc.location.href));
  await navigated;
  const adopted = assert.rejects(waitRef(client, tab, shot, 'Apply', 'disabled'),
    { code: 'stale_reference', details: { reason: 'element_gone' } });
  await waitForModel(() => tab.global.child.controlWaits.size === 1);
  button.doc = other.global.doc;
  other.global.doc.body.append(button);
  button.attributes.set('disabled', '');
  await adopted;
  tab.global.doc.readyState = 'loading';
  const closed = assert.rejects(client.request('page.wait', { params: { tab: tab.id, ready: 'complete' } }),
    { code: 'stale_reference', details: { reason: 'tab_closed' } });
  await waitForModel(() => tab.global.child.controlWaits.size === 1);
  tab.tab.closing = true;
  await closed;
  assert.equal(BesidePages.controlWaits.size, 0);
  assert.equal(mutationObservers.size, 0);
});

test('page wait bounds stalled actor replies and cleans up timeout, cancellation, disconnect and app stop', async t => {
  const { directory, bridge, broker } = await system(t), tab = richTab(makeWindow());
  const [client, peer] = await clients(t, directory), child = tab.global.child;
  const params = { tab: tab.id, ready: 'complete' };
  const held = [];
  tab.global.onWaitReply = (_data, deliver) => held.push(deliver);
  const short = client.request('page.wait', { params: { ...params, timeout: 200 }, requestId: 'wait-again' });
  const expires = assert.rejects(short, { code: 'wait_timeout' });
  await waitForModel(() => child.controlWaits.size === 1);
  assert.equal((await peer.request('app.status')).result.instance.state, 'ready');
  await expires;
  await waitForModel(() => !child.controlWaits.size && !bridge.pending.size);
  assert.equal(held.length, 1);
  held.splice(0).forEach(deliver => deliver());
  delete tab.global.onWaitReply;
  assert.equal((await client.request('page.wait', { params, requestId: 'wait-again' })).result.state, 'complete');
  tab.global.doc.readyState = 'loading';
  const controller = new AbortController();
  const cancel = assert.rejects(client.request('page.wait', { params }, { signal: controller.signal }), { code: 'cancelled' });
  await waitForModel(() => child.controlWaits.size === 1);
  controller.abort();
  await cancel;
  await waitForModel(() => !child.controlWaits.size && !bridge.pending.size);
  const disconnected = assert.rejects(peer.request('page.wait', { params }), { code: 'control_unavailable' });
  await waitForModel(() => child.controlWaits.size === 1);
  peer.close();
  await disconnected;
  await waitForModel(() => !child.controlWaits.size && !bridge.pending.size);
  const stopped = assert.rejects(client.request('page.wait', { params }), { code: 'app_stopping' });
  await waitForModel(() => child.controlWaits.size === 1);
  broker.stop();
  await stopped;
  await waitForModel(() => !child.controlWaits.size && !bridge.pending.size);
  assert.equal(BesidePages.controlWaits.size, 0);
  assert.equal(tab.context.webProgress.listeners.size, 0);
  assert.equal(tab.global.win.listeners.length, 0);
});

test('a joined page wait survives one cancellation and the same ID reads again after it settles', async t => {
  const { directory } = await system(t), tab = richTab(makeWindow());
  const [one, two] = await clients(t, directory), child = tab.global.child;
  tab.global.doc.readyState = 'loading';
  const request = { requestId: 'observe-once', params: { tab: tab.id, ready: 'complete' } };
  const controller = new AbortController();
  const leave = assert.rejects(one.request('page.wait', request, { signal: controller.signal }), { code: 'cancelled' });
  await waitForModel(() => child.controlWaits.size === 1);
  const other = two.request('page.wait', request);
  // A later request from this socket is handled after it joined the wait.
  await two.request('app.status');
  controller.abort();
  await leave;
  assert.equal(child.controlWaits.size, 1);
  assert.equal(BesidePages.controlWaits.size, 1);
  tab.global.doc.readyState = 'complete';
  assert.equal((await other).result.state, 'complete');
  tab.global.doc.readyState = 'loading';
  const fresh = assert.rejects(two.request('page.wait', { ...request, params: { ...request.params, timeout: 200 } }), { code: 'wait_timeout' });
  await fresh;
  await waitForModel(() => !child.controlWaits.size && !BesidePages.controlWaits.size);
});

test('a slow frame embedding reply cannot combine an old leaf visibility sample with a later match', async t => {
  const { directory } = await system(t), tab = richTab(makeWindow()), [client] = await clients(t, directory);
  const shot = (await client.request('page.snapshot', { params: { tab: tab.id } })).result;
  let release;
  const leaf = tab.frameContext.currentWindowGlobal;
  tab.global.onWaitReply = (data, deliver) => {
    if (data.round === 1) release = deliver;
    else setImmediate(deliver);
  };
  let leafObserved;
  leaf.onWaitReply = (data, deliver) => {
    if (data.round === 1) leafObserved = data.state;
    setImmediate(deliver);
  };
  const pending = assert.rejects(waitRef(client, tab, shot, 'Frame button', 'visible', { timeout: 700 }), { code: 'wait_timeout' });
  await waitForModel(() => release && leafObserved);
  assert.equal(leafObserved, 'visible');
  find(leaf.doc.root, node => node.localName === 'button').style.display = 'none';
  await pause(280);
  release();
  await pending;
  await waitForModel(() => !mutationObservers.size && !BesidePages.controlWaits.size);
});

test('a single page wait actor may answer after 300ms without combining different process samples', async t => {
  const { directory } = await system(t), tab = richTab(makeWindow()), [client] = await clients(t, directory);
  tab.global.onWaitReply = (_data, deliver) => setTimeout(deliver, 300);
  const result = await client.request('page.wait', { params: { tab: tab.id, ready: 'complete', timeout: 1200 } });
  assert.equal(result.result.state, 'complete');
  assert.ok(result.result.elapsedMs >= 280);
  assert.equal(BesidePages.controlWaits.size, 0);
});

test('page wait reserves at most eight actual bridge slots across cancellation and adapter instances; tabs and AI reads still work', async t => {
  const input = new PassThrough(), sent = [];
  const answer = (request, value) => input.write(JSON.stringify({ type: 'browser-result', id: request.id, ok: true, value }) + '\n');
  const bridge = new BrowserBridge(input, request => {
    sent.push(request);
    if (request.op.startsWith('control-page-wait')) return;
    queueMicrotask(() => answer(request, request.op === 'control-tabs' ? { tabs: [], total: 0, truncated: false }
      : request.op === 'read_task_tab' ? { text: 'SYNTHETIC_AI_READ', title: 'Synthetic' } : 'synthetic-scope'));
  });
  t.after(() => { bridge.close(); input.destroy(); });
  const controls = [browserControl(bridge, () => true), browserControl(bridge, () => true)];
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const params = { tab: 't' + 'a'.repeat(16), ready: 'complete' };
  const wait = (signal = new AbortController().signal, duration = 1500) => {
    const started = Date.now();
    return controls[sent.length % 2].waitPage(params, { signal, started, deadline: started + duration });
  };
  const waiting = controllers.map(controller => wait(controller.signal).catch(error => error.code));
  assert.equal(bridge.pending.size, 8);
  await assert.rejects(wait(), { code: 'busy' });
  assert.equal((await controls[0].tabs({})).total, 0);
  const turn = browserTurn(bridge); await turn.begin('synthetic-window');
  const read = await turn.tools.find(tool => tool.name === 'read_task_tab').execute('synthetic', { tab: 'synthetic-task-tab' });
  assert.match(read.content[0].text, /SYNTHETIC_AI_READ/); turn.end(); await turn.dispose();
  await pause(0); assert.equal(bridge.pending.size, 8);
  controllers.forEach(controller => controller.abort());
  assert.deepEqual(await Promise.all(waiting), Array(8).fill('cancelled'));
  for (let index = 0; index < 20; index++) { await assert.rejects(wait(), { code: 'busy' }); assert.equal(bridge.pending.size, 8); }
  const requests = sent.filter(request => request.op === 'control-page-wait');
  assert.equal(requests.length, 8);
  for (const request of requests) answer(request, { error: 'cancelled' });
  await pause(0); assert.equal(bridge.pending.size, 0);
  const afterReply = wait(undefined, 40).catch(error => error.code);
  assert.equal(bridge.pending.size, 1);
  assert.equal(await afterReply, 'browser_unavailable');
  assert.equal(bridge.pending.size, 0);
  const afterTimeout = Array.from({ length: 8 }, () => wait().catch(error => error.code));
  assert.equal(bridge.pending.size, 8); bridge.close();
  assert.deepEqual(await Promise.all(afterTimeout), Array(8).fill('browser_unavailable'));
  assert.equal(bridge.pending.size, 0);
  await assert.rejects(wait(), { code: 'browser_unavailable' }); // no stale busy reservation after close
});

function scrollTab(win = makeWindow()) {
  return addTab(win, makeDocument('https://scroll.test/', (el, doc) => {
    const box = el('div', { id: 'box', 'aria-label': 'Scroll box' }, el('input', { type: 'password' }), el('textarea', {}, 'CONTAINER_FIELD_SECRET'));
    box.scrollTopMax = 400; box.scrollLeftMin = -200;
    const host = el('div', { id: 'shadow' });
    const inner = el('section', { 'aria-label': 'Shadow scroll' }); inner.scrollTopMax = 300;
    host.attachShadow({ mode: 'open' }).append(inner);
    const duplicate = el('button', { 'aria-label': 'Scrollable control' }); duplicate.scrollTopMax = 200;
    const hidden = el('div', { hidden: '', 'aria-label': 'HIDDEN_SCROLL' }); hidden.scrollTopMax = 500;
    const closed = el('div'); const secret = el('div', { 'aria-label': 'CLOSED_SCROLL' }); secret.scrollTopMax = 100;
    closed.attachShadow({ mode: 'closed' }).append(secret);
    return [box, host, duplicate, hidden, closed, el('button', { 'aria-label': 'Plain button' })];
  }));
}
test('scroll snapshot discovers bounded containers without values, duplicate nodes or AI ref changes', async t => {
  const { directory } = await system(t), tab = scrollTab(), actor = tab.global.child;
  const [client] = await clients(t, directory), doc = tab.global.doc;
  const hiddenOverflow = new Element(doc, 'div', { 'aria-label': 'Programmatic hidden' });
  hiddenOverflow.style.overflow = 'hidden'; hiddenOverflow.scrollTopMax = 200;
  const clip = new Element(doc, 'div', { role: 'button', 'aria-label': 'Clip control' }); clip.style.overflow = 'clip';
  doc.body.append(hiddenOverflow, clip);
  const ai = actor.read(true), prior = [...actor.refs];
  const shot = (await page(directory, 'snapshot', tab.id)).json.result;
  assert.deepEqual(shot.elements.filter(e => e.scrollable).map(e => e.name), ['Scroll box', 'Shadow scroll', 'Scrollable control', 'Programmatic hidden']);
  assert.equal(shot.elements.filter(e => e.name === 'Scrollable control').length, 1);
  assert.ok(!JSON.stringify(shot).match(/CONTAINER_FIELD_SECRET|HIDDEN_SCROLL|CLOSED_SCROLL/));
  assert.deepEqual(tab.global.doc.effects, []); assert.deepEqual([...actor.refs], prior);
  assert.ok(!ai.elements.some(e => e.name === 'Scroll box'));
  for (const item of shot.elements) assert.equal((await ref(tab, shot.snapshot, item.ref)).ok, true);
  const out = await client.request('page.scroll', { params: actionParams(tab, shot, 'Programmatic hidden', { y: 71 }) });
  assert.equal(out.result.after.y, 71); assert.equal(hiddenOverflow.scrollTop, 71);
  await assert.rejects(client.request('page.scroll', { params: actionParams(tab, shot, 'Clip control', { y: 71 }) }), e => e.details.reason === 'not_scrollable');
  assert.equal(clip.scrollTop, 0); assert.equal(doc.effects.length, 1);
});
test('scroll snapshot range-zero traversal has linear style work and retains fresh execution guards', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const tab = addTab(makeWindow(), makeDocument('https://scroll-cost.test/', el => {
    return Array.from({ length: 576 }, () => {
      const first = el('div'); let node = first;
      for (let depth = 1; depth < 25; depth++) { const child = el('div'); node.append(child); node = child; }
      return first;
    });
  }));
  const win = tab.global.win, computed = win.getComputedStyle; let reads = 0;
  win.getComputedStyle = function(node) { reads++; return computed.call(this, node); };
  const shot = (await page(directory, 'snapshot', tab.id)).json.result;
  assert.equal(shot.elements.length, 0); assert.deepEqual(tab.global.doc.effects, []);
  assert.ok(reads <= 14402 * 2, `style reads ${reads} for 14400 range-zero divs`);
  t.diagnostic(`14400 range-zero divs: ${reads} computed-style reads (source DOM double)`);
  for (const mode of ['range', 'hidden', 'inert', 'aria-hidden', 'opacity', 'readonly', 'disabled']) {
    const target = scrollTab(), fresh = (await page(directory, 'snapshot', target.id)).json.result;
    const box = target.global.doc.getElementById('box');
    if (mode === 'range') { box.scrollTopMax = 0; box.scrollLeftMin = 0; }
    else if (mode === 'opacity') box.style.opacity = '0';
    else box.attributes.set(mode === 'disabled' ? 'aria-disabled' : mode, mode === 'aria-hidden' || mode === 'disabled' ? 'true' : '');
    await assert.rejects(client.request('page.scroll', { params: actionParams(target, fresh, 'Scroll box', { y: 71 }) }),
      e => ['hidden', 'not_scrollable'].includes(e.details.reason), mode);
    assert.deepEqual(target.global.doc.effects, [], mode);
  }
});
test('scroll real broker and CLI target only viewport/ref with fractional RTL, clamp, snap and no-op observations', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const win = makeWindow(), selected = addTab(win, makeDocument('https://selected.test/')), tab = scrollTab(win);
  const result = await page(directory, 'scroll', tab.id, '--x=15.25', '--y=20.5');
  assert.equal(result.code, 0, result.stdout); assert.deepEqual(result.json.result.after, { x: 15.25, y: 20.5 });
  const absolute = await client.request('page.scroll', { params: { tab: tab.id, mode: 'to', y: 8000 } });
  assert.deepEqual(absolute.result.before, { x: 15.25, y: 20.5 }); assert.deepEqual(absolute.result.after, { x: 15.25, y: 1000 });
  const same = await client.request('page.scroll', { params: { tab: tab.id, y: 1 } }); assert.equal(same.result.changed, false);
  const shot = (await page(directory, 'snapshot', tab.id)).json.result;
  const box = tab.global.doc.getElementById('box'), target = actionParams(tab, shot, 'Scroll box', { x: -30.5, y: 700 });
  const element = await client.request('page.scroll', { params: target });
  assert.deepEqual(element.result.after, { x: -30.5, y: 400 }); assert.equal(element.result.target, 'element');
  assert.deepEqual({ x: tab.global.win.scrollX, y: tab.global.win.scrollY }, same.result.after);
  box.snap = 100;
  const snap = await client.request('page.scroll', { params: { ...target, mode: 'to', y: 170 } });
  assert.equal(snap.result.after.y, 200); assert.notEqual(snap.result.after.y, 170);
  const shadow = await client.request('page.scroll', { params: actionParams(tab, shot, 'Shadow scroll', { y: 29.75 }) });
  assert.equal(shadow.result.after.y, 29.75);
  assert.equal(win.gBrowser.selectedTab, selected.tab); assert.deepEqual(selected.global.doc.effects, []);
  assert.ok(tab.global.doc.effects.every(e => ['viewport-scroll', 'element-scroll'].includes(e)));
  assert.equal((await ref(tab, shot.snapshot, target.ref)).ok, true);
  const human = await cli(['page', 'scroll', tab.id, '--mode=to', '--x=37.599998474121094', '--y=311.20001220703125'], { directory });
  assert.equal(human.code, 0); assert.match(human.stdout, /→ \(37\.6, 311\.2\) CSS px/);
  const precise = await page(directory, 'scroll', tab.id, '--y=0');
  assert.deepEqual(precise.json.result.after, { x: 37.599998474121094, y: 311.20001220703125 });
  const noOp = await cli(['page', 'scroll', tab.id, '--y=0'], { directory });
  assert.match(noOp.stdout, /움직임 없음/); assert.doesNotMatch(noOp.stdout, /clamp|snap|경계/);
});
test('scroll explicit document routes through visible nested embeddings and rejects hidden/nonweb/foreign documents without loading', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const tab = richTab(makeWindow(true)), other = scrollTab(makeWindow());
  const shot = (await page(directory, 'snapshot', tab.id)).json.result;
  for (const document of [shot.document, ...shot.frames.map(f => f.document)]) {
    const out = await client.request('page.scroll', { params: { tab: tab.id, document, y: 125.5 } });
    assert.equal(out.result.document, document); assert.equal(out.result.after.y, 125.5);
  }
  const contexts = tab.context.children;
  for (const [document, reason] of [['d' + contexts[1].currentWindowGlobal.innerWindowId, 'frame_changed'],
    ['d' + contexts[2].currentWindowGlobal.innerWindowId, 'page_kind'], ['d' + other.global.innerWindowId, 'document_unknown']]) {
    await assert.rejects(client.request('page.scroll', { params: { tab: tab.id, document, y: 5 } }), e => e.details.reason === reason);
  }
  assert.deepEqual(other.global.doc.effects, []);
  const lazy = addTab(makeWindow(), makeDocument('https://lazy.test/'), { lazy: true });
  await assert.rejects(client.request('page.scroll', { params: { tab: lazy.id, y: 0 } }), e => e.details.reason === 'not_loaded');
  assert.deepEqual(lazy.tab.reads, []);
});
test('scroll validates finite bounded axes and exclusive explicit targets before any browser effect', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory), tab = scrollTab();
  const shot = (await page(directory, 'snapshot', tab.id)).json.result, params = actionParams(tab, shot, 'Scroll box');
  for (const invalid of [{ tab: tab.id }, { ...params, y: 2, document: shot.document }, { tab: tab.id, ref: params.ref, y: 2 },
    { tab: tab.id, snapshot: params.snapshot, y: 2 }, { tab: tab.id, y: 10000000.1 }, { tab: tab.id, x: -10000001 }, { tab: tab.id, y: '2' }, { tab: tab.id, y: 0, mode: 'smooth' }]) {
    await assert.rejects(client.request('page.scroll', { params: invalid }), { code: 'invalid_params' });
  }
  for (const n of [NaN, Infinity, -Infinity, 10000000.1]) assert.ok(validate(command('page.scroll').params, { tab: tab.id, y: n }));
  for (const argv of [[], ['--y', '-5'], ['--y=NaN'], ['--x=0x10'], ['--y=5px'], ['--y=1e2'], ['--y=10000000.5'], ['--y='], ['--y=1', '--ref', params.ref]]) {
    const out = await page(directory, 'scroll', tab.id, ...argv); assert.equal(out.code, 2, out.stdout);
  }
  assert.deepEqual(tab.global.doc.effects, []);
  const zero = await page(directory, 'scroll', tab.id, '--y=-0.5'); assert.equal(zero.code, 0, zero.stdout);
});
test('scroll refuses stale refs and non-scrollable nodes without choosing an ancestor or consuming AI refs', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory), tab = scrollTab(), other = scrollTab();
  const shot = (await page(directory, 'snapshot', tab.id)).json.result, params = actionParams(tab, shot, 'Scroll box', { y: 10 });
  const ai = tab.global.child.read(true), prior = [...tab.global.child.refs];
  await assert.rejects(client.request('page.scroll', { params: { ...params, tab: other.id } }), e => e.details.reason === 'snapshot_unknown');
  await assert.rejects(client.request('page.scroll', { params: actionParams(tab, shot, 'Plain button', { y: 2 }) }), e => e.details.reason === 'not_scrollable');
  await assert.rejects(client.request('page.scroll', { params: { ...params, ref: ai.elements[0].ref } }), { code: 'invalid_params' });
  const node = tab.global.doc.getElementById('box'); node.remove();
  await assert.rejects(client.request('page.scroll', { params }), e => e.details.reason === 'element_gone');
  const closedHost = new Element(tab.global.doc, 'div'); tab.global.doc.body.append(closedHost);
  closedHost.attachShadow({mode:'closed'}).append(node);
  await assert.rejects(client.request('page.scroll', { params }), e => e.details.reason === 'closed_shadow');
  assert.deepEqual(tab.global.doc.effects, []); assert.deepEqual([...tab.global.child.refs], prior);
  const fresh = (await page(directory, 'snapshot', tab.id)).json.result;
  const url = tab.global.doc.location.href; tab.global.doc.location.href = url + '#B'; tab.global.doc.location.href = url;
  await assert.rejects(client.request('page.scroll', { params: actionParams(tab, fresh, 'Shadow scroll', { y: 5 }) }), e => e.details.reason === 'document_changed');
});
test('scroll checks prepared node/URL/frame identity before effect and reports uncertain post-scroll navigation', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const mode of ['replace', 'url', 'frame', 'after']) {
    const tab = scrollTab(), shot = (await page(directory, 'snapshot', tab.id)).json.result, old = tab.global;
    if (mode === 'after') old.doc.scrollEffectHook = () => navigate(tab, makeDocument('https://replacement.test/'));
    else old.hold = message => {
      if (message !== 'Beside:ControlScrollCommit') return;
      old.hold = null;
      if (mode === 'replace') old.doc.getElementById('box').remove();
      if (mode === 'url') { const url = old.doc.location.href; old.doc.location.href = url + '#B'; old.doc.location.href = url; }
      if (mode === 'frame') old.win.pagehide();
    };
    await assert.rejects(client.request('page.scroll', { params: actionParams(tab, shot, 'Scroll box', { y: 10 }) }),
      e => e.code === (mode === 'after' ? 'outcome_unknown' : 'stale_reference') &&
        e.details.reason === (mode === 'replace' ? 'element_gone' : 'document_changed'));
    assert.equal(old.doc.effects.filter(e => e === 'element-scroll').length, mode === 'after' ? 1 : 0);
  }
});
test('scroll two clients serialize and replay one effect; conflict and late preparation never replay effects', async t => {
  const { directory } = await system(t), [a, b] = await clients(t, directory), tab = scrollTab();
  const params = { tab: tab.id, y: 10.5 }, requestId = 'scroll-replay-001';
  const one = await a.request('page.scroll', { params, requestId });
  assert.deepEqual((await b.request('page.scroll', { params, requestId })).result, one.result);
  await assert.rejects(b.request('page.scroll', { params: { ...params, y: 11 }, requestId }), { code: 'request_id_conflict' });
  const results = await Promise.all([a.request('page.scroll', { params }), b.request('page.scroll', { params })]);
  assert.deepEqual(results.map(v => v.result.after.y).sort((x,y) => x-y), [21, 31.5]);
  assert.equal(tab.global.doc.effects.length, 3);
  let release; const wait = new Promise(resolve => { release = resolve; });
  tab.global.hold = message => message === 'Beside:ControlScrollPrepare' ? wait : undefined;
  timers.scale = 100;
  const lateId = 'scroll-timeout-001';
  await assert.rejects(a.request('page.scroll', { params, requestId: lateId }), e => e.code === 'refused' && e.details.reason === 'deadline');
  release(); tab.global.hold = null; await pause(40);
  await assert.rejects(b.request('page.scroll', { params, requestId: lateId }), e => e.code === 'refused' && e.details.reason === 'deadline');
  assert.equal(tab.global.doc.effects.length, 3); assert.equal(tab.global.child.controlActions.size, 0);
});
test('scroll captures queued URL lifetime and all embeddings, keeps adopted refs, and refuses moving/closing owners', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const mode of ['queued-url','ancestor','hidden','move','close']) {
    const win = makeWindow(), tab = mode === 'ancestor' || mode === 'hidden' ? richTab(win) : scrollTab(win);
    const context = mode === 'ancestor' || mode === 'hidden' ? tab.nestedContext : tab.context;
    const old = context.currentWindowGlobal, params = { tab: tab.id, document: 'd' + old.innerWindowId, y: 70 };
    let release; const hold = new Promise(resolve => { release = resolve; });
    if (mode === 'queued-url') BesidePages.controlActionQueues.set(tab.id, hold);
    else old.hold = name => name === 'Beside:ControlScrollPrepare' ? hold : undefined;
    const pending = client.request('page.scroll', { params }).catch(e => e);
    while (mode === 'queued-url' ? !tab.context.webProgress.listeners.size : !old.queries.includes('Beside:ControlScrollPrepare')) await turn();
    if (mode === 'queued-url') { const url = old.doc.location.href; old.doc.location.href = url + '#B'; old.doc.location.href = url; }
    if (mode === 'ancestor') navigate({ context: tab.frameContext }, makeDocument('https://new-frame.test/'));
    if (mode === 'hidden') tab.global.doc.getElementById('frame').style.display = 'none';
    if (mode === 'move') {
      const destination = makeWindow(); win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(tab.tab), 1); destination.gBrowser.tabs.push(tab.tab);
      tab.tab.documentGlobal = destination; old.win.pagehide({ inFrameSwap: true });
    }
    if (mode === 'close') { tab.tab.isConnected = false; win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(tab.tab), 1); }
    release(); old.hold = null;
    const error = await pending;
    assert.equal(error.details?.reason, { 'queued-url':'document_changed', ancestor:'frame_changed', hidden:'frame_changed', move:'tab_moved', close:'tab_not_found' }[mode]);
    assert.deepEqual(old.doc.effects, []);
  }
  const source = makeWindow(), tab = scrollTab(source), shot = (await page(directory, 'snapshot', tab.id)).json.result;
  const destination = makeWindow(); source.gBrowser.tabs.splice(source.gBrowser.tabs.indexOf(tab.tab), 1); destination.gBrowser.tabs.push(tab.tab);
  tab.tab.documentGlobal = destination; tab.global.win.pagehide({ inFrameSwap: true });
  const out = await client.request('page.scroll', { params: actionParams(tab, shot, 'Scroll box', { y: 20 }) });
  assert.equal(out.result.after.y, 20); assert.equal((await ref(tab,shot.snapshot,out.result.ref)).ok,true);
});
test('scroll CLI interrupted wait reuses its receipt and adapter rejects fabricated coordinates or owner', async t => {
  const { directory, broker } = await system(t), tab = scrollTab();
  tab.global.hold = async name => { if (name === 'Beside:ControlScrollPrepare') await pause(150); };
  const id='scroll-cli-timeout-001';
  const timeout=await page(directory,'scroll',tab.id,'--y=25','--timeout','40ms','--request-id',id);
  assert.equal(timeout.code,7,timeout.stdout);assert.equal(timeout.json.error.code,'outcome_unknown');
  assert.equal(timeout.json.error.retryable,false);assert.equal(timeout.json.error.details.outcome,'unknown');
  assert.equal(timeout.json.error.details.wait,'timeout');assert.equal(timeout.json.error.details.instanceId,broker.instanceId);
  assert.equal(timeout.json.error.details.requestId,id);
  await pause(200);tab.global.hold=null;
  const replay=await page(directory,'scroll',tab.id,'--y=25','--request-id',id);
  assert.equal(replay.code,0,replay.stdout);assert.equal(replay.json.result.after.y,25);assert.equal(tab.global.doc.effects.length,1);
  const good={tab:tab.id,document:'d10',target:'viewport',mode:'by',before:{x:0,y:0},after:{x:0,y:12.5},changed:true};
  for(const bad of [{...good,changed:false},{...good,tab:'t'+'0'.repeat(16)},{...good,after:{x:0,y:Infinity}},
    {...good,after:{x:0,y:1000000001}},{...good,ref:'e'+'0'.repeat(16)}]) {
    const adapter=browserControl({request:async()=>bad},()=>true);
    await assert.rejects(adapter.scrollPage({tab:tab.id,y:12.5}),{code:'outcome_unknown'});
  }
});
async function clients(t, directory) {
  const record = readRecords(directory).records[0];
  const connections = await Promise.all([connect(record), connect(record)]);
  t.after(() => connections.forEach(connection => connection.close()));
  return connections;
}

test('page click/fill/select use exact CLI refs through the native boundary, observe DOM effects and keep values out of replies', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const win = makeWindow(), selected = addTab(win, makeDocument('https://other.test/'));
  const rich = richTab(win), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const doc = rich.global.doc, field = doc.getElementById('name');
  let clicks = 0;
  doc.eventHook = (event, node) => { if (event.type === 'click' && node.getAttribute('id') === 'apply') clicks++; };
  const click = await client.request('page.click', { params: actionParams(rich, shot, 'Apply') });
  assert.equal(click.result.status, 'dispatched'); assert.equal(click.result.events.click, 1); assert.equal(clicks, 1);
  assert.ok(doc.effects.includes('native mousedown')); assert.ok(doc.effects.includes('native mouseup'));
  assert.ok(!doc.effects.includes('click'), 'never element.click');
  const secret = 'NEW_VALUE_not_for_receipts_한글\n"\\';
  const fill = await page(directory, 'fill', rich.id, '--snapshot', shot.snapshot, '--ref', actionParams(rich, shot, 'Your name').ref, '--text', secret);
  assert.equal(fill.code, 0, fill.stdout); assert.equal(field.held, secret); assert.equal(fill.json.result.status, 'matched');
  assert.deepEqual(fill.json.result.events, { input: 1, change: 0, click: 0 });
  assert.ok(!fill.stdout.includes(secret) && !fill.stdout.includes('TYPED_VALUE_MARKER') && !fill.stderr.includes(secret));
  const choice = all(doc.body, node => node.localName === 'select')[0];
  choice.append(new Element(doc, 'option', { value: 'c' }));
  const choiceEvents = [];
  for (const type of ['input', 'change']) choice.addEventListener(type, event => choiceEvents.push([event.type, event.isTrusted, event.bubbles, event.composed]));
  const choose = await client.request('page.select', { params: actionParams(rich, shot, 'Choice', { value: 'c' }) });
  assert.equal(choice.value, 'c'); assert.equal(choose.result.status, 'matched');
  assert.deepEqual(choose.result.events, { input: 1, change: 1, click: 0 });
  assert.deepEqual(choiceEvents, [['input', true, true, true], ['change', true, true, false]]);
  const same = await client.request('page.select', { params: actionParams(rich, shot, 'Choice', { value: 'c' }) });
  assert.equal(same.result.changed, false); assert.deepEqual(same.result.events, { input: 0, change: 0, click: 0 });
  assert.equal(choiceEvents.length, 2, 'same value sends no events');
  assert.equal(win.gBrowser.selectedTab, selected.tab);
  // The same snapshot still works, and snapshots made by the AI remain live.
  const ai = rich.global.child.read(true), aiRef = ai.elements.find(item => item.name === 'Apply').ref;
  await client.request('page.click', { params: actionParams(rich, shot, 'Apply') });
  assert.ok(rich.global.child.refs.has(aiRef));
  const cliKey = BesidePages.controlSnapshots.get(shot.snapshot).refs.get(actionParams(rich, shot, 'Apply').ref).ref;
  await rich.global.child.act({ action: 'click_task_element', ref: aiRef });
  assert.equal(rich.global.child.controlCheck({ snapshot: shot.snapshot, ref: cliKey }).valid, true);
  await assert.rejects(client.request('page.click', { params: { tab: rich.id, snapshot: shot.snapshot, ref: aiRef } }), { code: 'invalid_params' });
  assert.equal(clicks, 3);
});

test('page actions verify frame, open shadow, background tab and other window targets without selecting any tab', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const win = makeWindow(), selected = addTab(win, makeDocument('https://selected.test/'));
  const other = makeWindow(), otherSelected = addTab(other, makeDocument('https://other.test/'));
  const rich = richTab(other);
  for (const [doc, container, name] of [[rich.global.doc, rich.global.doc.getElementById('host').shadowRoot, 'Shadow select'],
    [rich.frameContext.currentWindowGlobal.doc, rich.frameContext.currentWindowGlobal.doc.body, 'Frame select']]) {
    container.append(new Element(doc, 'select', { 'aria-label': name }).append(new Element(doc, 'option', { value: 'a' }), new Element(doc, 'option', { value: 'b' })));
  }
  const shot = (await page(directory, 'snapshot', rich.id)).json.result;
  for (const name of ['Frame button', 'Shadow button']) {
    const result = await client.request('page.click', { params: actionParams(rich, shot, name) });
    assert.equal(result.result.status, 'dispatched'); assert.equal(result.result.events.click, 1);
  }
  const result = await client.request('page.fill', { params: actionParams(rich, shot, 'Frame field', { text: 'FRAME_NEW' }) });
  const field = all(rich.frameContext.currentWindowGlobal.doc.body, node => node.localName === 'input')[0];
  assert.equal(field.value, 'FRAME_NEW'); assert.equal(result.result.frame, 1);
  for (const name of ['Frame select', 'Shadow select']) {
    const doc = name === 'Frame select' ? rich.frameContext.currentWindowGlobal.doc : rich.global.doc;
    const events = [];
    doc.eventHook = (event, node) => { if (node.localName === 'select') events.push([event.type, event.isTrusted, event.bubbles, event.composed]); };
    const selected = (await client.request('page.select', { params: actionParams(rich, shot, name, { value: 'b' }) })).result;
    assert.equal(selected.status, 'matched'); assert.deepEqual(selected.events, { input: 1, change: 1, click: 0 });
    assert.deepEqual(events, [['input', true, true, true], ['change', true, true, false]]);
  }
  assert.equal(win.gBrowser.selectedTab, selected.tab); assert.equal(other.gBrowser.selectedTab, otherSelected.tab);
});

test('page actions reject unsupported fields/options precisely and compare page-adjusted values inside the actor', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const doc = rich.global.doc, field = doc.getElementById('name');
  const fill = actionParams(rich, shot, 'Your name', { text: 'wanted' });
  const refuse = async (method, params, reason) => {
    const before = doc.effects.length;
    await assert.rejects(client.request(method, { params }), error => error.code === 'refused' && error.details.reason === reason);
    assert.ok(!doc.effects.slice(before).some(item => ['input', 'native mousedown', 'event change'].includes(item)));
  };
  for (const kind of ['password', 'file', 'hidden', 'checkbox']) {
    field.attributes.set('type', kind);
    await refuse('page.fill', fill, kind === 'checkbox' ? 'field_type' : kind);
  }
  field.attributes.set('type', 'text');
  for (const kind of ['disabled', 'readonly', 'hidden', 'contenteditable']) {
    field.attributes.set(kind, '');
    await refuse('page.fill', fill, kind === 'contenteditable' ? 'editable' : kind);
    field.attributes.delete(kind);
  }
  const choice = all(doc.body, node => node.localName === 'select')[0], select = value => actionParams(rich, shot, 'Choice', { value });
  await refuse('page.select', select('b'), 'option_disabled'); await refuse('page.select', select('none'), 'option_missing');
  choice.append(new Element(doc, 'option', { value: 'a', disabled: '' }));
  await refuse('page.select', select('a'), 'option_ambiguous'); choice.childNodes.at(-1).remove();
  choice.attributes.set('multiple', ''); await refuse('page.select', select('a'), 'multiple'); choice.attributes.delete('multiple');
  doc.eventHook = (event, node) => { if (event.type === 'input') node.value = 'adjusted by page'; };
  const adjusted = (await client.request('page.fill', { params: fill })).result;
  assert.equal(adjusted.status, 'adjusted'); assert.equal(field.value, 'adjusted by page');
  doc.eventHook = (event, node) => { if (event.type === 'input') node.value = 'adjusted by page'; };
  const rejected = (await client.request('page.fill', { params: fill })).result;
  assert.equal(rejected.status, 'rejected'); assert.equal(rejected.changed, false);
  assert.ok(!JSON.stringify([adjusted, rejected]).includes('adjusted by page'));
  doc.eventHook = (event, node) => { if (event.type === 'input') node.remove(); };
  await assert.rejects(client.request('page.fill', { params: fill }), error => error.code === 'outcome_unknown' && error.details.reason === 'element_gone');
});

test('page action preflight and prepare/commit races never resolve stale refs to replacement elements', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const mode of ['replace', 'roundtrip', 'reload', 'close', 'adopt', 'frame-reload', 'frame-remove', 'frame-parent', 'focus-replace', 'mousedown-replace']) {
    const win = makeWindow(), rich = richTab(win), shot = (await page(directory, 'snapshot', rich.id)).json.result;
    const framed = mode.startsWith('frame-'), name = framed ? 'Frame button' : mode === 'focus-replace' ? 'Your name' : 'Apply';
    const method = mode === 'focus-replace' ? 'page.fill' : 'page.click';
    const params = actionParams(rich, shot, name, method === 'page.fill' ? { text: 'must not reach replacement' } : {});
    const global = framed ? rich.frameContext.currentWindowGlobal : rich.global, doc = global.doc;
    let replacement;
    const replace = node => { replacement = new Element(doc, node.localName, Object.fromEntries(node.attributes)); node.remove(); doc.body.append(replacement); };
    if (mode === 'focus-replace') doc.focusHook = replace;
    else if (mode === 'mousedown-replace') doc.eventHook = (event, node) => { if (event.type === 'mousedown') replace(node); };
    else global.hold = message => {
      if (message !== 'Beside:ControlCommit') return;
      global.hold = null;
      if (mode === 'replace') replace(doc.getElementById('apply'));
      if (mode === 'roundtrip') { const url = doc.location.href; doc.location.href = url + '#b'; doc.location.href = url; }
      if (mode === 'reload') navigate(rich, richPage(doc.location.href));
      if (mode === 'close') { win.gBrowser.tabs = []; rich.tab.isConnected = false; rich.context.currentWindowGlobal = null; }
      if (mode === 'adopt') { const other = makeWindow(); win.gBrowser.tabs = []; other.gBrowser.tabs.push(rich.tab); rich.tab.documentGlobal = other; }
      if (mode === 'frame-reload') { global.destroyed = true; rich.frameContext.currentWindowGlobal = makeGlobal(makeDocument(doc.location.href)); }
      if (mode === 'frame-remove') { rich.context.children = []; rich.frameContext.parent = null; }
      if (mode === 'frame-parent') rich.frameContext.parent = makeContext(null, makeGlobal(makeDocument('https://new.test/')));
    };
    if (mode === 'adopt') assert.equal((await client.request(method, { params })).result.status, 'dispatched');
    else await assert.rejects(client.request(method, { params }), { code: 'outcome_unknown' }, mode);
    if (replacement) assert.equal(replacement.held, undefined);
    if (mode !== 'adopt') assert.ok(!doc.effects.includes('native mouseup'), mode);
  }
  const rich = richTab(makeWindow()), other = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const params = actionParams(rich, shot, 'Apply');
  await assert.rejects(client.request('page.click', { params: { ...params, tab: other.id } }), error => error.code === 'stale_reference' && error.details.reason === 'snapshot_unknown');
  await assert.rejects(client.request('page.click', { params: { ...params, ref: 'e' + '0'.repeat(16) } }), error => error.code === 'stale_reference' && error.details.reason === 'ref_unknown');
  rich.global.doc.location.href += '#b';
  await assert.rejects(client.request('page.click', { params }), error => error.code === 'stale_reference' && error.details.reason === 'document_changed');
  assert.ok(!rich.global.doc.effects.includes('scroll'));
});

test('page action retries, two clients and disconnected waiters share one execution and never retain input in results/events', async t => {
  const { directory, broker } = await system(t), [first, second] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const params = actionParams(rich, shot, 'Apply'), requestId = 'page-once';
  const answers = await Promise.all([first.request('page.click', { requestId, params }), second.request('page.click', { requestId, params })]);
  assert.deepEqual(answers[0].result, answers[1].result);
  assert.equal(rich.global.doc.effects.filter(item => item === 'native mousedown').length, 1);
  assert.equal((await second.request('page.click', { requestId, params })).replayed, true);
  await assert.rejects(second.request('page.click', { requestId, params: { ...params, ref: actionParams(rich, shot, 'Shadow button').ref } }), { code: 'request_id_conflict' });
  await Promise.all([first.request('page.click', { params }), second.request('page.click', { params })]);
  const fresh = (await page(directory, 'snapshot', rich.id)).json.result;
  await Promise.all([first.request('page.click', { params }), second.request('page.click', { params: actionParams(rich, fresh, 'Apply') })]);
  assert.equal(rich.global.doc.effects.filter(item => item === 'native mousedown').length, 5);
  const aborted = new AbortController();
  rich.global.doc.scrollHook = () => { aborted.abort(); rich.global.doc.scrollHook = null; };
  await assert.rejects(first.request('page.click', { requestId: 'page-disconnect', params }, { signal: aborted.signal }));
  const replay = await second.request('page.click', { requestId: 'page-disconnect', params });
  assert.equal(replay.result.events.click, 1);
  assert.equal(rich.global.doc.effects.filter(item => item === 'native mousedown').length, 6);
  assert.equal(broker.operations.length, 0, 'no fake operation record or page values');
  for (const method of ['click', 'fill', 'select']) {
    const missing = await cli(['page', method, rich.id, '--json'], { directory });
    assert.equal(missing.json.error.code, 'usage_error');
  }
});

test('a timed out preparation cannot dispatch later and its request id keeps the uncertain result; navigation during click is observed separately', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const params = actionParams(rich, shot, 'Apply');
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  rich.global.hold = async message => { if (message === 'Beside:ControlPrepare') { entered(); await gate; } };
  timers.scale = 100;
  const request = client.request('page.click', { requestId: 'page-timeout', params });
  await started;
  await assert.rejects(request, error => error.code === 'outcome_unknown' && error.details.reason === 'deadline');
  release(); await pause(150); timers.scale = 1; rich.global.hold = null;
  await assert.rejects(client.request('page.click', { requestId: 'page-timeout', params }), { code: 'outcome_unknown' });
  assert.ok(!rich.global.doc.effects.includes('native mousedown'));
  assert.equal(rich.global.child.controlActions.size, 0);
  const doc = rich.global.doc;
  doc.eventHook = event => { if (event.type === 'click') doc.location.href += '#clicked'; };
  const clicked = (await client.request('page.click', { params })).result;
  assert.equal(clicked.status, 'dispatched'); assert.equal(clicked.after, 'document_changed');
  assert.equal(clicked.events.click, 1);
  const next = (await page(directory, 'snapshot', rich.id)).json.result;
  doc.eventHook = (event, node) => { if (event.type === 'input') { const url = doc.location.href; doc.location.href = url + '#b'; doc.location.href = url; } };
  await assert.rejects(client.request('page.fill', { params: actionParams(rich, next, 'Your name', { text: 'changed-before-url' }) }),
    error => error.code === 'outcome_unknown' && error.details.dispatched === true);
  assert.equal(doc.getElementById('name').held, 'changed-before-url');
});

test('parent checks the full chain after preparation and the final async ref check; unknown actor answers never become success', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const where of ['prepared', 'last-check']) {
    const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
    const inner = rich.frameContext.currentWindowGlobal;
    let prepared = false;
    const original = inner.child.receiveMessage.bind(inner.child);
    inner.child.receiveMessage = async message => {
      const answer = await original(message);
      if (message.name === 'Beside:ControlPrepare') {
        prepared = true;
        if (where === 'prepared') rich.global.doc.location.href += '#new';
      }
      if (where === 'last-check' && prepared && message.name === 'Beside:ControlCheck' && message.data.ref) {
        const url = rich.global.doc.location.href; rich.global.doc.location.href = url + '#b'; rich.global.doc.location.href = url;
      }
      return answer;
    };
    await assert.rejects(client.request('page.click', { params: actionParams(rich, shot, 'Frame button') }), { code: 'outcome_unknown' });
    assert.ok(!inner.doc.effects.includes('native mousedown'));
  }
  const bridge = { closed: false, request: async () => ({ tab: 'wrong', status: 'dispatched', text: 'must never escape' }), onControlEvent() {} };
  await assert.rejects(browserControl(bridge, () => true).pageAction({ tab: 't' + '1'.repeat(16) }, 'click'), { code: 'outcome_unknown' });
});

test('CLI timeout reports uncertain delivery with the request id and never retries; input parse errors do not echo text', async t => {
  const { directory, broker } = await system(t), [client] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const params = actionParams(rich, shot, 'Apply'), requestId = 'cli-page-timeout';
  rich.global.hold = async message => { if (message === 'Beside:ControlPrepare') await pause(250); };
  const answer = await page(directory, 'click', rich.id, '--snapshot', params.snapshot, '--ref', params.ref, '--request-id', requestId, '--timeout', '150ms');
  assert.equal(answer.code, 7, answer.stdout);
  assert.equal(answer.json.error.code, 'outcome_unknown'); assert.equal(answer.json.error.retryable, false);
  assert.equal(answer.json.error.details.wait, 'timeout'); assert.equal(answer.json.error.details.instanceId, broker.instanceId);
  assert.equal(answer.json.error.details.outcome, 'unknown'); assert.equal(answer.json.error.details.requestId, requestId);
  assert.match(answer.stderr, /자동 재시도하지/);
  const known = (await client.request('page.click', { requestId, params })).result;
  assert.equal(known.events.click, 1);
  assert.equal(rich.global.doc.effects.filter(item => item === 'native mousedown').length, 1);
  const secret = '--PRIVATE_CLI_VALUE';
  const malformed = await cli(['page', 'fill', rich.id, '--text', secret, '--json'], { directory });
  assert.equal(malformed.code, 2); assert.ok(!(malformed.stdout + malformed.stderr).includes(secret));
  const large = await page(directory, 'fill', rich.id, '--snapshot', shot.snapshot, '--ref', actionParams(rich, shot, 'Your name').ref, '--text', 'S'.repeat(2001));
  assert.equal(large.code, 2); assert.ok(!large.stdout.includes('S'.repeat(100)));
  await assert.rejects(client.request('page.fill', { params: actionParams(rich, shot, 'Your name', { text: 'x'.repeat(2001) }) }), { code: 'invalid_params' });
});

test('an embedding frame hidden after target preparation is refused before native input', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const child = rich.frameContext.currentWindowGlobal.child, receive = child.receiveMessage.bind(child);
  child.receiveMessage = async message => {
    const result = await receive(message);
    if (message.name === 'Beside:ControlPrepare' && result.token) rich.global.doc.getElementById('frame').style.display = 'none';
    return result;
  };
  await assert.rejects(client.request('page.click', { params: actionParams(rich, shot, 'Frame button') }),
    error => error.code === 'outcome_unknown' && error.details.reason === 'not_pointable');
  assert.ok(!rich.frameContext.currentWindowGlobal.doc.effects.includes('native mousedown'));
});

function coveredTab({ nested = false, shadow = false } = {}) {
  const win = makeWindow(), selected = addTab(win, makeDocument('https://selected.test/'));
  const tab = addTab(win, makeDocument('https://outer.test/', el => [el('iframe', { id: 'frame' })]));
  const frames = [];
  let context = tab.context;
  for (let n = 0; n < (nested ? 2 : 1); n++) {
    const owner = context.currentWindowGlobal.doc, iframe = owner.getElementById('frame');
    iframe.rect = { left: 100, top: 100, width: 600, height: 400 };
    if (shadow && n === 0) {
      const host = new Element(owner, 'div'); owner.body.append(host);
      const root = host.attachShadow({ mode: 'open' }); iframe.remove(); root.append(iframe);
      root.elementFromPoint = () => iframe;
      owner.hitTest = (x, y) => owner.cover?.(x, y) ? null : host;
    } else owner.hitTest = (x, y) => owner.cover?.(x, y) ? null : iframe;
    const doc = makeDocument('https://remote' + n + '.test/', el => [el('button', { id: 'button' }, 'Covered button'),
      el('input', { id: 'field', 'aria-label': 'Covered field' }),
      el('select', { id: 'select', 'aria-label': 'Covered select' }, el('option', { value: 'a' }), el('option', { value: 'b' })),
      ...(nested && n === 0 ? [el('iframe', { id: 'frame' })] : [])]);
    doc.viewport = { width: 600, height: 400 };
    for (const id of ['button', 'field', 'select']) doc.getElementById(id).rect = { left: 20, top: 20, width: 120, height: 50 };
    context = frame(context, iframe, doc);
    context.currentWindowGlobal.win.innerWidth = 600; context.currentWindowGlobal.win.innerHeight = 400;
    frames.push({ owner, iframe, context });
  }
  return { tab, win, selected, frames, leaf: context.currentWindowGlobal };
}

test('the target point, not iframe centre, controls click/fill/select including nested and shadow embeddings', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const action of ['click', 'fill', 'select']) for (const cover of ['none', 'target', 'centre']) {
    const f = coveredTab(), frame = f.frames[0];
    // Actual target centre in parent: (180,145); iframe centre: (400,300).
    frame.owner.cover = cover === 'target' ? (x,y) => x >= 100 && x < 280 && y >= 100 && y < 210
      : cover === 'centre' ? (x,y) => x >= 360 && x < 460 && y >= 260 && y < 360 : null;
    const shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
    const params = actionParams(f.tab, shot, 'Covered ' + ({ click: 'button', fill: 'field', select: 'select' })[action],
      action === 'fill' ? { text: 'typed' } : action === 'select' ? { value: 'b' } : {});
    const run = client.request('page.' + action, { params });
    if (cover === 'target') {
      await assert.rejects(run, error => error.code === 'outcome_unknown' && error.details.reason === 'not_pointable');
      assert.equal(f.leaf.doc.getElementById('field').value, ''); assert.equal(f.leaf.doc.getElementById('select').value, 'a');
      assert.ok(!f.leaf.doc.effects.some(effect => /^(native|event |input$)/.test(effect)));
      assert.ok(f.leaf.doc.effects.includes('scroll'));
    } else {
      assert.equal((await run).result.status, action === 'click' ? 'dispatched' : 'matched');
      if (action !== 'click') assert.equal(f.leaf.doc.getElementById(action === 'fill' ? 'field' : 'select').value, action === 'fill' ? 'typed' : 'b');
    }
    assert.equal(f.win.gBrowser.selectedTab, f.selected.tab);
    await turn();
    for (const frame of f.frames) assert.equal(frame.context.currentWindowGlobal.child.controlActions.size, 0);
    assert.equal(f.tab.global.child.controlActions.size, 0);
  }
  for (const layer of [-1, 0, 1]) {
    const f = coveredTab({ nested: true, shadow: true });
    if (layer >= 0) {
      const x = layer === 0 ? 280 : 180, y = layer === 0 ? 245 : 145;
      f.frames[layer].owner.cover = (px, py) => Math.abs(px-x) < 20 && Math.abs(py-y) < 20;
    }
    const shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
    const target = shot.elements.find(e => e.name === 'Covered button' && e.frame === 2);
    const run = client.request('page.click', { params: { tab: f.tab.id, snapshot: shot.snapshot, ref: target.ref } });
    if (layer >= 0) {
      await assert.rejects(run, error => error.details.reason === 'not_pointable');
      assert.ok(!f.leaf.doc.effects.includes('native mousedown'));
    } else assert.equal((await run).result.events.click, 1);
  }
});

test('prepared points bind target and frame geometry and reject newly covered targets before all three effects', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const mode of ['target', 'scroll', 'viewport', 'zoom', 'frame', 'quad', 'overlay', 'late-overlay', 'late-target']) for (const action of ['click', 'fill', 'select']) {
    const f = coveredTab(), node = f.leaf.doc.getElementById({click:'button',fill:'field',select:'select'}[action]);
    const shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
    const child = f.leaf.child, receive = child.receiveMessage.bind(child);
    child.receiveMessage = async message => {
      const answer = await receive(message);
      if (message.name === 'Beside:ControlPrepare' && answer.token) {
        if (mode === 'target') node.rect.left += 20;
        if (mode === 'scroll') f.leaf.win.scrollY++;
        if (mode === 'viewport') f.leaf.doc.viewport.width++;
        if (mode === 'zoom') f.leaf.win.devicePixelRatio = 2.4;
        if (mode === 'frame') f.frames[0].iframe.rect.left++;
        if (mode === 'quad') f.frames[0].iframe.inset = 5;
        if (mode === 'overlay') f.frames[0].owner.cover = () => true;
      }
      return answer;
    };
    if (mode === 'late-overlay' || mode === 'late-target') {
      const parent = f.tab.global.child, original = parent.receiveMessage.bind(parent); let checked = false;
      parent.receiveMessage = async message => {
        const answer = await original(message);
        if (message.name === 'Beside:ControlCheck' && message.data.token && !checked) {
          checked = true;
          if (mode === 'late-target') node.rect.left++;
          else f.frames[0].owner.cover = () => true;
        }
        return answer;
      };
    }
    await assert.rejects(client.request('page.' + action, { params: actionParams(f.tab, shot, 'Covered ' + ({click:'button',fill:'field',select:'select'})[action],
      action === 'fill' ? {text:'typed'} : action === 'select' ? {value:'b'} : {}) }),
      error => error.code === 'outcome_unknown' && error.details.reason === (mode.includes('overlay') ? 'not_pointable' : 'point_changed'));
    assert.ok(!f.leaf.doc.effects.some(effect => /^(native|event |input$)/.test(effect)), mode + ':' + action);
  }
  const f = coveredTab({ nested:true }), shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
  const parent = f.tab.global.child, receive = parent.receiveMessage.bind(parent);
  parent.receiveMessage = async message => {
    const answer = await receive(message);
    if (message.name === 'Beside:ControlCheck' && message.data.token) f.frames[1].iframe.rect.left++;
    return answer;
  };
  await assert.rejects(client.request('page.click', {params:{tab:f.tab.id,snapshot:shot.snapshot,
    ref:shot.elements.find(e=>e.frame===2 && e.name==='Covered button').ref}}), error=>error.details.reason==='point_changed');
  assert.ok(!f.leaf.doc.effects.includes('native mousedown'));
});

test('late embedding preparation is cancelled after the parent deadline and never reaches the target', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory), f = coveredTab();
  const shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
  const parent = f.tab.global.child, receive = parent.receiveMessage.bind(parent);
  let prepared = false;
  parent.receiveMessage = async message => {
    const answer = await receive(message);
    if (message.name === 'Beside:ControlPrepare' && answer.token) { prepared = true; await pause(200); }
    return answer;
  };
  timers.scale = 40;
  const params = actionParams(f.tab, shot, 'Covered button'), requestId = 'late-frame-prepare';
  await assert.rejects(client.request('page.click', {params,requestId}), error => error.code==='outcome_unknown' && error.details.reason==='deadline');
  await pause(300);
  assert.equal(prepared,true);
  assert.equal(parent.controlActions.size,0); assert.equal(f.leaf.child.controlActions.size,0);
  assert.ok(!f.leaf.doc.effects.includes('native mousedown'));
  await assert.rejects(client.request('page.click', {params,requestId}), error => error.details.reason==='deadline');
});

test('content quads account for border/padding, affine transform/zoom and scrolled ancestors; non-affine/degenerate geometry is refused', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  for (const mode of ['inset', 'affine', 'scrolled', 'target-scrolls-parent', 'fractional', 'zoom', 'perspective', 'degenerate', 'fit']) {
    const f = coveredTab(), frame = f.frames[0];
    if (mode === 'inset') { frame.iframe.inset = 10; f.leaf.doc.viewport = {width:580,height:380}; }
    if (mode === 'affine') frame.iframe.quad = {p1:{x:100,y:100}, p2:{x:700,y:160}, p3:{x:650,y:500}, p4:{x:50,y:440}};
    if (mode === 'scrolled') { frame.iframe.rect.left = 40; frame.iframe.rect.top = 30; f.tab.global.win.scrollY = 70; }
    if (mode === 'target-scrolls-parent') f.leaf.doc.scrollHook = () => { frame.iframe.rect.top = 80; f.tab.global.win.scrollY = 20; };
    if (mode === 'fractional') frame.iframe.rect.width = 600.25; // child viewport remains device-rounded 600
    if (mode === 'zoom') { frame.iframe.rect.width = 720; frame.iframe.rect.height = 480; f.leaf.win.devicePixelRatio = 2.4; }
    if (mode === 'perspective') frame.iframe.quad = {p1:{x:100,y:100},p2:{x:700,y:100},p3:{x:600,y:500},p4:{x:100,y:500}};
    if (mode === 'degenerate') frame.iframe.quad = quad(100,100,0,400);
    if (mode === 'fit') frame.iframe.style.objectFit = 'contain';
    const points = []; frame.owner.hitTest = (x,y) => { points.push([x,y]); return frame.iframe; };
    const shot = (await page(directory, 'snapshot', f.tab.id)).json.result;
    const run = client.request('page.click', { params: actionParams(f.tab, shot, 'Covered button') });
    if (['perspective','degenerate','fit'].includes(mode)) {
      await assert.rejects(run, error => error.details.reason === 'unsupported_geometry');
      assert.ok(!f.leaf.doc.effects.includes('native mousedown'));
    } else {
      assert.equal((await run).result.events.click, 1);
      const expected = mode === 'inset' ? [190,155] : mode === 'scrolled' ? [120,75] : mode === 'target-scrolls-parent' ? [180,125] : mode === 'fractional' ? [180,145] : mode === 'zoom' ? [196,154] : [174.375,146.25];
      assert.deepEqual(points.at(-1), expected, mode);
    }
  }
});

test('setUserInput beforeinput is not cancellable by default; a synchronous type change is unknown, never claimed rolled back', async t => {
  const { directory } = await system(t), [client] = await clients(t, directory);
  const rich = richTab(makeWindow()), shot = (await page(directory, 'snapshot', rich.id)).json.result;
  const doc = rich.global.doc, node = doc.getElementById('name');
  const params = actionParams(rich, shot, 'Your name', { text: 'requested' });
  doc.eventHook = event => { if (event.type === 'beforeinput') event.preventDefault(); };
  const result = (await client.request('page.fill', { params })).result;
  assert.equal(result.status, 'matched'); assert.equal(result.changed, true); assert.equal(result.events.input, 1); assert.equal(node.held, 'requested');
  doc.eventHook = event => { if (event.type === 'beforeinput') node.attributes.set('type', 'password'); };
  await assert.rejects(client.request('page.fill', { params: { ...params, text: 'changed during native dispatch' } }),
    error => error.code === 'outcome_unknown' && error.details.reason === 'password' && error.details.dispatched === true);
});

test('native URL notifications end a CLI lifetime permanently, including A-B-A without lookup, but same-URL state and other frames do not', async t => {
  const { directory } = await system(t);
  const rich = richTab(makeWindow(), 'https://site.test/page#start');
  const snapshot = async () => (await page(directory, 'snapshot', rich.id)).json.result;
  for (const framed of [false, true]) {
    const context = framed ? rich.frameContext : rich.context;
    const doc = context.currentWindowGlobal.doc, child = context.currentWindowGlobal.child;
    const url = doc.location.href;
    const shot = await snapshot();
    const item = shot.elements.find(row => row.name === (framed ? 'Frame button' : 'Apply'));
    const own = BesidePages.controlSnapshots.get(shot.snapshot).refs.get(item.ref).ref;
    assert.equal((await ref(rich, shot.snapshot, item.ref)).ok, true);
    // pushState/replaceState with an equal URL notify too: still valid.
    context.webProgress.notify(url); context.webProgress.notify(url);
    assert.equal((await ref(rich, shot.snapshot, item.ref)).ok, true);
    // Model native callbacks carrying B then A after documentURI already
    // returned to A. Comparing only current documentURI cannot pass this.
    context.webProgress.notify(url + '-middle'); context.webProgress.notify(url);
    assert.deepEqual(child.controlCheck({ snapshot: shot.snapshot, ref: own }), { valid: false, reason: 'document' });
    assert.deepEqual(await ref(rich, shot.snapshot, item.ref), { error: framed ? 'frame_changed' : 'document_changed' });
    if (framed) assert.equal((await ref(rich, shot.snapshot, shot.elements.find(row => row.frame === 0).ref)).ok, true);
    const fresh = await snapshot();
    assert.equal(fresh.document, shot.document); assert.equal(fresh.url, shot.url);
    for (const row of fresh.elements) assert.equal((await ref(rich, fresh.snapshot, row.ref)).ok, true);
  }
});

test('earlier frame results and descendants are removed after a later sibling query: reload, URL roundtrip, detach and parent-chain change; indexes and refs are rebuilt', async t => {
  const { directory } = await system(t);
  for (const name of ['text', 'snapshot']) for (const change of ['reload', 'roundtrip', 'detach', 'reparent']) {
    const rich = richTab(makeWindow(), 'https://site.test/page');
    const iframe = new Element(rich.global.doc, 'iframe'); rich.global.doc.body.append(iframe);
    const later = frame(rich.context, iframe, makeDocument('https://later.test/', el => [el('p', {}, 'LATER_MARKER'), el('button', {}, 'Later'), el('iframe', { id: 'leaf' })]));
    const leaf = frame(later, later.currentWindowGlobal.doc.getElementById('leaf'), makeDocument('https://later.test/leaf', el => [el('button', {}, 'Later leaf')]));
    const old = rich.frameContext.currentWindowGlobal;
    later.currentWindowGlobal.hold = message => {
      if (message !== 'Beside:ControlRead') return;
      later.currentWindowGlobal.hold = null;
      assert.ok(old.queries.includes('Beside:ControlRead'), 'the earlier query already completed');
      if (change === 'reload') {
        old.win.pagehide(); old.destroyed = true;
        rich.frameContext.currentWindowGlobal = makeGlobal(makeDocument(old.doc.location.href, el => [el('p', {}, 'NEW_MARKER')]));
      } else if (change === 'roundtrip') {
        const url = old.doc.location.href; old.doc.location.href = url + '#changed'; old.doc.location.href = url;
      } else if (change === 'detach') {
        rich.context.children.splice(rich.context.children.indexOf(rich.frameContext), 1);
      } else rich.frameContext.parent = later;
    };
    const result = await page(directory, name, rich.id), answer = result.json.result;
    assert.equal(result.code, 0, `${name} ${change}`);
    assert.ok(!result.stdout.includes('FRAME_MARKER') && !result.stdout.includes('NESTED_MARKER') && !result.stdout.includes('NEW_MARKER'));
    assert.deepEqual(answer.frames.map(row => [row.frame, row.parent, row.document]),
      [[1, 0, 'd' + later.currentWindowGlobal.innerWindowId], [2, 1, 'd' + leaf.currentWindowGlobal.innerWindowId]]);
    assert.equal(answer.skippedFrames.changed, 2, 'earlier frame and queued descendant counted once each');
    assert.equal(answer.document, 'd' + rich.global.innerWindowId);
    assert.ok(answer.text.includes('VISIBLE_MARKER') && answer.frames[0].text.includes('LATER_MARKER'));
    if (name === 'snapshot') {
      for (const row of answer.elements) assert.deepEqual(await ref(rich, answer.snapshot, row.ref),
        { ok: true, frame: row.frame, document: row.frame ? answer.frames[row.frame - 1].document : answer.document });
      await turn(); await turn();
      assert.equal(old.child.controlSnapshots.size, 0);
      assert.ok([...BesidePages.controlSnapshots.get(answer.snapshot).docs].every(doc => doc.global !== old));
    }
    assert.ok(bytes(answer) <= PAGE_LIMITS.bytes);
  }
});

test('the reply-writing step revalidates all frames and top URL lifetimes; watches release on failure, text completion and eviction', async t => {
  await system(t);
  for (const snapshot of [false, true]) for (const framed of [false, true]) {
    const rich = richTab(makeWindow(), 'https://site.test/page');
    const finish = await BesideControl.readPage({ tab: rich.id }, snapshot);
    const context = framed ? rich.frameContext : rich.context;
    const url = context.currentWindowGlobal.doc.location.href;
    context.webProgress.notify(url + '#middle'); context.webProgress.notify(url);
    const result = finish();
    if (!framed) assert.deepEqual(result, { error: 'document_changed' });
    else {
      assert.deepEqual(result.frames, []); assert.equal(result.skippedFrames.changed, 2);
      if (snapshot) {
        for (const row of result.elements) assert.equal((await ref(rich, result.snapshot, row.ref)).ok, true);
        BesidePages.dropControlSnapshot(result.snapshot);
      }
    }
    // Only the child's per-document native listener may remain, never one
    // from a discarded parent read/snapshot. Destroying the actor removes it.
    for (const bc of [rich.context, rich.frameContext, rich.nestedContext]) {
      bc.currentWindowGlobal.child.didDestroy();
      assert.equal(bc.webProgress.listeners.size, 0);
    }
  }
});

test('URL lifetimes are watched during queries and before a queued snapshot starts; ref checks revalidate ancestors after their last await', async t => {
  const { directory } = await system(t);
  for (const snapshot of [false, true]) for (const roundtrip of [false, true]) {
    const rich = richTab(makeWindow(), 'https://site.test/page#start');
    rich.frameContext.currentWindowGlobal.hold = message => {
      if (message !== 'Beside:ControlRead') return;
      const progress = rich.context.webProgress, url = rich.global.doc.location.href;
      if (roundtrip) progress.notify(url + '-middle');
      progress.notify(url);
    };
    const finish = await BesideControl.readPage({ tab: rich.id }, snapshot), result = finish();
    if (roundtrip) assert.deepEqual(result, { error: 'document_changed' });
    else assert.equal(result.document, 'd' + rich.global.innerWindowId);
  }
  const rich = richTab(makeWindow(), 'https://site.test/queued');
  let resume;
  BesidePages.controlQueues.set(rich.id, new Promise(resolve => { resume = resolve; }));
  const queued = BesideControl.readPage({ tab: rich.id }, true);
  rich.context.webProgress.notify('https://site.test/intermediate'); rich.context.webProgress.notify('https://site.test/queued');
  resume();
  assert.deepEqual((await queued)(), { error: 'document_changed' });
  assert.equal(rich.global.queries.length, 0);
  for (const framed of [false, true]) {
    const changing = richTab(makeWindow(), 'https://site.test/reply');
    const child = (framed ? changing.frameContext.currentWindowGlobal : changing.global).child;
    const read = child.controlRead.bind(child);
    // A content reply reports B before the parent receives location IPC.
    child.controlRead = data => ({ ...read(data), url: 'https://changed.test/' });
    const result = (await BesideControl.readPage({ tab: changing.id }, true))();
    if (!framed) assert.deepEqual(result, { error: 'document_changed' });
    else { assert.deepEqual(result.frames, []); assert.equal(result.skippedFrames.changed, 1); }
  }
  const shot = (await page(directory, 'snapshot', rich.id)).json.result;
  // Parent context changes after its own ControlCheck succeeded, while the
  // target frame's check is still pending: the final ancestor check catches it.
  rich.frameContext.currentWindowGlobal.hold = message => {
    if (message === 'Beside:ControlCheck') rich.frameContext.parent = null;
  };
  assert.deepEqual(await ref(rich, shot.snapshot, shot.elements.find(row => row.name === 'Frame button').ref), { error: 'frame_changed' });
});

test('page text and page snapshot read the named tab\'s rendered DOM through the CLI: visible text, open shadow roots, visible HTTP(S) frames of any origin; never values, passwords, hidden content, scripts or closed shadow roots; nothing on the page changes', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const other = addTab(win, makeDocument('https://other.test/', el => [el('p', {}, 'OTHER_TAB_MARKER')]), { select: true });
  const rich = richTab(win, 'https://site.test/page');
  const docs = [rich.global.doc, rich.frameContext.currentWindowGlobal.doc, rich.nestedContext.currentWindowGlobal.doc];

  const text = await page(directory, 'text', rich.id);
  assert.equal(text.code, 0, text.stderr);
  const read = text.json.result;
  assert.deepEqual([read.tab, read.document, read.url, read.title, read.loading], [rich.id, 'd' + rich.global.innerWindowId, 'https://site.test/page', 'Fixture', false]);
  // One line per text node, whitespace collapsed; the open shadow root's text where its host is.
  // A disabled button's label is text on the page (only the control is not listed).
  assert.deepEqual(read.text.split('\n').filter(Boolean), ['Rich fixture', 'VISIBLE_MARKER with spaces', 'Your name', 'Disabled button', 'Next page', 'Apply', 'SHADOW_VISIBLE_MARKER', 'Shadow button']);
  assert.deepEqual(read.frames.map(item => [item.frame, item.parent, item.url, item.document, item.text]), [
    [1, 0, 'https://frames.test/frame', 'd' + rich.frameContext.currentWindowGlobal.innerWindowId, 'FRAME_MARKER\nFrame button\n'],
    [2, 1, 'https://inner.test/nested', 'd' + rich.nestedContext.currentWindowGlobal.innerWindowId, 'NESTED_MARKER\n']]);
  // The about:blank frame has no page actor: named, not read. The hidden frame is not even found.
  assert.deepEqual(read.skippedFrames, { limit: 0, notWeb: 1, changed: 0, failed: 0 });
  assert.deepEqual([read.truncated, read.cut, read.textTruncated, 'snapshot' in read, 'elements' in read], [false, [], false, false, false]);
  for (const marker of [...NEVER, 'OTHER_TAB_MARKER']) assert.ok(!text.stdout.includes(marker), marker);

  const snap = await page(directory, 'snapshot', rich.id);
  assert.equal(snap.code, 0, snap.stderr);
  const shot = snap.json.result;
  assert.match(shot.snapshot, SNAPSHOT_ID);
  assert.deepEqual(shot.elements.map(item => [item.frame, item.role, item.type ?? null, item.name]), [
    [0, 'input', 'text', 'Your name'], [0, 'textarea', null, 'Notes'], [0, 'select', null, 'Choice'], [0, 'a', null, 'Next page'], [0, 'button', null, 'Apply'],
    [0, 'button', null, 'Shadow button'], [1, 'input', null, 'Frame field'], [1, 'button', null, 'Frame button']]);
  assert.deepEqual(shot.elements[2].options, [{ value: 'a', label: 'Alpha', disabled: false }, { value: 'b', label: 'Beta', disabled: true }]);
  assert.ok(shot.elements.every(item => ELEMENT_REF.test(item.ref)) && new Set(shot.elements.map(item => item.ref)).size === 8);
  assert.equal(shot.text, read.text); assert.deepEqual(shot.frames, read.frames);
  for (const marker of [...NEVER, 'OTHER_TAB_MARKER']) assert.ok(!snap.stdout.includes(marker), marker);
  // Every ref names its element; the page's own ids for them never leave the app.
  for (const item of shot.elements) assert.deepEqual(await ref(rich, shot.snapshot, item.ref), { ok: true, frame: item.frame, document: item.frame ? shot.frames[item.frame - 1].document : shot.document });
  for (const row of rich.global.child.controlSnapshots.get(shot.snapshot).elements.keys()) assert.ok(!snap.stdout.includes(row));

  // Nothing was read of what fields hold, nothing scrolled, focused, clicked or dispatched; the selection stayed.
  assert.deepEqual(docs.flatMap(doc => doc.effects), []);
  assert.equal(win.gBrowser.selectedTab, other.tab);
  // Plain text for a person: the same content, the refs listed.
  const plain = await cli(['page', 'snapshot', rich.id], { directory });
  assert.equal(plain.code, 0); assert.match(plain.stdout, /VISIBLE_MARKER with spaces/); assert.match(plain.stdout, /frame 1 .*https:\/\/frames\.test\/frame/);
  assert.match(plain.stdout, /e[a-f0-9]{16} {2}frame 0 {2}button {2}"Apply"/); assert.match(plain.stdout, /웹 문서 아님 1/);
  for (const marker of NEVER) assert.ok(!plain.stdout.includes(marker), marker);
});

test('a snapshot\'s refs name what they named while the tab shows that document at that URL, never another: reload, a fragment or pushState, the back-forward cache, a frame navigating or removed, an element removed, the tab closed; a move to another window keeps them', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow(), second = makeWindow();
  const rich = richTab(win, 'https://site.test/page');
  const snapshot = async () => (await page(directory, 'snapshot', rich.id)).json.result;
  const button = shot => shot.elements.find(item => item.name === 'Apply').ref;
  const inFrame = shot => shot.elements.find(item => item.name === 'Frame button').ref;

  // A tab moved to another window: Firefox swaps its browser (pagehide with inFrameSwap); same document, same refs.
  let shot = await snapshot();
  win.gBrowser.tabs.splice(win.gBrowser.tabs.indexOf(rich.tab), 1); second.gBrowser.tabs.push(rich.tab); rich.tab.documentGlobal = second;
  rich.global.win.pagehide({ inFrameSwap: true });
  // An untrusted pagehide (a page's own dispatch) changes nothing either.
  rich.global.win.pagehide({ isTrusted: false });
  assert.equal((await ref(rich, shot.snapshot, button(shot))).ok, true);
  assert.equal((await ref(rich, shot.snapshot, inFrame(shot))).ok, true);
  assert.equal((await page(directory, 'text', rich.id)).json.result.document, shot.document);

  // An element removed from its document: that ref only.
  const applyNode = rich.global.doc.getElementById('apply');
  applyNode.remove();
  assert.deepEqual(await ref(rich, shot.snapshot, button(shot)), { error: 'element_gone' });
  assert.equal((await ref(rich, shot.snapshot, inFrame(shot))).ok, true);
  rich.global.doc.body.append(applyNode);
  assert.equal((await ref(rich, shot.snapshot, button(shot))).ok, true, 'the same element back in its document');

  // The frame navigates (the same URL again: a new document in it): its refs go, the tab's stay.
  const frameGlobal = rich.frameContext.currentWindowGlobal;
  frameGlobal.win.pagehide(); frameGlobal.destroyed = true;
  rich.frameContext.currentWindowGlobal = makeGlobal(makeDocument('https://frames.test/frame', el => [el('button', {}, 'Frame button')]));
  assert.deepEqual(await ref(rich, shot.snapshot, inFrame(shot)), { error: 'frame_changed' });
  assert.equal((await ref(rich, shot.snapshot, button(shot))).ok, true);
  // The frame element removed: its browsing context no longer where it was.
  shot = await snapshot();
  const iframe = rich.global.doc.getElementById('frame');
  iframe.remove();
  assert.deepEqual(await ref(rich, shot.snapshot, inFrame(shot)), { error: 'frame_changed' });
  rich.global.doc.body.append(iframe);

  // A fragment or pushState: the same document at another URL ends it.
  shot = await snapshot();
  rich.global.doc.location.href = 'https://site.test/page#part';
  assert.deepEqual(await ref(rich, shot.snapshot, button(shot)), { error: 'document_changed' });
  assert.equal((await page(directory, 'snapshot', rich.id)).json.result.url, 'https://site.test/page#part');
  rich.global.doc.location.href = 'https://site.test/page';

  // A reload of the same URL: a new document; the old snapshot names nothing in it.
  shot = await snapshot();
  const reloaded = richPage('https://site.test/page');
  navigate(rich, reloaded);
  assert.deepEqual(await ref(rich, shot.snapshot, button(shot)), { error: 'document_changed' });
  const fresh = await snapshot();
  assert.notEqual(fresh.document, shot.document); assert.equal((await ref(rich, fresh.snapshot, button(fresh))).ok, true);
  assert.deepEqual(await ref(rich, fresh.snapshot, button(shot)), { error: 'ref_unknown' });
  assert.deepEqual(await ref(rich, shot.snapshot, button(fresh)), { error: 'snapshot_unknown' });

  // Into the back-forward cache and back: the same document (same id) again, but its snapshots are gone.
  // Asked while away: another document is shown, and the snapshot goes.
  const away = await snapshot();
  let cached = navigate(rich, makeDocument('https://site.test/elsewhere', el => [el('p', {}, 'Elsewhere')]), { keep: true });
  assert.deepEqual(await ref(rich, away.snapshot, button(away)), { error: 'document_changed' });
  restore(rich, cached);
  assert.deepEqual(await ref(rich, away.snapshot, button(away)), { error: 'snapshot_unknown' });
  // Not asked until it is back: the tab shows that document at that URL again, and still it names nothing.
  const back = await snapshot();
  cached = navigate(rich, makeDocument('https://site.test/elsewhere', el => [el('p', {}, 'Elsewhere')]), { keep: true });
  restore(rich, cached);
  assert.equal((await page(directory, 'text', rich.id)).json.result.document, back.document);
  assert.deepEqual(await ref(rich, back.snapshot, button(back)), { error: 'document_changed' });
  assert.equal(cached.child.controlSnapshots.size, 0);

  // Another tab's snapshot is not this tab's; the tab closed names nothing.
  const otherTab = addTab(win, makeDocument('https://other.test/', el => [el('button', {}, 'Other')]));
  const otherShot = (await page(directory, 'snapshot', otherTab.id)).json.result;
  assert.deepEqual(await ref(rich, otherShot.snapshot, otherShot.elements[0].ref), { error: 'snapshot_unknown' });
  shot = await snapshot();
  rich.tab.closing = true;
  assert.deepEqual(await ref(rich, shot.snapshot, button(shot)), { error: 'tab_not_found', tab: rich.id });
  const gone = await page(directory, 'text', rich.id);
  assert.deepEqual([gone.code, gone.json.error.code, gone.json.error.details.tab], [6, 'stale_reference', rich.id]);
});

test('the CLI\'s snapshots and the AI\'s element references never touch each other: neither reads, replaces, spends nor clears the other\'s', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const rich = richTab(win, 'https://site.test/page');
  const child = rich.global.child;
  // The AI's snapshot of the same document (read_task_tab's message): its refs in its own map.
  const ai = await child.receiveMessage({ name: 'Beside:Snapshot' });
  const aiRefs = [...child.refs.keys()], aiFrames = [...child.frameRefs.keys()];
  assert.ok(aiRefs.length > 0 && aiFrames.length > 0);
  const shot = (await page(directory, 'snapshot', rich.id)).json.result;
  assert.deepEqual([[...child.refs.keys()], [...child.frameRefs.keys()]], [aiRefs, aiFrames], 'a CLI snapshot leaves the AI\'s refs as they were');
  assert.equal(child.snapshotURL, 'https://site.test/page');
  // An AI ref is not a CLI ref, nor a CLI ref an AI ref (the child's act looks only at the AI's).
  assert.deepEqual(await ref(rich, shot.snapshot, ai.elements[0].ref), { error: 'ref_unknown' });
  await assert.rejects(child.receiveMessage({ name: 'Beside:Act', data: { action: 'click_task_element', ref: shot.elements[0].ref } }), /Stale/);
  const own = [...child.controlSnapshots.get(shot.snapshot).elements.keys()][0];
  await assert.rejects(child.receiveMessage({ name: 'Beside:Act', data: { action: 'click_task_element', ref: own } }), /Stale/);
  // The AI's next snapshot replaces only its own refs.
  await child.receiveMessage({ name: 'Beside:Snapshot' });
  assert.ok([...child.refs.keys()].every(key => !aiRefs.includes(key)));
  for (const item of shot.elements) assert.equal((await ref(rich, shot.snapshot, item.ref)).ok, true);
  // The AI's read through BesidePages (a task's tab) after the CLI's: its snapshot map is its own.
  const id = 'task-' + randomUUID();
  BesidePages.tasks.set(id, { win, tabs: new Map([['owned', rich.tab]]), label: 'AI 작업 1', userContextId: 0 });
  rich.browser.webProgress.isLoadingDocument = false;
  const aiPage = await BesidePages.taskOperation('read_task_tab', id, { tab: 'owned' });
  assert.ok(aiPage.elements.length > 0 && BesidePages.snapshots.get(rich.tab).refs.size > 0);
  assert.ok(!BesidePages.snapshots.get(rich.tab).refs.has(shot.elements[0].ref));
  for (const item of shot.elements) assert.equal((await ref(rich, shot.snapshot, item.ref)).ok, true);
  // A CLI ref given to the AI's tool is a stale element there; nothing is clicked.
  await assert.rejects(BesidePages.taskOperation('click_task_element', id, { tab: 'owned', ref: shot.elements[0].ref }), /Stale/);
  // The CLI reads an AI task's tab without joining or changing the task.
  const listed = await page(directory, 'text', rich.id);
  assert.equal(listed.code, 0); assert.deepEqual([...BesidePages.tasks.get(id).tabs.keys()], ['owned']);
  BesidePages.tasks.delete(id);
});

test('a read never mixes two documents: the tab navigating or closing while it is read is stale; a frame navigating or removed meanwhile is left out; a page that does not answer ends the read', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  // The top document changes while its frame is read: no result.
  let rich = richTab(win, 'https://site.test/one');
  rich.frameContext.currentWindowGlobal.hold = async () => { navigate(rich, richPage('https://site.test/two')); };
  let result = await page(directory, 'text', rich.id);
  assert.deepEqual([result.code, result.json.error.code, result.json.error.details.reason], [6, 'stale_reference', 'document_changed']);
  assert.ok(!result.stdout.includes('VISIBLE_MARKER'));
  // The same for a snapshot; what it had asked the documents to keep is forgotten.
  rich = richTab(win, 'https://site.test/three');
  const topChild = rich.global.child;
  rich.frameContext.currentWindowGlobal.hold = async () => { rich.browser.webProgress.isLoadingDocument = true; navigate(rich, richPage('https://site.test/four'), { keep: true }); };
  result = await page(directory, 'snapshot', rich.id);
  assert.equal(result.json.error.details.reason, 'document_changed');
  await turn(); await turn();
  assert.equal(topChild.controlSnapshots.size, 0); assert.equal(BesidePages.controlSnapshots.size, 0);
  // The tab closing while it is read.
  rich = richTab(win, 'https://site.test/five');
  rich.global.hold = async () => { rich.tab.closing = true; };
  result = await page(directory, 'snapshot', rich.id);
  assert.equal(result.json.error.details.reason, 'document_changed');
  // A frame navigating while it is read: left out, the rest answered.
  rich = richTab(win, 'https://site.test/six');
  const frameContext = rich.frameContext;
  frameContext.currentWindowGlobal.hold = async () => {
    const old = frameContext.currentWindowGlobal; old.destroyed = true;
    frameContext.currentWindowGlobal = makeGlobal(makeDocument('https://frames.test/other', el => [el('p', {}, 'OTHER_FRAME_MARKER')]));
  };
  result = await page(directory, 'snapshot', rich.id);
  assert.equal(result.code, 0);
  assert.deepEqual([result.json.result.frames, result.json.result.skippedFrames.changed], [[], 1]);
  assert.ok(!result.stdout.includes('FRAME_MARKER') && !result.stdout.includes('OTHER_FRAME_MARKER') && !result.stdout.includes('NESTED_MARKER'));
  assert.ok(result.json.result.elements.every(item => item.frame === 0));
  // A frame removed from its document while read (its context detached).
  rich = richTab(win, 'https://site.test/seven');
  const removed = rich.frameContext;
  removed.currentWindowGlobal.hold = async () => { rich.context.children.splice(rich.context.children.indexOf(removed), 1); removed.parent = null; rich.global.doc.getElementById('frame').remove(); };
  result = await page(directory, 'text', rich.id);
  assert.deepEqual([result.code, result.json.result.frames.length, result.json.result.skippedFrames.changed], [0, 0, 1]);
  // A frame whose answer comes too late: the frames read end there (cut time).
  timers.scale = 100;
  rich = richTab(win, 'https://site.test/eight');
  rich.frameContext.currentWindowGlobal.hold = () => new Promise(() => {});
  result = await page(directory, 'text', rich.id);
  assert.equal(result.code, 0);
  assert.deepEqual([result.json.result.frames.length, result.json.result.skippedFrames.failed, result.json.result.cut, result.json.result.truncated], [0, 1, ['time'], true]);
  // The tab's own document not answering: browser_unavailable (page_unresponsive), nothing else.
  rich = richTab(win, 'https://site.test/nine');
  rich.global.hold = () => new Promise(() => {});
  result = await page(directory, 'snapshot', rich.id);
  assert.deepEqual([result.code, result.json.error.code, result.json.error.details.reason], [7, 'browser_unavailable', 'page_unresponsive']);
  timers.scale = 1;
  // A page loading a next document reads the one it shows, and says it loads.
  rich = richTab(win, 'https://site.test/ten');
  rich.browser.webProgress.isLoadingDocument = true;
  assert.equal((await page(directory, 'text', rich.id)).json.result.loading, true);
});

test('a tab not loaded is refused and not loaded; a page that is not a web document is refused with its kind; unknown tabs are stale', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const lazy = addTab(win, makeDocument('https://lazy.test/', el => [el('p', {}, 'LAZY_MARKER')]), { lazy: true });
  for (const name of ['text', 'snapshot']) {
    const result = await page(directory, name, lazy.id);
    assert.deepEqual([result.code, result.json.error.code, result.json.error.details.reason], [7, 'refused', 'not_loaded']);
  }
  assert.deepEqual(lazy.tab.reads, [], 'nothing of a lazy tab\'s browser was read');
  // Waiting for session restore (inserted, still pending): not loaded either.
  const restoring = addTab(win, makeDocument('https://restoring.test/'));
  restoring.tab.attributes.add('pending');
  assert.equal((await page(directory, 'text', restoring.id)).json.error.details.reason, 'not_loaded');
  const kinds = [
    ['about:blank', makeDocument('about:blank'), 'not_implemented', 'blank'],
    ['about:preferences', makeDocument('about:preferences'), 'unsupported', 'internal'],
    ['file:', makeDocument('file:///Users/someone/page.html'), 'not_implemented', 'file'],
    ['data:', makeDocument('data:text/html,<p>x</p>'), 'not_implemented', 'other'],
    ['pdf', makeDocument('https://docs.test/file.pdf', el => [el('p', {}, 'PDF_VIEWER_MARKER')], { principal: 'resource' }), 'not_implemented', 'pdf'],
  ];
  for (const [label, doc, code, kind] of kinds) {
    const tab = addTab(win, doc);
    const result = await page(directory, 'text', tab.id);
    assert.deepEqual([result.json.error.code, result.json.error.details], [code, { reason: 'page_kind', page: kind }], label);
    assert.equal(result.code, 5, label);
    assert.ok(!result.stdout.includes('PDF_VIEWER_MARKER'));
  }
  // Firefox's error page for a load: its document is not the site's.
  const failed = addTab(win, makeDocument('https://down.test/'));
  Object.defineProperty(failed.browser, 'documentURI', { get: () => ({ spec: 'about:neterror?e=connectionFailure' }) });
  assert.deepEqual((await page(directory, 'text', failed.id)).json.error.details, { reason: 'page_kind', page: 'error' });
  // A web URL whose document the actor does not take, or without a body.
  const noBody = addTab(win, makeDocument('https://xml.test/feed', () => [], { body: false }));
  assert.deepEqual((await page(directory, 'snapshot', noBody.id)).json.error.details, { reason: 'page_kind', page: 'other' });
  const unknown = await page(directory, 'text', 't' + 'f'.repeat(16));
  assert.deepEqual([unknown.code, unknown.json.error.code], [6, 'stale_reference']);
  const malformed = await cli(['page', 'text', 'tab-1', '--json'], { directory });
  assert.equal(malformed.code, 2);
  const missing = await cli(['page', 'snapshot', '--json'], { directory });
  assert.equal(missing.code, 2);
});

test('every answer stays within its byte bound, escapes and multi-byte text counted; what does not fit is cut in read order and said; every ref answered is kept with its snapshot', { timeout: 120000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  // Text that JSON escapes or encodes long: quotes, backslashes, controls, CJK, emoji, a lone surrogate.
  const awkward = '"\\\u0001\u001f한글テキスト😀\ud800 ' + 'ü'.repeat(40);
  const heavy = makeDocument('https://heavy.test/', el => {
    const nodes = [];
    for (let n = 0; n < 2500; n++) nodes.push(el('p', {}, awkward + ' ' + n));
    for (let n = 0; n < 300; n++) nodes.push(el('button', { 'aria-label': '버튼 '.repeat(80) + n }, 'x'));
    const select = el('select', { 'aria-label': 'Many' });
    for (let n = 0; n < 150; n++) select.append(el('option', { value: 'v'.repeat(1500) + n }, '선택 ' + n));
    nodes.push(select);
    return nodes;
  });
  const tab = addTab(win, heavy);
  for (let n = 0; n < 20; n++) {
    const iframe = heavy.body.append(new Element(heavy, 'iframe')).childNodes.at(-1);
    frame(tab.context, iframe, makeDocument(`https://f${n}.test/`, el => [el('p', {}, 'FRAME ' + n + ' ' + '글'.repeat(3000))]));
  }
  const text = await page(directory, 'text', tab.id);
  const snap = await page(directory, 'snapshot', tab.id);
  for (const [label, result] of [['text', text], ['snapshot', snap]]) {
    assert.equal(result.code, 0, label);
    const answer = result.json.result;
    const { instanceId, ...fromParent } = answer;
    assert.ok(bytes(fromParent) <= PAGE_LIMITS.bytes, `${label}: ${bytes(fromParent)} bytes`);
    assert.ok(Buffer.byteLength(result.stdout) <= PAGE_LIMITS.bytes + 256, label);
    assert.equal(answer.truncated, true); assert.ok(answer.cut.includes('bytes') || answer.cut.includes('text'), label);
    assert.ok(answer.text.length <= PAGE_LIMITS.text);
    assert.ok(answer.frames.length + answer.skippedFrames.limit + answer.skippedFrames.failed >= 1, label);
    assert.ok(answer.frames.length <= PAGE_LIMITS.frames);
  }
  const shot = snap.json.result;
  // The frames past the frame bound (20 found, 16 read) are counted, never answered.
  assert.deepEqual([shot.frames.length, shot.skippedFrames.limit, text.json.result.skippedFrames.limit], [PAGE_LIMITS.frames, 4, 4]);
  assert.ok(shot.cut.includes('frames') && shot.cut.includes('bytes'));
  // Elements up to where the bytes end (the select after 300 long buttons did not fit), in document order.
  assert.ok(shot.elements.length > 0 && shot.elements.every(item => item.role === 'button'));
  // A select's options: 100 of 150, values cut at 1000 characters, said.
  const one = addTab(win, makeDocument('https://select.test/', el => {
    const select = el('select', { 'aria-label': 'Many' });
    for (let n = 0; n < 150; n++) select.append(el('option', { value: 'v'.repeat(1500) + n }, '선택 ' + n));
    return [select];
  }));
  const options = (await page(directory, 'snapshot', one.id)).json.result;
  assert.deepEqual([options.elements[0].options.length, options.elements[0].optionsTruncated, options.elements[0].options[0].value.length, options.cut], [PAGE_LIMITS.options, true, PAGE_LIMITS.optionValue, ['options']]);
  // No ref of the answer is lost to a bound: every one names its element.
  for (const item of shot.elements) assert.equal((await ref(tab, shot.snapshot, item.ref)).ok, true);
  // Text alone over the bound: cut where it fits, inside the last character never.
  const long = addTab(win, makeDocument('https://long.test/', el => Array.from({ length: 400 }, (_, n) => el('p', {}, '😀'.repeat(400) + n))));
  const longText = (await page(directory, 'text', long.id)).json.result;
  assert.ok(longText.textTruncated && longText.cut.includes('text'));
  assert.ok(!/[\ud800-\udbff]$/.test(longText.text));
  assert.equal(longText.text.length, PAGE_LIMITS.text - (PAGE_LIMITS.text % 2 ? 1 : 0));
  // The byte counting the bound rests on is exactly JSON.stringify's, in the page actor and in the parent.
  for (const value of [awkward, '  ', '\udc00x\ud83d', 'plain', '"'.repeat(5), '\n\t\b\f\r', '\u0000\u0001\u001f', '\u007f\u0080߿ࠀ￿']) {
    for (const [count, fit] of [[jsonBytes, fitText], [parentBytes, parentFit]]) {
      assert.equal(count(value) + 2, bytes(value), JSON.stringify(value));
      for (let limit = 0; limit < 30; limit++) assert.ok(count(fit(value, value.length, limit)) <= limit);
    }
  }
});

test('a content process does not choose the size of the answer: documents that ignore their bounds are cut by the parent, counted exactly, in read order, and every ref answered is kept', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const loud = (url, n) => makeDocument(url, el => [
    ...Array.from({ length: 60 }, (_, k) => el('p', {}, '\u0001"' + '한'.repeat(1500) + k)),
    ...Array.from({ length: 80 }, (_, k) => el('button', { 'aria-label': '\u0002'.repeat(150) + n + '-' + k }, 'x'))]);
  const tab = addTab(win, loud('https://loud.test/', 0));
  const contexts = [tab.context];
  for (let n = 1; n <= 6; n++) {
    const iframe = tab.global.doc.body.append(new Element(tab.global.doc, 'iframe')).childNodes.at(-1);
    contexts.push(frame(tab.context, iframe, loud(`https://loud${n}.test/`, n)));
  }
  // Each document answers as if its bounds were not there (all its text, all its elements).
  for (const context of contexts) {
    const child = context.currentWindowGlobal.child, read = child.controlRead.bind(child);
    child.controlRead = data => read({ ...data, bytes: Infinity, text: Infinity, elements: Infinity });
  }
  for (const name of ['text', 'snapshot']) {
    const result = await page(directory, name, tab.id);
    assert.equal(result.code, 0, name);
    const { instanceId, ...answer } = result.json.result;
    assert.ok(bytes(answer) <= PAGE_LIMITS.bytes, `${name}: ${bytes(answer)}`);
    assert.ok(bytes(answer) > PAGE_LIMITS.bytes - 8192, `${name}: filled up to near the bound (${bytes(answer)})`);
    assert.ok(answer.cut.includes('bytes'), name);
    // The documents answered are the first ones read; the rest are counted, not answered.
    assert.deepEqual(answer.frames.map(item => item.frame), answer.frames.map((_, n) => n + 1));
    assert.equal(answer.frames.length + answer.skippedFrames.limit, 6, name);
    assert.ok(answer.text.length <= PAGE_LIMITS.text);
    if (name === 'snapshot') {
      assert.ok(answer.elements.length > 0);
      // Elements in read order: the tab's first, then each frame's, none of a frame left out.
      assert.deepEqual(answer.elements.map(item => item.frame), [...answer.elements.map(item => item.frame)].sort((a, b) => a - b));
      assert.ok(answer.elements.every(item => item.frame <= answer.frames.length));
      for (const item of answer.elements) assert.equal((await ref(tab, answer.snapshot, item.ref)).ok, true);
      assert.equal(BesidePages.controlSnapshots.get(answer.snapshot).refs.size, answer.elements.length);
    }
  }
});

test('frames are read breadth first up to the bound, nested ones too; those past it are counted, never read', { timeout: 60000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const tab = addTab(win, makeDocument('https://outer.test/', el => [el('p', {}, 'OUTER'), el('iframe', { id: 'f' })]));
  const middle = makeDocument('https://middle.test/', el => Array.from({ length: 20 }, (_, n) => el('iframe', { id: 'n' + n })));
  const middleContext = frame(tab.context, tab.global.doc.getElementById('f'), middle);
  for (let n = 0; n < 20; n++) frame(middleContext, middle.getElementById('n' + n), makeDocument(`https://leaf${n}.test/`, el => [el('p', {}, 'LEAF ' + n)]));
  const result = (await page(directory, 'text', tab.id)).json.result;
  // One frame, and of its 20 (16 listed by it) the first 15: 16 frames in all.
  assert.deepEqual(result.frames.map(item => [item.frame, item.parent]), [[1, 0], ...Array.from({ length: 15 }, (_, n) => [n + 2, 1])]);
  assert.deepEqual([result.skippedFrames.limit, result.cut], [5, ['frames']]);
  assert.deepEqual(result.frames.slice(1).map(item => item.text), Array.from({ length: 15 }, (_, n) => `LEAF ${n}\n`));
});

test('snapshots are bounded and the newest of each tab are kept: two clients at once each get their own, a request id reads again, the oldest go and name nothing', { timeout: 120000 }, async t => {
  const { directory } = await system(t);
  const win = makeWindow();
  const rich = richTab(win, 'https://site.test/page');
  // Two clients at once: two snapshots, read one after the other, both valid.
  const [left, right] = await Promise.all([page(directory, 'snapshot', rich.id), page(directory, 'snapshot', rich.id)]);
  assert.notEqual(left.json.result.snapshot, right.json.result.snapshot);
  for (const shot of [left.json.result, right.json.result]) for (const item of shot.elements) assert.equal((await ref(rich, shot.snapshot, item.ref)).ok, true);
  // The same request id reads again (a page read is never kept by the app).
  const once = await page(directory, 'snapshot', rich.id, '--request-id', 'page-1');
  const twice = await page(directory, 'snapshot', rich.id, '--request-id', 'page-1');
  assert.notEqual(once.json.result.snapshot, twice.json.result.snapshot);
  // A client that stopped waiting: its read may finish; it is one of the bounded ones.
  const early = await cli(['page', 'snapshot', rich.id, '--timeout', '1ms', '--json'], { directory });
  assert.equal(early.json.error.code, 'wait_timeout');
  await pause(100);
  // The newest PAGE_LIMITS.snapshotsPerTab of a tab stay; older ones name nothing.
  const shots = [];
  for (let n = 0; n < PAGE_LIMITS.snapshotsPerTab + 2; n++) shots.push((await page(directory, 'snapshot', rich.id)).json.result);
  for (const [n, shot] of shots.entries()) {
    const answer = await ref(rich, shot.snapshot, shot.elements[0].ref);
    assert.deepEqual(answer.ok ? 'kept' : answer.error, n >= 2 ? 'kept' : 'snapshot_unknown', String(n));
  }
  assert.equal([...BesidePages.controlSnapshots.values()].filter(item => item.tab === rich.id).length, PAGE_LIMITS.snapshotsPerTab);
  // The documents keep no more than the parent does (released with it).
  await turn(); await turn();
  for (const context of [rich.context, rich.frameContext, rich.nestedContext]) {
    assert.ok(context.currentWindowGlobal.child.controlSnapshots.size <= PAGE_LIMITS.snapshotsPerTab);
    assert.ok(context.webProgress.listeners.size <= PAGE_LIMITS.snapshotsPerTab + 1, 'evicted parent watches removed; one child listener per document');
  }
  // PAGE_LIMITS.snapshots in all, across tabs.
  const tabs = Array.from({ length: 10 }, (_, n) => addTab(win, makeDocument(`https://t${n}.test/`, el => [el('button', {}, 'B' + n)])));
  for (let round = 0; round < 7; round++) for (const tab of tabs) await page(directory, 'snapshot', tab.id);
  assert.equal(BesidePages.controlSnapshots.size, PAGE_LIMITS.snapshots);
  // A document gone takes its snapshots out of the app at the next one.
  const first = tabs[0];
  navigate(first, makeDocument('https://t0.test/next', el => [el('button', {}, 'N')]));
  await page(directory, 'snapshot', tabs[1].id);
  assert.ok([...BesidePages.controlSnapshots.values()].every(item => item.alive()));
});

test('the adapter takes only a page answer that holds together: shape, the tab asked for, the byte bound, frame order, refs once', async () => {
  const base = { tab: 't' + '1'.repeat(16), document: 'd2', url: 'https://x.test/', urlTruncated: false, title: '', loading: false, text: '', textTruncated: false, truncated: false, cut: [],
    frames: [], skippedFrames: { limit: 0, notWeb: 0, changed: 0, failed: 0 }, scope: 's' };
  const frameRow = n => ({ frame: n, parent: n - 1, document: 'd' + (n + 2), url: 'https://f.test/', urlTruncated: false, title: '', text: '', textTruncated: false });
  const element = (n, frameIndex = 0) => ({ ref: 'e' + String(n).repeat(16).slice(0, 16), frame: frameIndex, role: 'button', name: 'B' });
  const answers = [];
  const bridge = { request: async () => answers.shift(), closed: false };
  const control = browserControl(bridge, () => true);
  const read = async (value, snapshot = false) => { answers.push(value); return control.readPage({ tab: base.tab }, snapshot).then(() => 'ok', error => error.code); };
  assert.equal(await read(base), 'ok');
  assert.equal(await read({ ...base, frames: [frameRow(1), frameRow(2)] }), 'ok');
  assert.equal(await read({ ...base, snapshot: 's' + '1'.repeat(16), elements: [element(1), element(2)] }, true), 'ok');
  for (const [label, value, snapshot] of [
    ['another tab', { ...base, tab: 't' + '2'.repeat(16) }],
    ['frames out of order', { ...base, frames: [frameRow(2)] }],
    ['a frame in a later one', { ...base, frames: [frameRow(1), { ...frameRow(2), parent: 2 }] }],
    ['truncated without a cut', { ...base, truncated: true }],
    ['a cut twice', { ...base, truncated: true, cut: ['bytes', 'bytes'] }],
    ['a snapshot without its id', { ...base, elements: [] }, true],
    ['an element of a frame not answered', { ...base, snapshot: 's' + '1'.repeat(16), elements: [element(1, 1)] }, true],
    ['a ref twice', { ...base, snapshot: 's' + '1'.repeat(16), elements: [element(1), element(1)] }, true],
    ['a field it has no place for', { ...base, value: 'x' }],
    ['over the byte bound', { ...base, frames: Array.from({ length: 16 }, (_, n) => ({ ...frameRow(n + 1), text: '"'.repeat(PAGE_LIMITS.text) })) }],
    ['a text read as a snapshot', base, true],
  ]) assert.equal(await read(value, snapshot), 'browser_unavailable', label);
  // Parent refusals keep their meaning.
  answers.push({ error: 'page_not_loaded' });
  await assert.rejects(control.readPage({ tab: base.tab }, false), error => error.code === 'refused' && error.details.reason === 'not_loaded');
  answers.push({ error: 'page_unsupported', page: 'bogus' });
  await assert.rejects(control.readPage({ tab: base.tab }, false), error => error.code === 'not_implemented' && error.details.page === 'other');
  assert.equal(command('page.text').replay, false); assert.equal(command('page.snapshot').replay, false);
  // The bounds the contract publishes are the parent's own.
  assert.deepEqual(Object.fromEntries(['bytes', 'text', 'elements', 'frames', 'options', 'optionValue', 'timeout', 'snapshots'].map(key => [key, PAGE_LIMITS[key]])),
    Object.fromEntries(['bytes', 'text', 'elements', 'frames', 'options', 'optionValue', 'timeout', 'snapshots'].map(key => [key, CONTROL_PAGE[key]])));
  assert.equal(PAGE_LIMITS.snapshotsPerTab, CONTROL_PAGE.perTab);
  assert.equal(command('tabs.list').replay, true);
});
