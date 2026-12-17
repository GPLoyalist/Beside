// Browser chrome owns the workspace. Its conversation is unprivileged content.
import { CustomizableUI } from 'moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs';
import { createNavigation } from 'resource:///modules/BesideNavigation.sys.mjs';
import { BesidePages } from 'resource:///modules/BesidePages.sys.mjs';
import { BesidePasswords } from 'resource:///modules/BesidePasswords.sys.mjs';
import { handleExtensionsUI } from 'resource:///modules/BesideExtensions.sys.mjs';

const panels = new WeakMap();
let initialized = false;
function initialize() {
  if (initialized) return;
  initialized = true;
  ChromeUtils.registerWindowActor('BesideShell', {
    parent: { esModuleURI: 'resource:///modules/BesideShellParent.sys.mjs' },
    child: { esModuleURI: 'resource:///modules/BesideShellChild.sys.mjs', events: {
      DOMContentLoaded: {}, BesideShellRequest: { capture: true, wantUntrusted: true },
    } },
    allFrames: false, includeChrome: false, matches: ['http://127.0.0.1/*'], safeForUntrustedWebProcess: true,
  });
  ChromeUtils.registerWindowActor('BesideHome', {
    parent: { esModuleURI: 'resource:///modules/BesideHomeParent.sys.mjs' },
    child: { esModuleURI: 'resource:///modules/BesideHomeChild.sys.mjs', events: { DOMContentLoaded: {}, BesideHomeRequest: { capture: true, wantUntrusted: true } } },
    allFrames: false, includeChrome: false, matches: ['about:newtab', 'about:home'],
  });
  CustomizableUI.createWidget({ id: 'beside-panel-button', defaultArea: CustomizableUI.AREA_NAVBAR,
    label: 'Beside 대화', tooltiptext: '대화 열기 또는 접기',
    onCommand(event) { const panel = panels.get(event.target.ownerDocument.defaultView); if (panel) { const full = panel.mode === 'full'; panel.setMode('side'); panel.setOpen(full || !panel.open); } },
  });
}

export function panelForActor(actor) {
  const bc = actor.browsingContext, browser = bc?.top?.embedderElement;
  const panel = browser && panels.get(browser.ownerDocument.defaultView);
  if (!panel?.origin || browser !== panel.browser || bc !== browser.browsingContext ||
      bc.currentWindowGlobal !== actor.manager || actor.manager.documentPrincipal?.originNoSuffix !== panel.origin) return null;
  try { if (new URL(actor.manager.documentURI.spec).pathname !== '/') return null; } catch { return null; }
  return panel;
}

