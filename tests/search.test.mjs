import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore, SEARCH_PAGE } from '../src/store.mjs';
import { searchPattern, searchText, messageKey, SEARCH_QUERY_LIMIT, appendMessageText, shownText, shownMatches } from '../src/panel/message-format.mjs';

const model = { provider: 'test', id: 'm' };
const answer = (text, extra = {}) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra });
const fresh = () => { const directory = mkdtempSync(join(tmpdir(), 'beside-search-')); return { directory, store: new SessionStore(directory) }; };
const conversation = (store, title, records) => {
  const session = store.create(model, title);
  for (const record of records) store.append(session.id, record);
  return session;
};
const all = async (store, query, options = {}) => {
  const pages = [];
  let after = null;
  do { const page = await store.search(query, { ...options, after }); pages.push(page); after = page.next; } while (after);
  return pages;
};
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test('a query is literal and case-insensitive, matches across white space, and is refused empty or past 200 characters', () => {
  for (const [query, text, hit] of [
    ['abc-123 (50%+α) [끝]', '질문 ABC-123 (50%+α) [끝] 입니다', 'ABC-123 (50%+α) [끝]'],
    ['.*', 'a.*b', '.*'], ['a|b', 'xa|by', 'a|b'], ['^$\\', 'x^$\\y', '^$\\'], ['{2}?', 'x{2}?', '{2}?'], ['/', 'a/b', '/'],
    ['첫 줄  둘째', '첫 줄\n\n둘째 줄', '첫 줄\n\n둘째'], ['ÄÖ', 'äö', 'äö'], ['검색 ', '검색어', '검색'],
  ]) assert.equal(searchPattern(query).exec(text)?.[0], hit, query);
  assert.equal(searchPattern('.*').exec('abc'), null);
  assert.equal(searchPattern('a b').exec('ab'), null);
  for (const value of ['', '   ', '\n\t', null, undefined, 42]) assert.throws(() => searchPattern(value), error => error.code === 'search_empty');
  assert.equal(SEARCH_QUERY_LIMIT, 200);
  assert.ok(searchPattern('가'.repeat(200)));
  assert.throws(() => searchPattern('가'.repeat(201)), error => error.code === 'search_too_long');
  // Only a question's or answer's own text, and its key follows that text.
  assert.equal(searchText({ role: 'assistant', content: [{ type: 'thinking', thinking: 'T' }, { type: 'text', text: 'a' }, { type: 'toolCall', name: 'x' }, { type: 'text', text: 'b' }] }), 'a\nb');
  for (const record of [{ role: 'toolResult', content: [{ type: 'text', text: 'x' }] }, { role: 'compaction', summary: 'x' }, { role: 'branch' }, null]) assert.equal(searchText(record), '');
  const base = { role: 'user', content: '같은 질문', timestamp: 5 };
  assert.equal(messageKey(base), messageKey({ ...base, content: [{ type: 'text', text: '같은 질문' }] }));
  for (const other of [{ ...base, content: '다른 질문' }, { ...base, timestamp: 6 }, { ...base, role: 'assistant' }]) assert.notEqual(messageKey(base), messageKey(other));
});

