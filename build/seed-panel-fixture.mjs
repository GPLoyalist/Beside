// Writes only a newly created verifier profile. No account or provider requests.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
const [resources, directory, compactBase] = process.argv.slice(2);
const { SessionStore } = await import(pathToFileURL(join(resources, 'src/store.mjs')));
const { ModelRuntime } = await import(pathToFileURL(join(resources, 'src/runtime.mjs')));
const runtime = new ModelRuntime();
const selected = runtime.catalog().find(item => item.provider === 'openai');
const model = { provider: selected.provider, id: selected.id };
const store = new SessionStore(directory);
// Automatic compaction on the verifier's loopback test model (build/verify-entry.mjs
// reads verify-model.json only in the headless test copy). Its 16,000-token window keeps
// requests under 12,000 estimated tokens; six turns of about 2,000 each, with the
// app's instructions and tools, pass that with the next question. The first turn
// is named so the requests show what was summarized; one conversation's summary
// request is refused by the test server. Seeded first, so the conversations
// the other checks open stay the most recent.
const compacting = {};
if (compactBase) {
  writeFileSync(join(directory, 'verify-model.json'), JSON.stringify({ baseUrl: compactBase, contextWindow: 16000, auth: true }), { mode: 0o600 });
  const fixtureModel = { provider: 'groq', id: 'beside-verify-small' };
  for (const [key, title, marker] of [['compact', 'UI 검사 · 자동 요약', 'AUTO_FIRST_TURN'], ['failing', 'UI 검사 · 자동 요약 실패', 'AUTO_FIRST_TURN AUTO_FAIL_PROBE']]) {
    const session = store.create(fixtureModel, title);
    for (let index = 1; index <= 6; index++) {
      store.append(session.id, { role: 'user', content: `${index === 1 ? marker + ' ' : ''}자동 요약 검사 질문 ${index} ` + '질문 내용 '.repeat(660) });
      store.append(session.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `자동 요약 검사 답변 ${index} ` + '답변 내용 '.repeat(660) }] });
    }
    compacting[key] = session.id;
  }
}
// CLI read checks use this same new profile and the panel's own store. Hidden
// markers stay in non-display fields; no account, file or provider is consulted.
const cliRead = {};
const cliQuestion = '  CLI_READ_QUESTION 한글자료\n\n그대로 보존';
const cliAnswer = 'CLI_READ_ANSWER **굵은 답변**\n\n[표시 링크](https://example.invalid/CLI_READ_HIDDEN_LINK)';
const hidden = 'CLI_READ_PRIVATE_PAYLOAD';
const cliSession = store.create(model, 'CLI 조회 · 질문과 답변');
store.append(cliSession.id, { role: 'user', content: cliQuestion });
store.append(cliSession.id, { role: 'assistant', stopReason: 'stop', content: [
  { type: 'text', text: cliAnswer }, { type: 'thinking', thinking: hidden + '_THINKING', thinkingSignature: hidden + '_ENCRYPTED' }],
  diagnostics: { token: hidden + '_TOKEN' } });
