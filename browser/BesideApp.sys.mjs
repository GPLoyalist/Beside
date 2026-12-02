// Direct authenticated control only. No startup check/pref changes or update checks.
import { ShellService } from 'moz-src:///browser/components/shell/ShellService.sys.mjs';
export async function handleDefaultBrowser(params, deadline, resolveWindow, shell = ShellService, policies = Services.policies) {
  let started = false;
  const fail = reason => ({ error: 'default_browser_failed', reason });
  try {
    if (params.set !== undefined && typeof params.set !== 'boolean') return fail('invalid');
    if (params.set !== true && params.window !== undefined) return fail('invalid');
    if (Date.now() >= deadline) return fail('deadline');
    if (!shell.shellService) return fail('unsupported');
    const win = params.set === true ? resolveWindow(params.window) : null;
    if (params.set === true && (!win || win.closed)) return fail('not_found');
    if (params.set === true) {
      if (!policies.isAllowed('setDefaultBrowser')) return fail('locked');
      if (Date.now() >= deadline) return fail('deadline');
      if (resolveWindow(params.window) !== win || win.closed) return fail('not_found');
      started = true;
      // Existing Firefox path preserves OS confirmation. This Promise is not consent.
      await shell.setDefaultBrowser(false);
    }
    const isDefault = shell.isDefaultBrowser(false, false);
    if (typeof isDefault !== 'boolean') throw new Error('unobservable');
    return { requested: started, isDefault };
  } catch { return fail(started ? 'unknown' : 'read_failed'); }
}