test('search reads the questions and answers as shown, never reasoning, tools, summaries, markers or errors', async () => {
  const { store } = fresh();
  const session = conversation(store, '검색 대상', [
    { role: 'user', content: '한국어 질문 ABC-123 (50%+α) [끝]\n\n다음 줄', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'THINK_ONLY' }, { type: 'toolCall', id: 'c', name: 'read_current_page', arguments: { q: 'CALL_ONLY' } }], stopReason: 'toolUse', timestamp: 2 },
    { role: 'toolResult', toolCallId: 'c', toolName: 'read_current_page', content: [{ type: 'text', text: 'TOOL_ONLY 페이지' }], timestamp: 3 },
    answer('### 제목\n**굵은** 답변과 `코드 조각`, [링크 글](https://example.org/LINK_TARGET) 입니다.', { timestamp: 4 }),
    { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'ERROR_ONLY provider body', timestamp: 5 },
  ]);
  store.append(session.id, { role: 'compaction', summary: 'SUMMARY_ONLY', firstKept: 0 }, { atomic: true });
  const [page] = await all(store, 'abc-123 (50%+α)');
  assert.equal(page.items.length, 1);
  const [item] = page.items, records = store.messages(session.id);
  assert.deepEqual([item.id, item.title, item.count, item.titleMatch], [session.id, '검색 대상', 1, null]);
  assert.deepEqual(item.matches, [{ index: 0, role: 'user', key: messageKey(records[0]), before: '한국어 질문 ', match: 'ABC-123 (50%+α)', after: ' [끝] 다음 줄' }]);
  // An answer is matched as the panel shows it, without its Markdown marks.
  const shown = (await store.search('굵은 답변과 코드 조각, 링크 글')).items[0].matches[0];
  assert.deepEqual([shown.index, shown.role, shown.match], [3, 'assistant', '굵은 답변과 코드 조각, 링크 글']);
  for (const hidden of ['THINK_ONLY', 'CALL_ONLY', 'TOOL_ONLY', 'SUMMARY_ONLY', 'ERROR_ONLY', 'LINK_TARGET', '**굵은**', 'compaction']) {
    assert.deepEqual((await store.search(hidden)).items, [], hidden);
  }
  // Text pasted in decomposed form (as macOS file names are) matches a composed query.
  const pasted = conversation(store, '붙여 넣은 글', [{ role: 'user', content: '파일 이름 한글자료.txt'.normalize('NFD') }]);
  const composed = (await store.search('한글자료')).items[0];
  assert.deepEqual([composed.id, composed.matches[0].match, composed.matches[0].key], [pasted.id, '한글자료', messageKey(store.messages(pasted.id)[0])]);
  // The title is matched on its own; a title-only result carries its card preview.
  const titled = (await store.search('대상')).items[0];
  assert.deepEqual([titled.titleMatch, titled.count, titled.matches], [{ before: '검색 ', match: '대상', after: '' }, 0, []]);
  assert.equal(titled.preview, store.preview(session.id));
  store.close();
});

// The panel's rendering of one stored message, as the browser builds it.
class TestText { constructor(data) { this.nodeType = 3; this.data = data; } }
class TestElement {
  constructor(name, doc) { this.nodeType = 1; this.localName = name; this.ownerDocument = doc; this.childNodes = []; this.className = ''; this.style = {}; this.dataset = {}; }
  append(...nodes) { for (const node of nodes) this.childNodes.push(typeof node === 'string' ? new TestText(node) : node); }
  set textContent(value) { this.childNodes = value === '' ? [] : [new TestText(String(value))]; }
  setAttribute() {}
}
const panelRow = record => {
  const doc = { createElement: name => new TestElement(name, doc) }, row = doc.createElement('article');
  for (const block of record.content) if (block.type === 'text') appendMessageText(row, block.text, { markdown: true, onCopy: () => {} });
  return shownText(row.childNodes);
};
// The shown text a match's parts cover, from the first one's start to the last one's end.
const highlighted = (shown, parts) => {
  const at = part => shown.pieces.find(piece => piece.node === part.node).start;
  return shown.text.slice(at(parts[0]) + parts[0].start, at(parts.at(-1)) + parts.at(-1).end);
};

