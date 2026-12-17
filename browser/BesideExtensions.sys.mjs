// Exact AddonManager identities and operation permissions, as in about:addons.
export function createExtensionsControl({ AddonManager, includeLocked = false }) {
  const fail = reason => ({ error: 'management_failed', reason });
  const row = a => ({ id: a.id, name: a.name, version: a.version, active: !!a.isActive,
    userDisabled: !!a.userDisabled, canEnable: !!(a.permissions & AddonManager.PERM_CAN_ENABLE),
    canDisable: !!(a.permissions & AddonManager.PERM_CAN_DISABLE), canRemove: !!(a.permissions & AddonManager.PERM_CAN_UNINSTALL),
    ...(includeLocked ? { locked: !!(a.isSystem || a.isBuiltin) } : {}) });
  return async (action, params, deadline) => {
    let started = false;
    try {
      if (!params || Object.keys(params).some(k => k !== 'id') || !['list', 'enable', 'disable', 'remove'].includes(action)) return fail('invalid');
      if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
      if (action === 'list') return { items: (await AddonManager.getAddonsByTypes(['extension'])).map(row) };
      if (typeof params.id !== 'string' || !params.id || params.id.length > 256) return fail('invalid');
      const a = await AddonManager.getAddonByID(params.id);
      if (!a || a.id !== params.id || a.type !== 'extension') return fail('not_found');
      const permission = { enable: AddonManager.PERM_CAN_ENABLE, disable: AddonManager.PERM_CAN_DISABLE, remove: AddonManager.PERM_CAN_UNINSTALL }[action];
      if (action === 'enable' && !a.userDisabled) return fail('already_enabled');
      if (a.isSystem || a.isBuiltin || !(a.permissions & permission)) return fail('locked');
      // GUI enable requires a permission prompt for unseen sideloaded add-ons.
      // Do not silently grant those permissions through a headless command.
      if (action === 'enable' && a.isWebExtension && !a.seen &&
          (a.installPermissions?.origins?.length || a.installPermissions?.permissions?.length)) return fail('unsupported');
      if (Date.now() >= deadline) return fail('deadline');
      started = true;
      if (action === 'remove') {
        await a.uninstall();
        if (await AddonManager.getAddonByID(params.id)) return fail('unknown');
        return { id: params.id, status: 'removed' };
      }
      await a[action]();
      const current = await AddonManager.getAddonByID(params.id);
      if (!current || current.userDisabled !== (action === 'disable')) return fail('unknown');
      return { id: params.id, status: action === 'enable' ? 'enabled' : 'disabled' };
    } catch { return fail(started ? 'unknown' : 'read_failed'); }
  };
}
export function handleExtensions(action, params, deadline) {
  const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  return createExtensionsControl({ AddonManager })(action, params, deadline);
}

// Panel settings page: list/toggle/remove installed extensions through the same
// AddonManager checks as the CLI, and open Firefox's native Add-ons Manager or
// AMO in a regular tab for installing extensions such as Bitwarden.
export function createExtensionsUI({ handleExtensions, openAddonsManager, openURL, now = Date.now }) {
  return async (win, data) => {
    const action = data?.action;
    const fail = reason => ({ ok: false, action, error: 'management_failed', reason });
    const deadline = now() + 15000;
    if (action === 'open-manager') { openAddonsManager(win); return { ok: true, action }; }
    if (action === 'browse') { openURL(win, 'https://addons.mozilla.org/firefox/'); return { ok: true, action }; }
    if (!['list', 'enable', 'disable', 'remove'].includes(action)) return fail('invalid');
    const visible = items => (Array.isArray(items) ? items : []).filter(item => item && item.locked !== true);
    if (action === 'list') {
      const result = await handleExtensions('list', {}, deadline);
      return result.error ? fail(result.reason) : { ok: true, action: 'list', state: { items: visible(result.items) } };
    }
    if (typeof data.id !== 'string' || !data.id || data.id.length > 256) return fail('invalid');
    const result = await handleExtensions(action, { id: data.id }, deadline);
    if (result.error) return fail(result.reason);
    const listed = await handleExtensions('list', {}, deadline);
    return listed.error ? { ok: true, action, id: data.id, result, state: null }
      : { ok: true, action, id: data.id, result, state: { items: visible(listed.items) } };
  };
}
export function handleExtensionsUI(win, data) {
  const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  return createExtensionsUI({
    handleExtensions: createExtensionsControl({ AddonManager, includeLocked: true }),
    openAddonsManager: w => w.BrowserAddonUI.openAddonsMgr(),
    openURL: (w, url) => w.openTrustedLinkIn(url, 'tab'),
  })(win, data);
}


