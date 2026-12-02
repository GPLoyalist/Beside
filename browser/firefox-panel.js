// Executed in Firefox's browser chrome by the development launcher.
// This inserts a real content browser alongside the existing tab browser.
const win = Services.wm.getMostRecentWindow('navigator:browser');
const doc = win.document;
const tabs = doc.getElementById('tabbrowser-tabbox');
if (!tabs) throw new Error('Firefox tab container is unavailable');
if (doc.getElementById('beside-conversation-pane')) throw new Error('Panel already installed');
// Firefox assigns an explicit flex order to its native sidebar/tab containers.
// DOM insertion order alone puts an unstyled child before the page at order 0.
const order = Math.max(...[...tabs.parentElement.children].map(node => Number(win.getComputedStyle(node).order) || 0)) + 1;
const splitter = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
splitter.id = 'beside-conversation-splitter';
splitter.setAttribute('role', 'separator');
splitter.setAttribute('aria-label', '대화 패널 너비');
splitter.setAttribute('aria-orientation', 'vertical');
splitter.setAttribute('tabindex', '0');
splitter.style.cssText = `order:${order};flex:0 0 5px;background:#f3f3f3;border-inline-start:1px solid #e5e5e5;cursor:col-resize;touch-action:none;`;
const pane = doc.createXULElement('vbox');
pane.id = 'beside-conversation-pane';
pane.style.cssText = `order:${order + 1};width:420px;min-width:300px;max-width:800px;flex:0 0 auto;`;
const resize = width => {
  const maximum = Math.max(300, Math.min(800, Math.floor(tabs.parentElement.getBoundingClientRect().width * .7)));
  const next = Math.max(300, Math.min(maximum, width));
  pane.style.width = `${next}px`;
  splitter.setAttribute('aria-valuemin', '300');
  splitter.setAttribute('aria-valuemax', String(maximum));
  splitter.setAttribute('aria-valuenow', String(Math.round(next)));
};
let drag = null;
splitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  drag = { x: event.clientX, width: pane.getBoundingClientRect().width };
  splitter.setPointerCapture(event.pointerId); event.preventDefault();
});
splitter.addEventListener('pointermove', event => { if (drag) resize(drag.width + drag.x - event.clientX); });
splitter.addEventListener('pointerup', event => { drag = null; if (splitter.hasPointerCapture(event.pointerId)) splitter.releasePointerCapture(event.pointerId); });
splitter.addEventListener('lostpointercapture', () => { drag = null; });
splitter.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  resize(event.key === 'Home' ? 300 : event.key === 'End' ? 800 : pane.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20));
  event.preventDefault();
});
win.addEventListener('resize', () => resize(pane.getBoundingClientRect().width));
const browser = doc.createXULElement('browser');
browser.id = 'beside-conversation-browser';
browser.setAttribute('type', 'content');
browser.setAttribute('remote', 'true');
browser.setAttribute('remoteType', 'web');
browser.setAttribute('flex', '1');
browser.setAttribute('disableglobalhistory', 'true');
pane.append(browser);
tabs.after(splitter, pane);
resize(420);
browser.loadURI(Services.io.newURI(arguments[0]), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
return { installed: true, remote: browser.isRemoteBrowser, nativeTabCount: win.gBrowser.tabs.length,
  parent: pane.parentElement.id, sibling: tabs.id };
