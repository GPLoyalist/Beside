const $ = id => document.getElementById(id);
let mode = 'search';
const request = data => window.dispatchEvent(new CustomEvent('BesideHomeRequest', { detail: JSON.stringify(data) }));
function select(next) {
  mode = next;
  $('search-mode').setAttribute('aria-pressed', String(next === 'search'));
  $('ask-mode').setAttribute('aria-pressed', String(next === 'ask'));
  $('query').placeholder = next === 'ask' ? 'Beside에게 무엇이든 물어보세요' : '검색어 또는 주소 입력';
}
$('search-mode').onclick = () => { select('search'); $('query').focus(); };
$('ask-mode').onclick = () => { select('ask'); $('query').focus(); };
$('query').onkeydown = event => { if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); select(mode === 'search' ? 'ask' : 'search'); } };
$('search').onsubmit = event => { event.preventDefault(); request({ type: mode, text: $('query').value }); };
$('all').onclick = () => request({ type: 'history' });
window.addEventListener('BesideHomeState', event => {
  let items;
  try { items = JSON.parse(event.detail).items; } catch { return; }
  if (!Array.isArray(items)) return;
  $('cards').replaceChildren(); $('empty').hidden = items.length !== 0;
  for (const item of items.slice(0, 3)) {
    const card = document.createElement('button'), title = document.createElement('strong'), preview = document.createElement('p'), time = document.createElement('time');
    card.type = 'button'; card.className = 'card'; card.dataset.sessionId = item.id;
    title.textContent = (item.parent ? '분기 · ' : '') + (item.title || '새 대화'); preview.textContent = item.preview || '';
    time.textContent = new Date(item.updatedAt).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
    card.append(title, preview, time); card.onclick = () => request({ type: 'session', id: item.id }); $('cards').append(card);
  }
});
