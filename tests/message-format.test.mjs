import test from 'node:test';
import assert from 'node:assert/strict';
import { safeLink, createEnterGuard, tableCells, appendMentionText, appendMessageText, shownText, shownMessageText, shownMatches } from '../src/panel/message-format.mjs';

test('message links reject executable protocols, hidden control characters and credentials', () => {
  for (const value of ['javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,hi', 'file:///tmp/x', '//example.org', 'https://user:password@example.org', 'https://example.org/\u0000']) {
    assert.equal(safeLink(value), null, value);
  }
  assert.equal(safeLink('https://example.org/a?q=1#b'), 'https://example.org/a?q=1#b');
});

test('IME confirmation does not send; a subsequent Enter sends and Shift Enter remains a newline', () => {
  let time = 0; const guard = createEnterGuard(() => time), enter = { key: 'Enter' };
  assert.equal(guard.shouldSubmit(enter), true);
  guard.start(); assert.equal(guard.shouldSubmit(enter), false);
  guard.end(); assert.equal(guard.shouldSubmit(enter), false);
  time = 101; assert.equal(guard.shouldSubmit(enter), true);
  assert.equal(guard.shouldSubmit({ ...enter, keyCode: 229 }), false);
  assert.equal(guard.shouldSubmit({ ...enter, isComposing: true }), false);
  assert.equal(guard.shouldSubmit({ ...enter, shiftKey: true }), false);
});

test('table cells retain escaped pipes and code-span pipes without splitting their contents', () => {
  assert.deepEqual(tableCells('| a | b |'), ['a', 'b']);
  assert.deepEqual(tableCells('a | `b|c` | d\\|e'), ['a', '`b|c`', 'd|e']);
  assert.equal(tableCells('ordinary text'), null);
});

test('sent @ tokens link only to tabs that were read; other text stays inert', () => {
  const doc = { createElement: tag => ({ tag, children: [], dataset: {}, ownerDocument: doc, append(...nodes) { this.children.push(...nodes); } }) };
  const parent = doc.createElement('article');
  appendMentionText(parent, '@Example Domain 와 @Example 비교 <img src=x> @Gone', [
    { name: 'Example', url: 'https://example.org/', available: true },
    { name: 'Example Domain', url: 'https://example.com/', available: true },
    { name: 'Gone', url: 'javascript:alert(1)', available: true },
  ]);
  const parts = parent.children[0].children;
  assert.deepEqual(parts.filter(part => typeof part === 'object').map(part => [part.tag, part.textContent, part.href || null]),
    [['a', '@Example Domain', 'https://example.com/'], ['a', '@Example', 'https://example.org/'], ['span', '@Gone', null]]);
  assert.ok(parts.includes(' 비교 <img src=x> '));
  assert.equal(parts.find(part => part.textContent === '@Gone').dataset.state, 'unavailable');
  const duplicate = doc.createElement('article');
  appendMentionText(duplicate, '@Same @Same', [
    { name: 'Same', url: 'https://first.example/', available: true },
    { name: 'Same', url: 'https://second.example/', available: true },
  ]);
  assert.equal(duplicate.children[0].children.filter(part => typeof part === 'object').length, 2);
  assert.ok(duplicate.children[0].children.every(part => typeof part !== 'object' || !part.href));
});

// A stand-in for the browser's DOM as the panel uses it: appended strings and
// textContent become text nodes; a copy button sits in each code block header.
class TestText { constructor(data) { this.nodeType = 3; this.data = data; } }
class TestElement {
  constructor(name, doc) { this.nodeType = 1; this.localName = name; this.ownerDocument = doc; this.childNodes = []; this.className = ''; this.style = {}; this.dataset = {}; }
  append(...nodes) { for (const node of nodes) this.childNodes.push(typeof node === 'string' ? new TestText(node) : node); }
  set textContent(value) { this.childNodes = value === '' ? [] : [new TestText(String(value))]; }
  get textContent() { return this.childNodes.map(node => node.nodeType === 3 ? node.data : node.textContent).join(''); }
  setAttribute() {}
}
function shownRow(texts, markdown = true) {
  const doc = { createElement: name => new TestElement(name, doc) }, row = doc.createElement('article');
  for (const text of [texts].flat()) appendMessageText(row, text, { markdown, onCopy: () => {} });
  return shownText(row.childNodes);
}
// Every text node in display order, as a reader sees the message.
const textNodes = node => node.nodeType === 3 ? [node] : node.childNodes.flatMap(textNodes);
const covered = matches => matches.map(parts => parts.map(part => part.node.data.slice(part.start, part.end)));
const answer = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
const collapse = text => text.replace(/\s+/gu, ' ').trim();