test('the service finds what the panel shows, where the panel highlights it, and nothing the panel hides', async () => {
  const { store } = fresh();
  const shown = {};
  for (const [name, text] of Object.entries({
    code: '명령은 `a|b` 입니다.', italic: '*기울임* 뒤 문장', fence: '```sh\na|b\n```', literal: '원문 KEEP__LITERAL',
    image: '![설명](https://example.org/IMAGE_SHOWN)', link: '[링크 글](https://example.org/LINK_DEST) 뒤', unsafe: '[위험](javascript:alert(1)) 뒤',
    table: '| 왼쪽 | 오른쪽 |\n| --- | ---: |\n| 셀 a\\|b | `c|d` 끝셀 |', nested: '**굵게 *안쪽* 끝** 그리고 ***셋***',
    blocks: '첫 문단 끝말\n\n둘째 문단 첫말\n\n- 목록 첫째\n- 목록 둘째', decomposed: '분해된 한글 검사 문장'.normalize('NFD'),
    label: '```LABEL_ONLY\n코드 내용\n```', huge: '**RAW_BOLD** '.repeat(8000),
  })) shown[name] = conversation(store, name, [{ role: 'user', content: name + ' 질문' }, answer(text)]).id;
  for (const [query, names, match] of [
    ['a|b', ['code', 'fence', 'table'], 'a|b'], ['기울임 뒤', ['italic'], '기울임 뒤'], ['keep__literal', ['literal'], 'KEEP__LITERAL'],
    ['IMAGE_SHOWN', ['image'], 'IMAGE_SHOWN'], ['링크 글 뒤', ['link'], '링크 글 뒤'], ['(javascript:alert(1))', ['unsafe'], '(javascript:alert(1))'],
    ['a|b c|d 끝셀', ['table'], 'a|b c|d 끝셀'], ['굵게 안쪽 끝 그리고', ['nested'], '굵게 안쪽 끝 그리고'],
    ['끝말 둘째 문단', ['blocks'], '끝말 둘째 문단'], ['목록 첫째 목록', ['blocks'], '목록 첫째 목록'], ['한글 검사', ['decomposed'], '한글 검사'],
    ['**raw_bold** **raw_bold**', ['huge'], '**RAW_BOLD** **RAW_BOLD**'],
  ]) {
    const items = (await store.search(query)).items;
    assert.deepEqual(items.map(item => item.id).sort(), names.map(name => shown[name]).sort(), query);
    for (const item of items) {
      assert.deepEqual([item.matches[0].index, item.matches[0].role, item.matches[0].match], [1, 'assistant', match], query);
      // The panel highlights that same text in the message it opens.
      const row = panelRow(store.messages(item.id)[1]), [parts] = shownMatches(row, query);
      assert.equal(highlighted(row, parts).replace(/\s+/gu, ' ').normalize('NFC'), match, query);
    }
  }
  // A link's target, a code block's label and its copy button are not shown text.
  for (const hidden of ['LINK_DEST', 'LABEL_ONLY', '복사', 'sh a|b', '**굵게']) assert.deepEqual((await store.search(hidden)).items, [], hidden);
  const excerpt = (await store.search('끝말 둘째')).items[0].matches[0];
  assert.deepEqual([excerpt.before, excerpt.after], ['첫 문단 ', ' 문단 첫말 목록 첫째 목록 둘째']);
  store.close();
});

test('each result names how many messages match and shows the latest three, cut at whole characters', async () => {
  const { store } = fresh();
  const records = [];
  for (let index = 0; index < 5; index++) records.push({ role: 'user', content: `질문 ${index} 표식` }, answer(`답변 ${index}`));
  const filler = '가😀 '.repeat(40);
  records.push({ role: 'user', content: filler + 'LONG_MATCH' + ' 😀나'.repeat(60) });
  const session = conversation(store, '여러 일치', records);
  const item = (await store.search('표식')).items[0];
  assert.equal(item.count, 5);
  assert.deepEqual(item.matches.map(match => match.index), [8, 6, 4]);
  const long = (await store.search('long_match')).items[0].matches[0];
  assert.equal(long.index, 10);
  assert.ok(long.before.startsWith('…') && long.after.endsWith('…'));
  assert.ok(long.before.length <= 42 && long.after.length <= 92, JSON.stringify(long));
  assert.ok(![long.before, long.after].some(text => lone.test(text)));
  // With no space nearby, both cuts fall where a two-unit character would split.
  const tight = conversation(store, '좁은 자르기', [{ role: 'user', content: '😀'.repeat(60) + 'x' + 'TIGHT_MATCH' + 'y' + '😀'.repeat(60) }]);
  const cut = (await store.search('tight_match')).items.find(entry => entry.id === tight.id).matches[0];
  assert.ok(cut.before.startsWith('…😀') && cut.before.endsWith('x') && cut.after.startsWith('y') && cut.after.endsWith('😀…'), JSON.stringify(cut));
  assert.ok(![cut.before, cut.after].some(text => lone.test(text)));
  assert.equal(session.title, item.title);
  store.close();
});

