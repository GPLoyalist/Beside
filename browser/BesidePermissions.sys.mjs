import { SitePermissions } from 'resource:///modules/SitePermissions.sys.mjs';

const IDS = ['geo', 'desktop-notification'];
const stateName = value => {
  if (value === SitePermissions.UNKNOWN || value === SitePermissions.PROMPT) return 'ask';
  if (value === SitePermissions.ALLOW) return 'allow';
  if (value === SitePermissions.BLOCK) return 'block';
  throw new Error('unsupported state');
};
const scopeName = value => {
  for (const name of ['temporary', 'session', 'persistent', 'policy', 'global']) {
    if (value === SitePermissions['SCOPE_' + name.toUpperCase()]) return name;
  }
  throw new Error('unsupported scope');
};

// resolve holds the original browser/global/principal, never a URL-made principal.
// Native setters are synchronous, but temporary-permission events can re-enter.
export function handlePermissions(action, params, deadline, resolve) {
  const fail = reason => ({ error: 'permission_failed', reason });
  const keys = action === 'list' ? ['tab'] : action === 'reset' ? ['tab', 'permission'] : action === 'set' ? ['tab', 'permission', 'state'] : [];
  if (!keys.length || !params || Array.isArray(params) || typeof params.tab !== 'string' || !/^t[a-f0-9]{16}$/.test(params.tab) || Object.keys(params).some(key => !keys.includes(key)) ||
      (action !== 'list' && !IDS.includes(params.permission)) || (action === 'set' && !['allow', 'block'].includes(params.state))) return fail('invalid');
  let started = false;
  try {
    if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
    const target = resolve();
    if (target.error) return target;
    const { browser, principal, alive, origin, private: isPrivate } = target;
    const read = () => {
      const stored = SitePermissions.getAllByPrincipal(principal);
      const custom = SitePermissions.getAllForBrowser(browser);
      const items = IDS.map(id => {
        const explicit = stored.filter(item => item.id === id);
        const applicable = custom.filter(item => item.id === id);
        const effective = SitePermissions.getForPrincipal(principal, id, browser);
        const locked = Services.prefs.prefIsLocked('permissions.default.' + id) ||
          [...explicit, ...applicable, effective].some(item => [SitePermissions.SCOPE_POLICY, SitePermissions.SCOPE_GLOBAL].includes(item.scope));
        const scope = applicable.some(item => item.scope === SitePermissions.SCOPE_GLOBAL) ? 'global' :
          !explicit.length && effective.scope === SitePermissions.SCOPE_PERSISTENT && !applicable.length ? 'default' : scopeName(effective.scope);
        return { id, state: stateName(effective.state), defaultState: stateName(SitePermissions.getDefault(id)), scope, explicit: explicit.length > 0, locked,
          availableStates: [...new Set(SitePermissions.getAvailableStates(id).map(stateName))] };
      });
      return { tab: params.tab, origin, private: isPrivate, items };
    };
    const before = read();
    if (!alive()) return fail('document_changed');
    if (action === 'list') return before;
    if (before.items.find(item => item.id === params.permission).locked) return fail('locked');
    if (Date.now() >= deadline) return fail('deadline');
    if (!alive()) return fail('document_changed');
    started = true;
    if (action === 'set') SitePermissions.setForPrincipal(principal, params.permission, params.state === 'allow' ? SitePermissions.ALLOW : SitePermissions.BLOCK, SitePermissions.SCOPE_PERSISTENT, browser);
    else SitePermissions.removeFromPrincipal(principal, params.permission, browser);
    if (!alive()) return fail('native_failed');
    const after = read(), row = after.items.find(item => item.id === params.permission);
    if (!alive() || row.locked || (action === 'set' ? row.state !== params.state : row.explicit || row.scope === 'temporary' || row.state !== row.defaultState)) return fail('native_failed');
    return after;
  } catch { return fail(started ? 'native_failed' : 'read_failed'); }
}
