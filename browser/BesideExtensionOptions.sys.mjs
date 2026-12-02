// Same about:addons card preferences action; never open optionsURL ourselves.
// A pre-existing manager in the exact window avoids BrowserAddonUI's deliberate
// fallback to a manager in another window (Firefox157 browser-addons.js:1960).
export function createExtensionOptions({ AddonManager, Services, isPrivate, setTimeout, clearTimeout }) {
  return async (control, args) => {
    let started = false, timer;
    const fail = reason => ({ error: 'management_failed', reason });
    try {
      if (!args || Object.keys(args).some(k => !['id', 'window', 'deadline'].includes(k)) ||
          typeof args.id !== 'string' || !args.id || args.id.length > 256 ||
          typeof args.window !== 'string' || !Number.isFinite(args.deadline)) return fail('invalid');
      const win = control.findWindow(args.window);
      if (!win || win.closed || isPrivate(win)) return fail('unsupported_window');
      const alive = () => !win.closed && control.findWindow(args.window) === win &&
        !Services.startup.shuttingDown && !control.quitting && Date.now() < args.deadline;
      if (!alive()) return fail(Date.now() >= args.deadline ? 'deadline' : 'target_changed');
      const addon = await AddonManager.getAddonByID(args.id);
      if (!alive()) return fail(Date.now() >= args.deadline ? 'deadline' : 'target_changed');
      if (!addon || addon.id !== args.id || addon.type !== 'extension') return fail('not_found');
      if (!addon.isActive || !addon.optionsURL || ![AddonManager.OPTIONS_TYPE_TAB, AddonManager.OPTIONS_TYPE_INLINE_BROWSER].includes(addon.optionsType)) return fail('no_options');
      let manager = null;
      const pong = subject => {
        if (subject?.browsingContext?.topChromeWindow === win) manager ??= subject;
      };
      Services.obs.addObserver(pong, 'EM-pong');
      try { Services.obs.notifyObservers(null, 'EM-ping'); }
      finally { Services.obs.removeObserver(pong, 'EM-pong'); }
      if (!manager || manager.closed || !manager.gViewController?.readyForLoadView) return fail('manager_not_ready');
      const doc = manager.document;
      const browser = manager.docShell.chromeEventHandler;
      const tab = win.gBrowser.getTabForBrowser(browser);
      const owned = () => alive() && !manager.closed && manager.document === doc &&
        manager.browsingContext.topChromeWindow === win && tab &&
        win.gBrowser.getTabForBrowser(browser) === tab;
      if (!owned()) return fail('target_changed');
      started = true; // Selecting/rendering the exact manager is already an effect.
      win.gBrowser.selectedTab = tab;
      await Promise.race([
        // Expanded inline cards hide their preferences button. Use the same
        // native preferences view; aboutaddons.mjs enforces isAddonOptionsUIAllowed.
        manager.gViewController.loadView(`addons://detail/${encodeURIComponent(addon.id)}${addon.optionsType === AddonManager.OPTIONS_TYPE_INLINE_BROWSER ? '/preferences' : ''}`),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), Math.max(1, Math.min(15000, args.deadline - Date.now()))); }),
      ]);
      clearTimeout(timer);
      if (!owned()) return fail('unknown');
      const card = [...doc.querySelectorAll('addon-card')].find(c => c.addon?.id === addon.id);
      if (addon.optionsType === AddonManager.OPTIONS_TYPE_INLINE_BROWSER) {
        if (card?.addon !== addon || card.details?.deck?.selectedViewName !== 'preferences') return fail('unknown');
        return { id: args.id, window: args.window, status: 'requested' };
      }
      // This is the real card's action handler (addon-card.mjs:375), including
      // its native tab vs inline distinction. No detail-only success claim.
      const button = card?.options?.querySelector('[action="preferences"]');
      if (!button || button.hidden || button.disabled || card.addon !== addon) return fail('unknown');
      button.click();
      return { id: args.id, window: args.window, status: 'requested' };
    } catch { return fail(started ? 'unknown' : 'read_failed'); }
    finally { clearTimeout(timer); }
  };
}
export function handleExtensionOptions(control, args) {
  const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule('resource://gre/modules/PrivateBrowsingUtils.sys.mjs');
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  return createExtensionOptions({ AddonManager, Services, setTimeout, clearTimeout, isPrivate: win => PrivateBrowsingUtils.isWindowPrivate(win) })(control, args);
}
