import { PlacesUtils } from 'resource://gre/modules/PlacesUtils.sys.mjs';
const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const paths = {
  new: ['M12 5v14M5 12h14'],
  compose: ['M11 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V13', 'M17.6 3.4a2 2 0 0 1 2.9 2.9L12.3 14.5 9 15.4l.9-3.3Z'],
  bookmark: ['M7 4.5h10v15l-5-3.5-5 3.5Z'],
  globe: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z', 'M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5S9.7 5.9 12 3.5Z'],
  search: ['M20 20l-4.5-4.5', 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z'],
  settings: ['M4 7h7m4 0h5M4 17h3m4 0h9', 'M15 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M11 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0'],
};

export function createNavigation(win, command, onItems = () => {}) {
  const doc = win.document, host = doc.querySelector('sidebar-main');
  if (!host) throw new Error('Firefox sidebar is unavailable');
  const element = (tag, className, text) => {
    const node = doc.createElementNS(HTML, tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const icon = name => {
    const span = element('span', 'beside-nav-icon'), svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    for (const d of paths[name]) { const path = doc.createElementNS(SVG, 'path'); path.setAttribute('d', d); svg.append(path); }
    span.append(svg); return span;
  };
  const nav = element('nav'); nav.id = 'beside-navigation'; nav.setAttribute('slot', 'beside-navigation'); nav.setAttribute('aria-label', 'Beside 대화');
  const makeButton = (id, label, symbol, action) => {
    const button = element('button', 'beside-nav-action'); button.id = id; button.type = 'button'; button.title = label;
    button.setAttribute('aria-label', label); button.append(icon(symbol), element('span', 'beside-nav-label', label));
    button.addEventListener('click', action); return button;
  };
  const sectionHeader = label => { const header = element('div', 'beside-nav-section'); header.append(element('span', '', label)); return header; };
  const bookmarkSection = element('section', 'beside-bookmarks');
  bookmarkSection.append(sectionHeader('북마크'));
  const bookmarks = element('div', 'beside-bookmark-items');
  const openBookmarks = () => win.PlacesCommandHook.showPlacesOrganizer('BookmarksToolbar');
  const emptyBookmarks = makeButton('beside-bookmarks-all', '탭을 여기로 끌어 북마크', 'bookmark', openBookmarks);
  bookmarks.append(emptyBookmarks); bookmarkSection.append(bookmarks); nav.append(bookmarkSection);
  const favicon = url => {
    const span = element('span', 'beside-nav-icon'), image = element('img');
    image.alt = ''; image.src = 'page-icon:' + url;
    image.addEventListener('error', () => span.replaceWith(icon('globe')), { once: true });
    span.append(image); return span;
  };
  const loadBookmarks = async () => {
    bookmarks.replaceChildren(emptyBookmarks); emptyBookmarks.hidden = false;
    await PlacesUtils.bookmarks.fetch({ parentGuid: PlacesUtils.bookmarks.toolbarGuid }, item => {
      if (!bookmarks.isConnected || !item.url || !['https:', 'http:'].includes(item.url.protocol) || bookmarks.children.length > 8) return;
      emptyBookmarks.hidden = true;
      const row = makeButton('beside-bookmark-' + item.guid, item.title || item.url.hostname, 'globe', () => win.openTrustedLinkIn(item.url.href, 'tab'));
      row.firstElementChild.replaceWith(favicon(item.url.href)); bookmarks.append(row);
    });
  };
  const droppedLink = event => {
    let url = '', title = '';
    try {
      const tab = event.dataTransfer.mozGetDataAt('application/x-moz-tabbrowser-tab', 0);
      if (win.gBrowser.tabs.includes(tab)) { url = tab.linkedBrowser.currentURI.spec; title = tab.label; }
    } catch {}
    if (!url) [url, title] = (event.dataTransfer.getData('text/x-moz-url') || event.dataTransfer.getData('text/plain')).split('\n');
    try { const parsed = new URL(url); return ['https:', 'http:'].includes(parsed.protocol) ? {url:parsed.href,title:(title || parsed.hostname).slice(0,200)} : null; } catch { return null; }
  };
  bookmarks.addEventListener('dragover', event => { if (droppedLink(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; bookmarks.dataset.drop = 'true'; } });
  bookmarks.addEventListener('dragleave', event => { if (!bookmarks.contains(event.relatedTarget)) delete bookmarks.dataset.drop; });
  bookmarks.addEventListener('drop', event => {
    delete bookmarks.dataset.drop;
    const link = droppedLink(event); if (!link) return; event.preventDefault();
    void PlacesUtils.bookmarks.insert({parentGuid:PlacesUtils.bookmarks.toolbarGuid, ...link}).then(loadBookmarks).catch(() => {});
  });
  let bookmarkTimer = null;
  const bookmarkEvents = ['bookmark-added', 'bookmark-removed', 'bookmark-title-changed', 'bookmark-moved', 'bookmark-url-changed'];
  const bookmarksChanged = () => { win.clearTimeout(bookmarkTimer); bookmarkTimer = win.setTimeout(() => { void loadBookmarks().catch(() => {}); }, 50); };
  PlacesUtils.observers.addListener(bookmarkEvents, bookmarksChanged);
  bookmarksChanged();
  const section = element('div', 'beside-nav-section');
  const show = element('button', '', '대화'); show.id = 'beside-open-chat'; show.type = 'button'; show.title = '대화 열기 또는 접기';
  show.addEventListener('click', () => command('show'));
  const all = element('button', '', '모두 보기'); all.id = 'beside-history-all'; all.type = 'button';
  all.addEventListener('click', () => command('history'));
  section.append(show, all); nav.append(section);
  nav.append(makeButton('beside-new-chat', '새 대화', 'compose', () => command('new')));
  const list = element('div'); list.id = 'beside-history-list'; list.setAttribute('aria-label', '최근 대화');
  list.append(element('div', 'beside-nav-empty', '대화를 불러오는 중…'));
  nav.append(list);
  const heading = element('div'); heading.id = 'beside-tab-heading'; heading.setAttribute('slot', 'beside-tab-heading');
  heading.append(sectionHeader('탭'), makeButton('beside-new-tab', '새 탭', 'new', () => win.BrowserCommands.openTab()));
  const footer = element('div'); footer.id = 'beside-footer'; footer.setAttribute('slot', 'beside-footer');
  const profile = element('button', '', 'B'); profile.id = 'beside-profile'; profile.title = '프로필과 설정'; profile.type = 'button'; profile.setAttribute('aria-label', profile.title);
  const settings = makeButton('beside-settings', '모델 연결 설정', 'settings', () => command('settings'));
  const search = makeButton('beside-search', '주소 또는 검색', 'search', () => win.gURLBar.focus());
  footer.append(profile, settings, search); host.append(nav, heading, footer);
  const popup = doc.createXULElement('menupopup'); popup.id = 'beside-profile-menu';
  for (const [label, action] of [
    ['모델 연결 설정', () => command('settings')], ['브라우저 설정', () => win.openPreferences()],
    ['북마크', openBookmarks], ['방문 기록', () => win.PlacesCommandHook.showPlacesOrganizer('History')],
    ['다운로드', () => win.openTrustedLinkIn('about:downloads', 'tab')], ['확장 기능', () => win.BrowserAddonUI.openAddonsMgr()],
  ]) { const item = doc.createXULElement('menuitem'); item.setAttribute('label', label); item.addEventListener('command', action); popup.append(item); }
  doc.getElementById('mainPopupSet').append(popup);
  profile.addEventListener('click', () => popup.openPopup(profile, 'before_start'));
  let active = null, connection = null, timer = null, loading = false, stopped = false, abort = null;
  const rows = new Map();
  function render(items) {
    const selected = doc.activeElement, desired = [];
    for (const item of items.slice(0, 5)) {
      if (!/^[a-f0-9-]{36}$/.test(item.id) || typeof item.title !== 'string') continue;
      let row = rows.get(item.id);
      if (!row) {
        row = element('button', 'beside-chat-row'); row.type = 'button'; row.dataset.sessionId = item.id;
        const label = element('span', 'beside-chat-title'), status = element('span', 'beside-chat-status');
        status.setAttribute('aria-hidden', 'true'); row.append(status, label);
        row.addEventListener('click', () => command('session', item.id)); rows.set(item.id, row);
      }
      const title = (item.parent ? '분기 · ' : '') + (item.title.slice(0, 200) || '새 대화');
      const state = { idle: '대화', running: '응답 중', errored: '오류', interrupted: '중단됨' }[item.status] || '대화';
      row.lastElementChild.textContent = title; row.title = title + ' · ' + state;
      row.setAttribute('aria-label', title + ' · ' + state); row.setAttribute('aria-current', String(item.id === active));
      row.dataset.status = item.status; desired.push(row);
    }
    if (!desired.length) desired.push(element('div', 'beside-nav-empty', '아직 대화가 없어요'));
    for (let i = 0; i < desired.length; i++) if (list.children[i] !== desired[i]) list.insertBefore(desired[i], list.children[i] || null);
    while (list.children.length > desired.length) list.lastElementChild.remove();
    for (const [id, row] of rows) if (!desired.includes(row)) rows.delete(id);
    if (selected?.isConnected && doc.activeElement !== selected && desired.includes(selected)) selected.focus({ preventScroll: true });
  }
  async function refresh() {
    if (!connection || loading || stopped) return;
    loading = true; abort = new AbortController();
    const deadline = win.setTimeout(() => abort?.abort(), 5000);
    try {
      const response = await fetch(connection.origin + '/api/sessions', {
        headers: { Authorization: 'Bearer ' + connection.token }, credentials: 'omit', redirect: 'error', signal: abort.signal,
      });
      if (!response.ok) throw new Error('Conversation list unavailable');
      const items = await response.json();
      if (!stopped && Array.isArray(items)) { render(items); onItems(items); nav.removeAttribute('data-unavailable'); }
    } catch {
      if (!stopped) { nav.dataset.unavailable = 'true'; if (!rows.size) list.replaceChildren(element('div', 'beside-nav-empty', '대화 목록에 연결하지 못했어요')); }
    } finally { win.clearTimeout(deadline); loading = false; abort = null; }
  }
  return {
    connect(value) { connection = value; void refresh(); timer = win.setInterval(refresh, 3000); },
    refresh,
    setActive(id) { active = id; doc.getElementById('beside-new-chat').setAttribute('aria-current', String(id === null)); for (const [key, row] of rows) row.setAttribute('aria-current', String(key === active)); void refresh(); },
    setOpen(open) { doc.getElementById('beside-open-chat').setAttribute('aria-pressed', String(open)); },
    destroy() { stopped = true; connection = null; PlacesUtils.observers.removeListener(bookmarkEvents, bookmarksChanged); win.clearTimeout(bookmarkTimer); abort?.abort(); win.clearInterval(timer); nav.remove(); heading.remove(); footer.remove(); popup.remove(); },
  };
}