test('search reads an answer as the renderer shows it: literal code and pipes, emphasis without its marks, unsafe links and images as written, never a link target, code label or button', () => {
  for (const [markdown, shown] of [
    ['명령은 `a|b` 입니다.', '명령은 a|b 입니다.'],
    ['*기울임* 뒤 문장', '기울임 뒤 문장'],
    ['```sh\na|b\n```', 'a|b'],
    ['원문 KEEP__LITERAL', '원문 KEEP__LITERAL'],
    ['![설명](https://example.org/IMAGE_SHOWN)', '![설명](https://example.org/IMAGE_SHOWN)'],
    ['[링크 글](https://example.org/HIDDEN) 뒤', '링크 글 뒤'],
    ['[위험](javascript:alert(1)) 뒤', '[위험](javascript:alert(1)) 뒤'],
    ['[계정](https://user:pw@example.org/) 뒤', '[계정](https://user:pw@example.org/) 뒤'],
    ['| 열 | 값 |\n| --- | ---: |\n| a\\|b | `c|d` 끝 |', '열 값 a|b c|d 끝'],
    ['**굵게 *안쪽* 끝** 그리고 ***셋***', '*굵게 안쪽 끝 그리고 셋*'],
    ['# 제목\n- 하나\n- 둘\n3. 셋\n> 인용\n문단 줄\n이어진 줄', '제목 하나 둘 셋 인용 문단 줄 이어진 줄'],
    ['OLD_EDIT_MARKER __굵게__ _기울임_', 'OLDEDITMARKER 굵게 기울임'],
    ['```LABEL_ONLY\n코드 내용\n```', '코드 내용'],
  ]) {
    const record = answer(markdown), rendered = shownRow(markdown);
    assert.equal(shownMessageText(record), shown, markdown);
    // What the panel's DOM shows, with its copy buttons, reads the same.
    assert.equal(collapse(rendered.text), shown, markdown);
    // Each shown word is found in the rendered message, exactly where it is.
    for (const word of shown.split(' ')) assert.ok(covered(shownMatches(rendered, word)).some(parts => parts.join('') === word), word);
  }
  for (const hidden of ['HIDDEN', 'LABEL_ONLY', '복사', '**', 'sh']) {
    for (const markdown of ['[링크 글](https://example.org/HIDDEN) 뒤', '```LABEL_ONLY\n코드 내용\n```', '```sh\na|b\n```', '**굵게**']) {
      assert.deepEqual(shownMatches(shownRow(markdown), hidden), [], hidden + ' in ' + markdown);
    }
  }
  // A question with @ tabs shows its typed text with mention links: the same text.
  const doc = { createElement: name => new TestElement(name, doc) }, question = doc.createElement('article');
  appendMentionText(question, '@Example Domain 비교 **그대로**', [{ name: 'Example Domain', url: 'https://example.com/', available: true }]);
  assert.equal(collapse(shownText(question.childNodes).text), shownMessageText({ role: 'user', content: '@Example Domain 비교 **그대로**' }));
  // A question is shown as typed; so is an answer past the renderer's size
  // limits (the whole text, or one paragraph's inline marks).
  assert.equal(shownMessageText({ role: 'user', content: '**굵게** `코드`\n\n- 목록' }), '**굵게** `코드` - 목록');
  const huge = '**RAW_BOLD** '.repeat(8000);
  assert.equal(shownMessageText(answer(huge)), collapse(huge));
  assert.equal(collapse(shownRow(huge).text), collapse(huge));
  const wide = 'a'.repeat(20001) + ' **b**';
  assert.ok(shownMessageText(answer(wide)).endsWith(' **b**'));
  assert.ok(collapse(shownRow(wide).text).endsWith(' **b**'));
  // A message's text blocks are read in order, each rendered on its own.
  assert.equal(shownMessageText({ role: 'assistant', content: [{ type: 'text', text: '`첫` 블록' }, { type: 'thinking', thinking: '생각' }, { type: 'text', text: '둘째 *블록*' }] }), '첫 블록 둘째 블록');
  for (const record of [{ role: 'toolResult', content: [{ type: 'text', text: 'x' }] }, { role: 'compaction', summary: 'x' }, null]) assert.equal(shownMessageText(record), '');
});

