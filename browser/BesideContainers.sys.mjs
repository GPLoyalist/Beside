// Firefox contextual identities only. Never enable the feature or close tabs.
export function createContainersControl({ ContextualIdentityService: service, Services }) {
  const fail = reason => ({ error: 'management_failed', reason });
  const row = i => ({ id: i.userContextId, name: i.name ?? service.getUserContextLabel(i.userContextId), icon: i.icon, color: i.color });
  return (action, params, deadline) => {
    let started = false;
    try {
      if (!Services.prefs.getBoolPref('privacy.userContext.enabled', false) || !Services.prefs.getBoolPref('privacy.userContext.ui.enabled', false) || Services.policies?.isAllowed('Containers') === false) return fail('unsupported');
      if (!params || Object.keys(params).some(k => !['id', 'name', 'icon', 'color'].includes(k)) || !['list', 'create', 'update', 'remove'].includes(action)) return fail('invalid');
      if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
      if (action === 'list') return { items: service.getPublicIdentities().map(row) };
      let old;
      if (action !== 'create') {
        if (!Number.isInteger(params.id) || params.id < 1 || params.id > 4294967294) return fail('invalid');
        old = service.getPublicIdentityFromId(params.id);
        if (!old) return fail('not_found');
      }
      if (action === 'remove') {
        if (service.countContainerTabs(params.id)) return fail('in_use');
        if (Date.now() >= deadline) return fail('deadline');
        started = true;
        if (!service.remove(params.id) || service.getPublicIdentityFromId(params.id)) return fail('unknown');
        // Native data clearing and saveSoon are not awaited by this API.
        return { id: params.id, status: 'removed' };
      }
      const name = params.name ?? (old && row(old).name);
      const icon = params.icon ?? old?.icon ?? service.containerIcons[0];
      const color = params.color ?? old?.color ?? service.containerColors[0];
      if (typeof name !== 'string' || !name.trim() || name.length > 200 || !service.containerIcons.includes(icon) || !service.containerColors.includes(color) || action === 'update' && !['name', 'icon', 'color'].some(k => Object.hasOwn(params, k))) return fail('invalid');
      if (Date.now() >= deadline) return fail('deadline');
      started = true;
      const value = action === 'create' ? service.create(name, icon, color) : service.update(params.id, name, icon, color);
      const current = service.getPublicIdentityFromId(action === 'create' ? value.userContextId : params.id);
      if (!value || !current || current.name !== name || current.icon !== icon || current.color !== color) return fail('unknown');
      return { item: row(current), status: action === 'create' ? 'created' : 'updated' };
    } catch { return fail(started ? 'unknown' : 'read_failed'); }
  };
}
export function handleContainers(action, params, deadline) {
  const { ContextualIdentityService } = ChromeUtils.importESModule('moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs');
  return createContainersControl({ ContextualIdentityService, Services })(action, params, deadline);
}