test('an edit’s earlier copy is never searched; branches, compacted originals and later messages are, also after restart', async () => {
  const { directory, store } = fresh();
  const session = conversation(store, '편집 대화', [{ role: 'user', content: 'OLD_EDIT_MARKER 질문', timestamp: 1 }, answer('`OLD_EDIT_MARKER` 답변', { timestamp: 2 }),
    { role: 'user', content: 'KEPT_MARKER 둘째', timestamp: 3 }, answer('둘째 답변', { timestamp: 4 })]);
  assert.equal((await store.search('OLD_EDIT_MARKER')).items[0].count, 2);
  store.rewrite(session.id, { revision: 0, keep: 0, message: { role: 'user', content: 'NEW_EDIT_MARKER 질문', timestamp: 9 } });
  // The earlier transcript is still on disk, in <id>.history/, and never read.
  const archived = readdirSync(join(directory, session.id + '.history'));
  assert.ok(readFileSync(join(directory, session.id + '.history', archived[0]), 'utf8').includes('OLD_EDIT_MARKER'));
  assert.deepEqual((await store.search('OLD_EDIT_MARKER')).items, []);
  assert.deepEqual((await store.search('KEPT_MARKER')).items, []);
  const edited = (await store.search('new_edit_marker')).items[0];
  assert.deepEqual([edited.matches[0].index, edited.matches[0].key], [0, messageKey(store.messages(session.id)[0])]);
  // A branch is its own conversation with its own copy at the same positions.
  const source = conversation(store, '분기 원본', [{ role: 'user', content: 'BRANCH_MARKER 질문' }, answer('BRANCH_MARKER 답변'), { role: 'user', content: '뒤 질문' }, answer('뒤 답변')]);
  const branch = store.branch(source.id, { revision: 0, index: 1 });
  const branched = (await store.search('BRANCH_MARKER')).items;
  assert.deepEqual(branched.map(item => [item.id, item.count, item.matches.map(match => match.index)]).sort(),
    [[source.id, 2, [1, 0]], [branch.id, 2, [1, 0]]].sort());
  assert.deepEqual(branched.find(item => item.id === branch.id).parent, { id: source.id, revision: 0, index: 1 });
  assert.deepEqual((await store.search('뒤 질문')).items.map(item => item.id), [source.id]);
  // A summary leaves its originals in the transcript, still found; the summary is not.
  store.append(source.id, { role: 'compaction', summary: 'COMPACT_SUMMARY', firstKept: 2 }, { atomic: true });
  assert.deepEqual((await store.search('BRANCH_MARKER')).items.find(item => item.id === source.id).matches.map(match => match.index), [1, 0]);
  assert.deepEqual((await store.search('COMPACT_SUMMARY')).items, []);
  // A message added later is found once it is stored; the earlier result is not reused.
  assert.deepEqual((await store.search('LATER_MARKER')).items, []);
  store.append(source.id, answer('LATER_MARKER 추가'));
  assert.deepEqual((await store.search('LATER_MARKER')).items[0].matches[0].index, 5);
  const before = JSON.stringify(await all(store, 'MARKER'));
  store.close();
  const reopened = new SessionStore(directory);
  assert.equal(JSON.stringify(await all(reopened, 'MARKER')), before);
  reopened.close();
});

