// Real compiled shell in a headless, account-free verification profile.
const done = arguments[arguments.length - 1];
const win = Services.wm.getMostRecentWindow('navigator:browser'), doc = win.document;
const { Beside } = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
const { panelForActor } = ChromeUtils.importESModule('resource:///modules/BesidePanel.sys.mjs');
const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
const panel = Beside.panels.get(win), browser = panel.browser;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async check => { const end = Date.now() + 8000; while (!await check()) { if (Date.now() > end) throw new Error('Shell state timeout'); await pause(50); } };
const content = (target, body) => new Promise((resolve, reject) => {
  const manager = target.messageManager, topic = 'Beside:ShellCheck:' + Services.uuid.generateUUID().toString();
  const timer = setTimeout(() => { manager.removeMessageListener(topic, listener); reject(new Error('Shell content probe timed out')); }, 5000);
  const listener = message => { clearTimeout(timer); manager.removeMessageListener(topic, listener); if (message.data?.error) reject(new Error(message.data.error)); else resolve(message.data); };
  manager.addMessageListener(topic, listener);
  manager.loadFrameScript('data:application/javascript;charset=utf-8,' + encodeURIComponent(`(() => {
    const doc=content.document;
    try { sendAsyncMessage(${JSON.stringify(topic)}, (()=>{${body}})()); }
    catch(error) { sendAsyncMessage(${JSON.stringify(topic)}, {error:String(error)}); }
  })();`), false);
});
let other = null, hostile = null, phase = 'ready';
(async () => {
  await until(async () => (await content(browser, 'return {ready:!doc.getElementById("panel-hide").hidden};')).ready);
  phase = 'navigation-ready';
  await until(() => doc.querySelectorAll('.beside-chat-row').length >= 2 && !!doc.getElementById('beside-navigation').assignedSlot);
  const nativeTabs = Services.prefs.getBoolPref('sidebar.verticalTabs') && !!doc.getElementById('tabbrowser-tabs') && !!doc.getElementById('beside-panel-button');
  phase = 'select';
  const row = [...doc.querySelectorAll('.beside-chat-row')].find(node => node.textContent === 'UI 검사 · 표와 코드');
  row.click();
  await until(async () => (await content(browser, 'return {title:doc.getElementById("chat-title").textContent};')).title === 'UI 검사 · 표와 코드');
  await until(() => row.getAttribute('aria-current') === 'true');
  const global = browser.browsingContext.currentWindowGlobal;
  const ownedActor = !!panelForActor(global.getActor('BesideShell'));
  phase = 'hide';
  await content(browser, 'doc.getElementById("prompt").value="접어도 남는 초안"; doc.getElementById("panel-hide").click(); return true;');
  await until(() => !panel.open && doc.getElementById('beside-conversation-pane').hidden);
  const hiddenPref = Services.prefs.getBoolPref('beside.panel.open') === false;
  doc.getElementById('beside-open-chat').click();
  await until(() => panel.open);
  const restored = await content(browser, 'return {draft:doc.getElementById("prompt").value,title:doc.getElementById("chat-title").textContent};');
  const sameDocument = browser.browsingContext.currentWindowGlobal === global;
  panel.setMode('side');
  doc.getElementById('beside-panel-button').doCommand();
  await until(() => !panel.open);
  doc.getElementById('beside-panel-button').doCommand();
  await until(() => panel.open);
  phase = 'navigation';
  doc.getElementById('beside-settings').click();
  await until(async () => (await content(browser, 'return doc.getElementById("settings-dialog").open;')) === true);
  await content(browser, 'doc.querySelector(\'[data-close="settings-dialog"]\').click(); return true;');
  doc.getElementById('beside-history-all').click();
  await until(async () => (await content(browser, 'return !doc.getElementById("conversation-hub").hidden;')) === true);
  await content(browser, 'doc.getElementById("new").click(); return true;');
  doc.getElementById('beside-new-chat').click();
  await until(async () => (await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && doc.getElementById("prompt").value === "";')) === true);
  row.click();
  await until(async () => (await content(browser, 'return doc.getElementById("prompt").value;')) === '접어도 남는 초안');
  phase = 'width';
  panel.setMode('side'); panel.resize(420, true);
  const splitter = doc.getElementById('beside-conversation-splitter');
  splitter.dispatchEvent(new win.KeyboardEvent('keydown', {key:'ArrowLeft',bubbles:true}));
  const widthSaved = Services.prefs.getIntPref('beside.panel.width') === 440;
  phase = 'foreign-tab';
  hostile = win.gBrowser.addTab(panel.origin + '/', {triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal(),inBackground:true,skipAnimation:true});
  await until(() => hostile.linkedBrowser.currentURI.spec === panel.origin + '/' && !hostile.linkedBrowser.webProgress.isLoadingDocument);
  const foreign = hostile.linkedBrowser.browsingContext.currentWindowGlobal.getActor('BesideShell');
  const foreignRejected = panelForActor(foreign) === null;
  await content(hostile.linkedBrowser, 'content.dispatchEvent(new content.CustomEvent("BesideShellRequest",{detail:JSON.stringify({type:"hide"})})); return true;');
  await pause(150);
  const foreignNoEffect = panel.open;
  win.gBrowser.removeTab(hostile); hostile = null;
  phase = 'new-window';
  panel.setOpen(false);
  other = win.OpenBrowserWindow();
  await until(() => other.gBrowserInit?.delayedStartupFinished && Beside.panels.has(other));
  const second = Beside.panels.get(other);
  const persisted = second.open === false && parseInt(other.document.getElementById('beside-conversation-pane').style.width) === 440;
  other.close(); await until(() => other.closed); other = null;
  panel.setOpen(true); panel.resize(420, true);
  await content(browser, 'doc.getElementById("prompt").value=""; return true;');
  const checks = { nativeTabs, ownedActor, hiddenPref, sameDocument, widthSaved, foreignRejected, foreignNoEffect, persisted,
    draftRestored: restored.draft === '접어도 남는 초안', sessionRestored: restored.title === 'UI 검사 · 표와 코드' };
  done({ ok:Object.values(checks).every(Boolean), checks });
})().catch(error => {
  if (hostile?.isConnected) win.gBrowser.removeTab(hostile);
  if (other && !other.closed) other.close();
  panel?.setOpen(true);
  let ownership = null;
  let actorDetails = null;
  try {
    const actor = browser.browsingContext.currentWindowGlobal.getActor('BesideShell'), bc = actor.browsingContext;
    ownership = !!panelForActor(actor);
    actorDetails = {hasContext:!!bc,embedder:bc?.top?.embedderElement === browser,
      hasOwner:!!browser.ownerGlobal,ownerWindow:browser.ownerGlobal === win,documentWindow:browser.ownerDocument.defaultView === win,
      sameContext:bc === browser.browsingContext,sameGlobal:bc?.currentWindowGlobal === actor.manager,
      sameOrigin:actor.manager.documentPrincipal?.originNoSuffix === panel.origin,
      path:new URL(actor.manager.documentURI.spec).pathname};
  } catch (error) { actorDetails = String(error); }
  done({ok:false,phase,error:String(error),ownership,navRows:doc.querySelectorAll('.beside-chat-row').length,
    navSlot:!!doc.getElementById('beside-navigation')?.assignedSlot,
    navUnavailable:doc.getElementById('beside-navigation')?.dataset.unavailable,
    verticalTabs:Services.prefs.getBoolPref('sidebar.verticalTabs'),actorDetails});
});