cliRead.session = cliSession.id;
cliRead.branch = store.branch(cliSession.id, { index: 1, revision: 0 }).id;
store.append(cliSession.id, { role: 'toolResult', content: [{ type: 'text', text: hidden + '_TOOL' }], details: { path: '/synthetic/' + hidden } });
store.append(cliSession.id, { role: 'compaction', summary: hidden + '_SUMMARY', timestamp: 1 }, { atomic: true });
store.append(cliSession.id, { role: 'user', content: 'CLI_READ_AFTER_COMPACTION' });
store.append(cliSession.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'CLI_READ_LONG_' + '가'.repeat(17000) }] });
const cliEdited = store.create(model, 'CLI 조회 · 수정');
store.append(cliEdited.id, { role: 'user', content: hidden + '_ARCHIVED' });
store.rewrite(cliEdited.id, { revision: 0, keep: 0, message: { role: 'user', content: 'CLI_READ_EDITED' } });
cliRead.edited = cliEdited.id;
const cliOversize = store.create(model, 'CLI 조회 · 읽기 한도');
store.append(cliOversize.id, { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }] });
cliRead.oversize = cliOversize.id;
// Conversation search: an answer early in a long conversation and a question
// near its end carry the markers the hub check looks for. Never sent to a model.
const searched = store.create(model, 'UI 검사 · 본문 검색');
for (let index = 1; index <= 12; index++) {
  store.append(searched.id, { role: 'user', content: `본문 검색 질문 ${index}` + (index === 10 ? ' · 이동 표식 SEARCH_ASK_PROBE' : '') });
  store.append(searched.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `본문 검색 답변 ${index}\n\n` +
    (index === 2 ? '찾을 문장: **SEARCH_PROBE** (50%+α) [끝] 이후 설명.\n\n' : '') + '이 문단은 검색 위치를 검사하기 위한 가짜 내용입니다. '.repeat(6) }] });
}
// Search reads what the panel shows: an answer with the Markdown forms the
// renderer keeps literal or drops, phrases that run across its blocks and text
// stored decomposed (NFD); an answer taller than the panel with its match near
// the end; a code line wider than it with its match at the end.
const shown = store.create(model, 'UI 검사 · 표시 검색');
store.append(shown.id, { role: 'user', content: '표시 검색 질문' });
store.append(shown.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: [
  '명령은 `p7|q7` 이고 *기울어진 검사문* 바로 뒤에 원문 KEEP__SHOWN 이 있어요.', '[안전한 링크](https://example.org/hidden-dest-probe)도 있어요.',
  '![그림 설명](https://example.org/IMAGE_SHOWN_PROBE)', '```sh\nx9|y9 코드 내용\n```', '| 왼쪽 열 | 오른쪽 열 |\n| --- | --- |\n| 셀 a\\|b | `c|d` 끝셀 |',
  '- 목록 첫째 항목\n- 목록 둘째 항목', '첫 문단 끝말', '둘째 문단 첫말', '분해된 한글 검사 문장'.normalize('NFD'),
].join('\n\n') }] });
store.append(shown.id, { role: 'user', content: '긴 답변 질문' });
store.append(shown.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: Array.from({ length: 60 }, (_, index) =>
  `긴 답변 문단 ${index + 1}. 이 문단은 답변 높이를 만들기 위한 가짜 내용입니다.` + (index === 52 ? ' 끝 근처 표식 TALL-TARGET-PROBE 입니다.' : '')).join('\n\n') }] });
store.append(shown.id, { role: 'user', content: '넓은 코드 질문' });
store.append(shown.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text:
  '아래 코드는 한 줄이 깁니다.\n\n```text\n' + 'wide_line_filler '.repeat(24) + 'WIDE-CODE-PROBE\n```' }] });
const short = store.create(model, 'UI 검사 · 표와 코드');
store.append(short.id, { role: 'user', content: '두 연결 방식을 표로 비교하고 예시 코드를 보여줘.' });
store.append(short.id, { role: 'toolResult', toolName: 'read_current_page', content: [],
  details: { title: '검사용 문서', url: 'https://example.org/docs' } });
store.append(short.id, { role: 'assistant', stopReason: 'stop', content: [
  { type: 'thinking', thinking: '이 내용은 화면 검사용 가짜 대화입니다.' },
  { type: 'text', text: '### 연결 방식 비교\n**필요한 방식**을 선택하세요. 아래는 화면 검사용 예시입니다.\n\n| 항목 | 구독 연결 | 로컬 연결 |\n| --- | --- | --- |\n| 모델 | 계정 모델 | 지정한 모델 |\n| 설정 | 로그인 | API 주소 |\n\n```js\nconst message = "안녕하세요";\nconsole.log(message);\n```\n\n- 모델은 대화마다 선택합니다.\n- [검사용 문서](https://example.org/docs)를 확인하세요.' },
] });
const long = store.create(model, 'UI 검사 · 긴 대화');
for (let index = 1; index <= 25; index++) {
  store.append(long.id, { role: 'user', content: `검사용 질문 ${index}` });
  store.append(long.id, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `검사용 답변 ${index}\n\n이 문장은 긴 대화의 스크롤 위치를 검사하기 위한 가짜 내용입니다.` }] });
}
store.close(); await runtime.close();
console.log(JSON.stringify({ short: short.id, long: long.id, searched: searched.id, shown: shown.id, ...compacting, cliRead }));
