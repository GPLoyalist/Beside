// Firefox Settings' base-domain aggregation, never cookie values/principals.
let busy = false;
const scope = 'base-domain-all-containers';
export async function handleSiteData(action, args, stopping = () => false) {
  let applied = false;
  if (busy) return { error: 'busy' };
  if (!['list','clear'].includes(action) || !args || Object.keys(args).some(k => !['site','deadline'].includes(k)) ||
      !Number.isSafeInteger(args.deadline) || action === 'list' && args.site !== undefined ||
      action === 'clear' && (typeof args.site !== 'string' || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(args.site))) return { error: 'invalid_params' };
  busy = true;
  try {
    const { SiteDataManager: manager } = ChromeUtils.importESModule('resource:///modules/SiteDataManager.sys.mjs');
    const admitted = () => !stopping() && !Services.startup.shuttingDown && Date.now() < args.deadline;
    await manager.updateSites();
    const sites = await manager.getSites();
    if (!admitted()) return { error: 'batch_refused' };
    if (action === 'clear') {
      // Exact catalog key only. No URL, subdomain expansion or local-file clear.
      if (!sites.some(s => s.baseDomain === args.site)) return { error: 'batch_site_missing' };
      const site = Services.eTLD.getSchemelessSiteFromHost(args.site);
      if (!admitted()) return { error: 'batch_refused' };
      applied = true;
      const flags = Ci.nsIClearDataService.CLEAR_COOKIES_AND_SITE_DATA | Ci.nsIClearDataService.CLEAR_ALL_CACHES;
      const failed = await new Promise(resolve => Services.clearData.deleteDataFromSite(site, {}, true, flags, resolve));
      if (failed || !admitted()) return { error: 'outcome_unknown' };
      // Like SiteDataManager.remove(), refresh the shared Settings catalog.
      await manager.updateSites();
      if (!admitted()) return { error: 'outcome_unknown' };
      return { scope, site: args.site, cleared: true };
    }
    if (sites.length > 512) return { error: 'batch_limit' };
    const rows = sites.map(s => ({ site: s.baseDomain, usage: s.usage, cookies: s.cookies.length, persisted: s.persisted === true }));
    if (rows.some(s => typeof s.site !== 'string' || s.site.length > 253 || !Number.isSafeInteger(s.usage) || s.usage < 0) || new TextEncoder().encode(JSON.stringify({ scope, sites: rows })).length > 65536) return { error: 'batch_limit' };
    return { scope, sites: rows };
  } catch { return { error: applied ? 'outcome_unknown' : 'batch_unavailable' }; }
  finally { busy = false; }
}
