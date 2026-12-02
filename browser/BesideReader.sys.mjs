// Same AboutReader actor/message as Firefox's reader button; never selects a tab.
export async function handleReader(control, args) {
  let sent = false;
  try {
    if (!args || Object.keys(args).some(k => !['tab','action','deadline'].includes(k)) ||
        !['status','on','off','toggle'].includes(args.action ?? 'status') || !Number.isSafeInteger(args.deadline)) return { error: 'invalid_params' };
    const found = control.findTab(args.tab);
    if (!found) return { error: 'tab_not_found' };
    const { win, tab } = found, browser = tab.linkedBrowser;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return { error: 'page_not_loaded' };
    const global = browser.browsingContext?.currentWindowGlobal;
    if (!global) return { error: 'page_unavailable' };
    const actor = global.getActor('AboutReader'), active = actor.isReaderMode();
    const supported = active || browser.isArticle === true;
    const action = args.action ?? 'status';
    if (action !== 'status' && !supported) return { error: 'batch_unsupported' };
    if (win.closed || control.quitting || Services.startup.shuttingDown || Date.now() >= args.deadline ||
        control.findTab(args.tab)?.tab !== tab || browser.browsingContext.currentWindowGlobal !== global) return { error: 'batch_refused' };
    const change = action === 'toggle' || action === 'on' && !active || action === 'off' && active;
    if (change && (control.aiTabs().has(tab) || control.busyClosing(win, tab))) return { error: 'batch_refused' };
    if (change) { sent = true; actor.sendAsyncMessage('Reader:ToggleReaderMode', {}); }
    return { tab: args.tab, supported, active, delivery: change ? 'requested' : 'observed' };
  } catch { return { error: sent ? 'outcome_unknown' : 'batch_unavailable' }; }
}