// Local XPI only; use the same permission/signature/policy UI as install-from-file.
export function createLocalExtensionInstall({ AddonManager, fileForPath, compare, setTimeout, clearTimeout }) {
  return async (action, params, deadline, owner) => {
    const fail = reason => ({ error: 'management_failed', reason });
    if (!['install', 'update'].includes(action) || !params || Object.keys(params).some(k => !['id','path','window'].includes(k)) ||
        typeof params.id !== 'string' || !params.id || params.id.length > 256 || typeof params.path !== 'string' ||
        !params.path.startsWith('/') || !params.path.endsWith('.xpi') || params.path.length > 4096 || /[\x00-\x1f]/.test(params.path) ||
        !Number.isFinite(deadline)) return fail('invalid');
    let install, started = false;
    const alive = () => Date.now() < deadline && owner?.alive();
    try {
      if (!alive()) return fail('deadline');
      const existing = await AddonManager.getAddonByID(params.id);
      if (!alive()) return fail('deadline');
      if (action === 'install' && existing) return fail('locked');
      if (action === 'update' && (!existing || existing.type !== 'extension' || existing.isSystem || existing.isBuiltin ||
          !(existing.permissions & AddonManager.PERM_CAN_UPGRADE))) return fail('locked');
      const file = fileForPath(params.path);
      if (!file.exists() || !file.isFile() || file.isSymlink()) return fail('invalid');
      install = await AddonManager.getInstallForFile(file, null, { source: 'about:addons', method: 'install-from-file' });
      if (!alive()) { install?.cancel(); return fail('deadline'); }
      const addon = install?.addon;
      if (!addon || addon.id !== params.id || addon.type !== 'extension' || install.error ||
          (action === 'update' && (install.existingAddon?.id !== existing.id || install.existingAddon?.version !== existing.version || compare(addon.version, existing.version) <= 0)) ||
          (action === 'install' && install.existingAddon)) { install?.cancel(); return fail('invalid'); }
      // A second exact lookup prevents replacing a different version discovered while parsing.
      const current = await AddonManager.getAddonByID(params.id);
      if (!alive() || (existing ? !current || current.id !== existing.id || current.version !== existing.version ||
          current.type !== 'extension' || current.isSystem || current.isBuiltin || !(current.permissions & AddonManager.PERM_CAN_UPGRADE) : !!current)) { install.cancel(); return fail('unknown'); }
      return await new Promise(resolve => {
        let done = false, timer;
        const finish = value => { if (done) return; done = true; clearTimeout(timer); install.removeListener(listener); resolve(value); };
        const listener = {
          onInstallEnded(i, a) { if (i !== install) return; finish(a?.id === params.id && a.version === addon.version && owner.alive()
            ? { id: params.id, status: action === 'install' ? 'installed' : 'updated' } : fail('unknown')); },
          onInstallCancelled(i) { if (i === install) finish({ id: params.id, status: 'cancelled' }); },
          onDownloadCancelled(i) { if (i === install) finish({ id: params.id, status: 'cancelled' }); },
          onInstallFailed(i) { if (i === install) finish(fail('unknown')); },
          onDownloadFailed(i) { if (i === install) finish(fail('unknown')); }
        };
        install.addListener(listener);
        timer = setTimeout(() => finish(fail('unknown')), Math.max(1, deadline - Date.now()));
        if (!alive()) { finish(fail('deadline')); return; }
        started = true;
        try { AddonManager.installAddonFromAOM(owner.browser, owner.uri, install); }
        catch { finish(fail('unknown')); }
      });
    } catch { if (!started) { try { install?.cancel(); } catch {} } return fail(started ? 'unknown' : 'read_failed'); }
  };
}
export function handleLocalExtensionInstall(action, params, deadline, owner) {
  const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  return createLocalExtensionInstall({ AddonManager, setTimeout, clearTimeout,
    compare: (a,b) => Cc['@mozilla.org/xpcom/version-comparator;1'].getService(Ci.nsIVersionComparator).compare(a,b), fileForPath: path => {
      const f = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile); f.initWithPath(path); return f;
    } })(action, params, deadline, owner);
}