test('a transcript that cannot be opened offers no body result; its title still matches', async () => {
  const { directory, store } = fresh();
  const session = conversation(store, 'BROKEN_TITLE', [{ role: 'user', content: 'BROKEN_BODY 질문' }]);
  appendFileSync(join(directory, session.id + '.jsonl'), '{"role":"user","content":"BROKEN_BODY 미완');
  assert.throws(() => store.messages(session.id), /Incomplete transcript record/);
  assert.deepEqual((await store.search('BROKEN_BODY')).items, []);
  assert.equal((await store.search('broken_title')).items[0].count, 0);
  store.close();
});

test('results come a page at a time in list order, go on from where a page ended, and yield while reading', async () => {
  const { store } = fresh();
  const ids = [];
  for (let index = 0; index < SEARCH_PAGE + 5; index++) ids.push(conversation(store, '대화 ' + index, [{ role: 'user', content: `PAGE_MARKER ${index}` }]).id);
  conversation(store, '다른 대화', [{ role: 'user', content: '일치 없음' }]);
  const order = store.ordered('desc').map(session => session.id).filter(id => ids.includes(id));
  const [first, second] = await all(store, 'page_marker');
  assert.equal(first.items.length, SEARCH_PAGE);
  assert.ok(first.next);
  assert.equal(second.items.length, 5);
  assert.equal(second.next, null);
  assert.deepEqual([...first.items, ...second.items].map(item => item.id), order);
  const oldest = (await all(store, 'page_marker', { order: 'asc' })).flatMap(page => page.items).map(item => item.id);
  assert.deepEqual(oldest, [...order].reverse());
  // Out of time, a page ends after the conversation it read; nothing repeats or is skipped.
  const slow = await all(store, 'page_marker', { budget: 0 });
  assert.ok(slow.length > SEARCH_PAGE && slow.every(page => page.items.length <= 1));
  assert.deepEqual(slow.flatMap(page => page.items).map(item => item.id), order);
  // Other work runs between conversations.
  let ticked = false;
  setImmediate(() => { ticked = true; });
  const running = store.search('page_marker');
  assert.equal(ticked, false);
  await running;
  assert.equal(ticked, true);
  // A stopped search answers nothing; a position that names no conversation is refused.
  const stopped = new AbortController(); stopped.abort();
  assert.equal(await store.search('page_marker', { signal: stopped.signal }), null);
  for (const after of ['', 'x', '1:../x', '12:' + 'z'.repeat(36)]) await assert.rejects(store.search('page_marker', { after }), error => error.code === 'request_failed');
  await assert.rejects(store.search('page_marker', { order: 'sideways' }), error => error.code === 'request_failed');
  store.close();
});

test('with many long conversations a page ends on time and the rest follows, without a match lost', async () => {
  const { directory, store } = fresh();
  // Questions as typed, answers in Markdown the renderer reads.
  const line = (text, turn) => JSON.stringify(turn % 2 ? answer('**굵게** `코드|조각` [링크](https://example.org/x) ' + text + '\n\n| 칸 | 값 |\n| --- | --- |\n| a | b |') : { role: 'user', content: text }) + '\n';
  const ids = [];
  for (let index = 0; index < 400; index++) {
    const session = store.create(model, '긴 대화 ' + index);
    appendFileSync(join(directory, session.id + '.jsonl'), Array.from({ length: 30 }, (_, turn) =>
      line(`내용 ${index}-${turn} ` + (index % 100 === 7 && turn === 29 ? 'NEEDLE_MARK ' : '') + '가나다라 마바사 '.repeat(50), turn)).join(''));
    ids.push(session.id);
  }
  const started = Date.now(), first = await store.search('needle_mark', { budget: 40 }), took = Date.now() - started;
  assert.ok(first.next, 'stopped before reading every conversation');
  assert.ok(took < 1500, `first page took ${took}ms`);
  const pages = await all(store, 'needle_mark', { budget: 40 });
  const found = pages.flatMap(page => page.items);
  assert.deepEqual(found.map(item => item.id).sort(), [7, 107, 207, 307].map(index => ids[index]).sort());
  assert.ok(found.every(item => item.count === 1 && item.matches[0].index === 29 && item.matches[0].role === 'assistant'));
  store.close();
});
