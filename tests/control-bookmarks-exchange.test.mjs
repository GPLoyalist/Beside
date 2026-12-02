import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../browser/BesideBookmarks.sys.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
function fixture() {
  const calls = [], files = new Map([['/', { type: 'directory' }], ['/input.html', { type: 'regular' }]]);
  const item = { guid: 'entry_______', parentGuid: 'unfiled_____', title: 'x', url: new URL('https://example.test'), dateAdded: new Date(0), lastModified: new Date(0), type: 1 };
  const rows = new Map([[item.guid, item], ...['root________','unfiled_____','toolbar_____','tags________','folder______'].map(guid => [guid,{guid,type:2,parentGuid:'root________'}]),
    ['tagfolder___',{guid:'tagfolder___',parentGuid:'tags________',type:2}], ['tagchild____',{guid:'tagchild____',parentGuid:'tagfolder___',type:1}]]);
  const bookmarks = { TYPE_FOLDER: 2, rootGuid: 'root________', unfiledGuid: 'unfiled_____', tagsGuid:'tags________', toolbarGuid:'toolbar_____',
    async fetch(id) { return rows.get(id) ?? null; },
    async update(value) { calls.push(value); return { ...item, ...value }; } };
  const html = { async importFromFile(path, options) { calls.push({ path, ...options }); return 2; }, async exportToFile(path) { files.set(path, { type: 'regular' }); return 3; } };
  class File { constructor(path) { this.path = path; } get parent() { return {path:this.path.slice(0,this.path.lastIndexOf('/')) || '/'}; } createUnique() { files.set(this.path, { type: 'regular' }); } }
  const io = { async stat(p) { if (!files.has(p)) throw Error('private'); return files.get(p); }, async exists(p) { return files.has(p); },
    async move(a, b, options) { assert.equal(options.noOverwrite, true); if (files.has(b)) throw Error('exists'); files.set(b, files.get(a)); files.delete(a); }, async remove(p) { files.delete(p); } };
  const handle = new Function('PlacesUtils', 'ChromeUtils', 'IOUtils', 'Ci', source + '\nreturn handleBookmarks;')({ bookmarks }, { importESModule(p) { return p.includes('BookmarkHTML') ? { BookmarkHTMLUtils: html } : { FileUtils: { File } }; } }, io, { nsIFile: { NORMAL_FILE_TYPE: 0 } });
  return { calls, files, run: (action, params, deadline = Date.now() + 1000) => handle(action, params, deadline) };
}
test('HTML additive import and exclusive export preserve input/existing output', async () => {
  const f = fixture();
  assert.equal((await f.run('import', { path: '/input.html' })).count, 2);
  assert.deepEqual(f.calls, [{ path: '/input.html', replace: false }]);
  assert.equal((await f.run('export', { path: '/new.html' })).completed, true);
  assert.equal((await f.run('export', { path: '/new.html' })).reason, 'exists');
  assert(f.files.has('/input.html')); assert(f.files.has('/new.html')); assert(!f.files.has('/new.html.beside-export'));
  assert.equal((await f.run('import', { path: 'relative' })).reason, 'invalid');
  assert.equal((await f.run('export', { path: '/late.html' }, 1)).reason, 'deadline');
  const before=[...f.files];
  assert.equal((await f.run('export', {path:'/missing/out.html'})).reason,'invalid');
  assert.equal((await f.run('export', {path:'/input.html/out.html'})).reason,'invalid');
  assert.deepEqual([...f.files],before);
});
test('exact move delegates position to Places; invalid/root targets cause no writes', async () => {
  const f = fixture();
  const moved = await f.run('move', { guid: 'entry_______', parentGuid: 'folder______', index: -1 });
  assert.equal(moved.parentGuid, 'folder______'); assert.equal(f.calls.length, 1);
  for (const params of [{ guid: 'entry_______', parentGuid: 'root________', index: 0 }, { guid: 'entry_______', parentGuid: 'folder______', index: -2 }]) assert.equal((await f.run('move', params)).reason, 'invalid');
  assert.equal(f.calls.length, 1);
  for(const guid of ['tags________','tagfolder___','tagchild____']) {
    assert.equal((await f.run('move',{guid,parentGuid:'folder______',index:0})).reason,'invalid');
    assert.equal((await f.run('move',{guid:'entry_______',parentGuid:guid,index:0})).reason,'invalid');
  }
  assert.equal(f.calls.length,1);
  for(const parentGuid of ['toolbar_____','unfiled_____']) assert.equal((await f.run('move',{guid:'entry_______',parentGuid,index:-1})).moved,true);
  assert.equal(f.calls.length,3);
});
