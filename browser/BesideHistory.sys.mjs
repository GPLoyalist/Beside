import { PlacesUtils } from 'resource://gre/modules/PlacesUtils.sys.mjs';
import { PlacesQuery } from 'resource://gre/modules/PlacesQuery.sys.mjs';

// One query per read; closing it is not cancellation of a running DB query.
export async function handleHistory(action, params, deadline) {
  const fail = reason => ({ error: 'history_failed', reason });
  if (!params || typeof params !== 'object' || Array.isArray(params)) return fail('invalid');
  const keys = action === 'search' ? ['text', 'limit'] : action === 'remove' ? ['guid'] : [];
  if (!keys.length || Object.keys(params).some(key => !keys.includes(key))) return fail('invalid');
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
  if (action === 'search') {
    const limit = params.limit ?? 50;
    if (typeof params.text !== 'string' || !params.text.trim() || params.text.length > 2000 || !Number.isInteger(limit) || limit < 1 || limit > 100) return fail('invalid');
    let query;
    try {
      query = new PlacesQuery();
      query.initializeCache({ sortBy: 'lastvisited' });
      const items = await query.searchHistory(params.text, limit + 1);
      return { items: items.slice(0, limit).map(item => ({ guid: item.guid, url: item.url, title: item.title ?? '', lastVisited: item.date.toISOString() })), truncated: items.length > limit };
    } catch { return fail('read_failed'); }
    finally { query?.close(); }
  }
  if (typeof params.guid !== 'string' || !/^[A-Za-z0-9_-]{12}$/.test(params.guid)) return fail('invalid');
  let started = false;
  try {
    if (!await PlacesUtils.history.hasVisits(params.guid)) return fail('not_found');
    if (Date.now() >= deadline) return fail('deadline');
    started = true;
    // The boolean describes physical page-row removal, not visit removal.
    await PlacesUtils.history.remove(params.guid);
    return { guid: params.guid, removed: true };
  } catch { return fail(started ? 'native_failed' : 'read_failed'); }
}
