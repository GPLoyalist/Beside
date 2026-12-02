import { Beside } from 'resource:///modules/Beside.sys.mjs';

export function homeForActor(actor) {
  const bc = actor.browsingContext, browser = bc?.top?.embedderElement;
  const win = browser?.ownerDocument.defaultView;
  if (!win?.gBrowser?.browsers.includes(browser) || bc !== browser.browsingContext ||
      bc.currentWindowGlobal !== actor.manager || !['about:newtab', 'about:home'].includes(actor.manager.documentURI?.spec) ||
      actor.manager.documentPrincipal?.isSystemPrincipal) return null;
  const panel = Beside.panels.get(win);
  return panel ? { win, browser, panel } : null;
}

export class BesideHomeParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    const home = homeForActor(this);
    if (!home) return;
    const { win, browser, panel } = home;
    if (name === 'BesideHome:Ready') {
      panel.homeReady(this);
      return;
    }
    if (name !== 'BesideHome:Request' || browser !== win.gBrowser.selectedBrowser || !data) return;
    if (data.type === 'history') panel.command('history');
    else if (data.type === 'session' && /^[a-f0-9-]{36}$/.test(data.id || '')) panel.command('session', data.id);
    else if (['search', 'ask'].includes(data.type) && typeof data.text === 'string' && data.text.trim() && data.text.length <= 16000) {
      if (data.type === 'ask') panel.command('ask', null, data.text.trim());
      else { win.gURLBar.value = data.text.trim(); win.gURLBar.handleCommand(); }
    }
  }
}
