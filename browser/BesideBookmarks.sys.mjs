import { PlacesUtils } from 'resource://gre/modules/PlacesUtils.sys.mjs';

const GUID = /^[A-Za-z0-9_-]{12}$/;
const web = value => {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
};
const row = item => ({ guid: item.guid, parentGuid: item.parentGuid, title: item.title ?? '', url: item.url?.href ?? '',
  dateAdded: item.dateAdded.toISOString(), lastModified: item.lastModified.toISOString() });

// Profile-local Places only. Once started, a Places promise is awaited: a
// caller ceasing to wait is neither cancellation nor rollback of the write.
export async function handleBookmarks(action, params, deadline) {
  const fail = reason => ({ error: 'bookmark_failed', reason });
  if (!Number.isFinite(deadline) || Date.now() >= deadline) return fail('deadline');
  if (!params || typeof params !== 'object' || Array.isArray(params)) return fail('invalid');
  const allowed = ['import', 'export'].includes(action) ? ['path'] : action === 'move' ? ['guid', 'parentGuid', 'index'] : action === 'list' ? ['query', 'limit'] : action === 'add' ? ['url', 'title'] : action === 'update' ? ['guid', 'url', 'title'] : action === 'remove' ? ['guid'] : [];
  if (!allowed.length || Object.keys(params).some(key => !allowed.includes(key)) ||
      params.title !== undefined && (typeof params.title !== 'string' || params.title.length > 4096) ||
      params.url !== undefined && (typeof params.url !== 'string' || params.url.length > 65536 || !web(params.url))) return fail('invalid');
  const bookmarks = PlacesUtils.bookmarks;
  try {
    if (['import', 'export'].includes(action)) {
      if (typeof params.path !== 'string' || !params.path.startsWith('/') || params.path.includes('\0') || params.path.length > 4096) return fail('invalid');
      const { BookmarkHTMLUtils } = ChromeUtils.importESModule('resource://gre/modules/BookmarkHTMLUtils.sys.mjs');
      if (action === 'import') {
        const stat = await IOUtils.stat(params.path);
        if (stat.type !== 'regular') return fail('invalid');
        if (Date.now() >= deadline) return fail('deadline');
        const count = await BookmarkHTMLUtils.importFromFile(params.path, { replace: false });
        return { path: params.path, count, completed: true };
      }
      // Export into an exclusively created sibling, then publish without replacement.
      const { FileUtils } = ChromeUtils.importESModule('resource://gre/modules/FileUtils.sys.mjs');
      const temporary = new FileUtils.File(params.path + '.beside-export');
      // nsIFile.createUnique may create missing ancestors. Export requires an
      // existing directory and must not create those ancestors as a side effect.
      try {
        if ((await IOUtils.stat(temporary.parent.path)).type !== 'directory') return fail('invalid');
      } catch { return fail('invalid'); }
      if (Date.now() >= deadline) return fail('deadline');
      temporary.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
      try {
        if (await IOUtils.exists(params.path)) return fail('exists');
        if (Date.now() >= deadline) return fail('deadline');
        const count = await BookmarkHTMLUtils.exportToFile(temporary.path);
        await IOUtils.move(temporary.path, params.path, { noOverwrite: true });
        return { path: params.path, count, completed: true };
      } finally { await IOUtils.remove(temporary.path, { ignoreAbsent: true }); }
    }
    if (action === 'list') {
      const limit = params.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || params.query !== undefined && (typeof params.query !== 'string' || !params.query.length || params.query.length > 2000)) return fail('invalid');
      const items = params.query === undefined ? await bookmarks.getRecent(limit + 1) :
        (await bookmarks.search(params.query)).filter(item => item.type === bookmarks.TYPE_BOOKMARK);
      return { items: items.slice(0, limit).map(row), truncated: items.length > limit };
    }
    if (action !== 'add' && (!GUID.test(params.guid) || typeof params.guid !== 'string')) return fail('invalid');
    if (action === 'add') {
      if (params.url === undefined) return fail('invalid');
      if (Date.now() >= deadline) return fail('deadline');
      return { item: row(await bookmarks.insert({ parentGuid: bookmarks.unfiledGuid, url: params.url, title: params.title ?? '' })) };
    }
    if (action === 'update' && params.url === undefined && params.title === undefined) return fail('invalid');
    const original = await bookmarks.fetch(params.guid);
    if (!original) return fail('not_found');
    if (action === 'move') {
      if (typeof params.parentGuid !== 'string' || !GUID.test(params.parentGuid) || !Number.isInteger(params.index) || params.index < -1 || params.index > 2147483647 ||
          [bookmarks.rootGuid, bookmarks.menuGuid, bookmarks.toolbarGuid, bookmarks.unfiledGuid, bookmarks.tagsGuid, bookmarks.mobileGuid].includes(params.guid)) return fail('invalid');
      const parent = await bookmarks.fetch(params.parentGuid);
      if (!parent || parent.type !== bookmarks.TYPE_FOLDER || params.parentGuid === bookmarks.rootGuid) return fail('invalid');
      // Places update permits raw tag-tree moves. GUI tag query operations are
      // tagging, not moves of these backing rows; keep both sides out of it.
      const inTags = async item => item.guid === bookmarks.tagsGuid || item.parentGuid === bookmarks.tagsGuid ||
        (item.parentGuid && (await bookmarks.fetch(item.parentGuid))?.parentGuid === bookmarks.tagsGuid);
      if (await inTags(original) || await inTags(parent)) return fail('invalid');
      if (Date.now() >= deadline) return fail('deadline');
      // Places update owns folder-cycle checks and index semantics.
      const moved = await bookmarks.update({ guid: params.guid, parentGuid: params.parentGuid, index: params.index });
      return { guid: moved.guid, parentGuid: moved.parentGuid, index: moved.index, moved: true };
    }
    if (original.type !== bookmarks.TYPE_BOOKMARK) return fail('not_bookmark');
    if (Date.now() >= deadline) return fail('deadline');
    if (action === 'remove') {
      await bookmarks.remove(params.guid, { preventRemovalOfNonEmptyFolders: true });
      return { item: row(original), removed: true };
    }
    return { item: row(await bookmarks.update({ guid: params.guid,
      ...(params.url !== undefined ? { url: params.url } : {}), ...(params.title !== undefined ? { title: params.title } : {}) })) };
  } catch { return fail(action === 'list' ? 'read_failed' : 'native_failed'); }
}