export function attachPanel(win) {
  initialize();
  const doc = win.document, tabs = doc.getElementById('tabbrowser-tabbox');
  if (!tabs) throw new Error('Firefox tab container is unavailable');
  doc.documentElement.setAttribute('beside-shell', '');
  const host = doc.querySelector('sidebar-main');
  host?.setAttribute('beside-shell', '');
  if (Services.prefs.getIntPref('beside.uiRevision', 0) < 2) {
    Services.prefs.setBoolPref('sidebar.verticalTabs', true);
    CustomizableUI.addWidgetToArea('sidebar-button', CustomizableUI.AREA_NAVBAR, 0);
    win.SidebarController._state.updateVisibility(true, true);
    Services.prefs.setBoolPref('beside.panel.open', false);
    Services.prefs.setIntPref('beside.uiRevision', 2);
  }
  const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'link');
  style.rel = 'stylesheet'; style.href = 'resource:///modules/BesideChrome.css'; doc.documentElement.append(style);
  const title = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div'); title.id = 'beside-workspace-title';
  const label = doc.createElementNS('http://www.w3.org/1999/xhtml', 'span'); label.id = 'beside-workspace-label'; label.textContent = '새 대화'; title.append(label);
  doc.getElementById('urlbar-container').before(title);
  const order = Math.max(...[...tabs.parentElement.children].map(node => Number(win.getComputedStyle(node).order) || 0)) + 1;
  const splitter = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div'); splitter.id = 'beside-conversation-splitter';
  for (const [name, value] of Object.entries({ role: 'separator', 'aria-label': '대화 패널 너비', 'aria-orientation': 'vertical', 'aria-controls': 'beside-conversation-pane', tabindex: '0' })) splitter.setAttribute(name, value);
  splitter.style.order = order;
  const pane = doc.createXULElement('vbox'); pane.id = 'beside-conversation-pane'; pane.style.order = order + 1;
  const message = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div'); message.id = 'beside-conversation-status';
  message.setAttribute('role', 'status'); message.textContent = 'Beside 대화를 준비하고 있어요…';
  const browser = doc.createXULElement('browser'); browser.id = 'beside-conversation-browser';
  for (const [name, value] of Object.entries({ type: 'content', remote: 'true', remoteType: 'web', flex: '1', disableglobalhistory: 'true' })) browser.setAttribute(name, value);
  browser.hidden = true; pane.append(message, browser); tabs.after(splitter, pane);
  let preferredWidth = Services.prefs.getIntPref('beside.panel.width', 420), actor = null, pending = null, drag = null;
  let alive = true, items = [];
  const homeActors = new Set();
  const publishHome = () => { for (const actor of homeActors) { try { actor.sendAsyncMessage('BesideHome:State', { items: items.slice(0, 3).map(({id,title,preview,updatedAt,parent}) => ({id,title,preview,updatedAt,parent:Boolean(parent)})) }); } catch { homeActors.delete(actor); } } };
  const panel = {
    browser, origin: null, mode: 'side',
    homeReady(actor) { homeActors.add(actor); publishHome(); },
    setMode(mode) {
      panel.mode = mode === 'full' ? 'full' : 'side';
      doc.documentElement.setAttribute('beside-view', panel.open ? panel.mode : 'web');
      splitter.hidden = !panel.open || panel.mode === 'full';
      if (actor) actor.sendAsyncMessage('BesideShell:Command', {type:'mode', mode:panel.mode});
    },
    open: Services.prefs.getBoolPref('beside.panel.open', false),
    resize(width, persist = false) {
      const total = tabs.parentElement.getBoundingClientRect().width;
      const left = doc.getElementById('sidebar-container')?.getBoundingClientRect().width || 0;
      const maximum = Math.max(300, Math.min(800, Math.floor(total - left - 328)));
      const next = Math.max(300, Math.min(maximum, Number.isFinite(width) ? width : 420));
      pane.style.width = `${next}px`;
      splitter.setAttribute('aria-valuemin', '300'); splitter.setAttribute('aria-valuemax', String(maximum));
      splitter.setAttribute('aria-valuenow', String(Math.round(next)));
      if (persist) { preferredWidth = Math.round(next); Services.prefs.setIntPref('beside.panel.width', preferredWidth); }
      return next;
    },
    setOpen(open, persist = true) {
      panel.open = Boolean(open); pane.hidden = !panel.open; panel.setMode(panel.mode);
      const toggle = doc.getElementById('beside-panel-button');
      toggle?.setAttribute('checked', String(panel.open)); toggle?.setAttribute('aria-pressed', String(panel.open));
      toggle?.setAttribute('tooltiptext', panel.open ? '대화 접기' : '대화 열기');
      navigation.setOpen(panel.open);
      if (persist) Services.prefs.setBoolPref('beside.panel.open', panel.open);
      if (panel.open) panel.resize(preferredWidth);
      if (actor) { try { actor.sendAsyncMessage('BesideShell:Command', { type: 'visibility', open: panel.open }); } catch { actor = null; } }
      if (!panel.open && doc.activeElement === browser) toggle?.focus();
    },
    command(type, sessionId, text) {
      if (type === 'show') { panel.setOpen(!panel.open); return; }
      panel.setMode('full'); panel.setOpen(true, false);
      const data = { type, ...(sessionId ? { sessionId } : {}), ...(text ? { text } : {}) };
      if (!actor) { pending = data; return; }
      try { actor.sendAsyncMessage('BesideShell:Command', data); } catch { actor = null; pending = data; }
    },
    send(data) {
      if (!actor) return;
      try { actor.sendAsyncMessage('BesideShell:Command', data); } catch { actor = null; }
    },
    ready(value) {
      actor = value; actor.sendAsyncMessage('BesideShell:Command', { type: 'init', open: panel.open, mode: panel.mode });
      if (pending) { actor.sendAsyncMessage('BesideShell:Command', pending); pending = null; }
    },
    receive(data) {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'hide') panel.setOpen(false);
      else if (data.type === 'expand') { panel.setMode(panel.mode === 'full' ? 'side' : 'full'); panel.setOpen(true, false); }
      else if (data.type === 'browser-settings') { panel.showPage(); win.openPreferences(); }
      else if (data.type === 'passwords') {
        if (data.action === 'open-list') panel.showPage();
        BesidePasswords.request(win, data).then(reply => panel.send({ type: 'passwords', ...reply })).catch(() => panel.send({ type: 'passwords', result: { action: data.action, ok: false } }));
      }
      else if (data.type === 'extensions' && ['list', 'enable', 'disable', 'remove', 'open-manager', 'browse'].includes(data.action)) {
        handleExtensionsUI(win, data).then(reply => panel.send({ type: 'extensions', ...reply }))
          .catch(() => panel.send({ type: 'extensions', action: data.action, ok: false, error: 'unavailable' }));
      }
      else if (data.type === 'tabs' && Number.isSafeInteger(data.nonce)) {
        // @ chooser: tab metadata and opaque references for this window only.
        BesidePages.mentionRequest(win, data).then(reply => panel.send({ type: 'tabs', reply: data.nonce, ...reply }))
          .catch(() => panel.send({ type: 'tabs', reply: data.nonce, error: 'unavailable' }));
      }
      else if (data.type === 'state' && (data.sessionId === null || typeof data.sessionId === 'string' && /^[a-f0-9-]{36}$/.test(data.sessionId))) {
        navigation.setActive(data.sessionId);
        label.textContent = data.view === 'hub' ? '모든 대화' : typeof data.title === 'string' && data.title ? data.title.slice(0,200) : '새 대화';
      }
    },
    // Firefox may reuse the selected empty tab or an already selected page,
    // neither of which emits TabSelect. Explicit page actions must reveal it.
    showPage() {
      panel.setMode('side'); panel.setOpen(false, false);
    },
    connect({ origin, token, context }) {
      panel.origin = origin; browser.hidden = false; message.hidden = true;
      navigation.connect({ origin, token });
      for (const tab of win.gBrowser.browsers) {
        if (['about:newtab', 'about:home'].includes(tab.currentURI.spec)) {
          try { panel.homeReady(tab.browsingContext.currentWindowGlobal.getActor('BesideHome')); } catch {}
        }
      }
      browser.loadURI(Services.io.newURI(`${origin}/#token=${encodeURIComponent(token)}&context=${encodeURIComponent(context)}`), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
    },
    fail() {
      actor = null; browser.hidden = true; message.hidden = false;
      message.textContent = '대화 서비스에 연결하지 못했어요. Beside를 종료한 뒤 다시 열어 주세요.';
    },
  };
  const unlisten = BesidePasswords.listen(state => panel.send({ type: 'passwords', state }));
  const navigation = createNavigation(win, (type, id) => panel.command(type, id), value => { items = value; publishHome(); });
  const selectTab = () => {
    if (panel.mode === 'full') { panel.setMode('side'); panel.setOpen(false, false); }
    const selected = win.gBrowser.selectedBrowser;
    if (['about:newtab', 'about:home'].includes(selected.currentURI.spec)) {
      try { panel.homeReady(selected.browsingContext.currentWindowGlobal.getActor('BesideHome')); } catch {}
    }
  };
  // Task popups are handed straight back; they are not the user choosing a page.
  const tabSelected = event => { if (!BesidePages.quietSelections.has(event.target)) selectTab(); };
  const clickTab = event => { if (event.button === 0 && event.target.closest('tab') && panel.mode === 'full') selectTab(); };
  const addressKey = event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l' && panel.mode === 'full') { panel.setMode('side'); panel.setOpen(false, false); } };
  // An attached tab that navigates, reloads or closes must be picked again.
  const mentionChanged = browser => {
    const stale = BesidePages.invalidateMentions(win, browser);
    if (stale.length) panel.send({ type: 'tabs', stale });
  };
  const tabsProgress = { onLocationChange(browser, webProgress) { if (webProgress?.isTopLevel) mentionChanged(browser); } };
  const tabClosed = event => mentionChanged(event.target.linkedBrowser);
  win.gBrowser.addTabsProgressListener(tabsProgress);
  win.gBrowser.tabContainer.addEventListener('TabClose', tabClosed);
  win.gBrowser.tabContainer.addEventListener('TabSelect', tabSelected);
  win.gBrowser.tabContainer.addEventListener('click', clickTab);
  win.addEventListener('keydown', addressKey, true);
  const observer = new win.ResizeObserver(() => { doc.documentElement.style.setProperty('--beside-sidebar-width', (doc.getElementById('sidebar-container')?.getBoundingClientRect().width || 280) + 'px'); });
  if (host) observer.observe(host);
  panels.set(win, panel); panel.resize(preferredWidth); panel.setOpen(panel.open, false);
  splitter.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    drag = { x: event.clientX, width: pane.getBoundingClientRect().width };
    splitter.setPointerCapture(event.pointerId); event.preventDefault();
  });
  splitter.addEventListener('pointermove', event => { if (drag) panel.resize(drag.width + drag.x - event.clientX); });
  splitter.addEventListener('pointerup', event => {
    if (drag) panel.resize(pane.getBoundingClientRect().width, true);
    drag = null; if (splitter.hasPointerCapture(event.pointerId)) splitter.releasePointerCapture(event.pointerId);
  });
  splitter.addEventListener('lostpointercapture', () => { drag = null; });
  splitter.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    panel.resize(event.key === 'Home' ? 300 : event.key === 'End' ? 800 : pane.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20), true);
    event.preventDefault();
  });
  const resize = () => { if (alive && panel.open) panel.resize(preferredWidth); };
  win.addEventListener('resize', resize);
  win.addEventListener('unload', () => { alive = false; actor = null; unlisten(); navigation.destroy(); observer.disconnect(); homeActors.clear(); win.gBrowser.removeTabsProgressListener(tabsProgress); win.gBrowser.tabContainer.removeEventListener('TabClose', tabClosed); win.gBrowser.tabContainer.removeEventListener('TabSelect', tabSelected); win.gBrowser.tabContainer.removeEventListener('click', clickTab); win.removeEventListener('keydown', addressKey, true); panels.delete(win); win.removeEventListener('resize', resize); }, { once: true });
  return panel;
}