test('a match maps to the rendered text nodes it covers: across paragraphs, list items, table cells and inline marks, past a code label, and in decomposed text', () => {
  const across = (markdown, query) => covered(shownMatches(shownRow(markdown), query));
  assert.deepEqual(across('첫 문단 끝말\n\n둘째 문단 첫말', '끝말 둘째'), [['끝말', '둘째']]);
  assert.deepEqual(across('- 목록 첫째 항목\n- 목록 둘째 항목', '첫째 항목 목록 둘째'), [['첫째 항목', '목록 둘째']]);
  assert.deepEqual(across('| 왼쪽 | 오른쪽 |\n| --- | --- |\n| 셀 a\\|b | `c|d` 끝셀 |', 'a|b c|d 끝셀'), [['a|b', 'c|d', ' 끝셀']]);
  assert.deepEqual(across('**굵**게 이어짐', '굵게'), [['굵', '게']]);
  // The block's label and copy button sit between the two; only the text is covered.
  assert.deepEqual(across('앞 문장\n\n```sh\nx9|y9\n```', '문장 x9|y9'), [['문장', 'x9|y9']]);
  // Words never run across blocks; white space in a query matches any between them.
  assert.deepEqual(across('끝말\n\n둘째', '끝말둘째'), []);
  assert.deepEqual(across('A.B 와 a.b, a\n\n.b', 'a.b'), [['A.B'], ['a.b']]);
  // Stored decomposed (NFD), queried composed: whole characters are covered.
  const decomposed = shownRow(['분해된 한글 검사'.normalize('NFD'), '끝 문단']);
  const [parts] = shownMatches(decomposed, '한글 검사 끝');
  assert.deepEqual(parts.map(part => part.node.data.slice(part.start, part.end).normalize('NFC')), ['한글 검사', '끝']);
  assert.equal(parts[0].node.data.slice(parts[0].start, parts[0].end), '한글 검사'.normalize('NFD'));
  const mixed = shownRow('조합 ' + '한글'.normalize('NFD') + ' 섞임 é̃ 끝');
  assert.deepEqual(covered(shownMatches(mixed, '한글 섞임')).map(parts => parts.map(text => text.normalize('NFC'))), [['한글 섞임']]);
  assert.deepEqual(covered(shownMatches(mixed, 'é̃ 끝')).map(parts => parts.map(text => text.normalize('NFC'))), [['é̃ 끝'.normalize('NFC')]]);
  // At most 50 matches; none in nothing.
  assert.equal(shownMatches(shownRow('x '.repeat(80)), 'x').length, 50);
  assert.equal(shownMatches(shownRow('x '.repeat(80)), 'x', 3).length, 3);
  assert.deepEqual(shownMatches(shownText([]), 'x'), []);
  // Every rendered text node is read, in order, except the code block's header.
  const markdown = '### 제목\n**굵은** 답변과 `코드`\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n\n- 항목';
  const doc = { createElement: name => new TestElement(name, doc) }, row = doc.createElement('article');
  appendMessageText(row, markdown, { onCopy: () => {} });
  const outside = node => node.nodeType === 3 ? [node] : node.className === 'code-header' ? [] : node.childNodes.flatMap(outside);
  assert.deepEqual(shownText(row.childNodes).pieces.map(piece => piece.node), outside(row).filter(node => node.data));
  assert.ok(textNodes(row).some(node => node.data === '복사') && textNodes(row).some(node => node.data === 'js'));
  assert.equal(collapse(shownText(row.childNodes).text), shownMessageText(answer(markdown)));
});
