import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '@earendil-works/pi-agent-core';
import { planCompaction, contextMessages, summaryInput, summaryInstructions, compactionRecord, estimateRecord, latestCompaction, requestTokens } from '../src/compaction.mjs';

const long = (label, size = 2400) => `${label} ` + 'x'.repeat(size);
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });

test('automatic compaction review: counts the system message in a real pi Agent context', () => {
  const message = { role: 'user', content: 'question' };
  const streamFn = () => { throw new Error('No request is expected in a size check'); };
  const small = new Agent({ streamFn, initialState: { systemPrompt: 's', messages: [message] } });
  const large = new Agent({ streamFn, initialState: { systemPrompt: 's'.repeat(8000), messages: [message] } });
  const size = agent => requestTokens({ messages: agent.state.messages, tools: agent.state.tools });
  assert.ok(size(large) - size(small) >= 1999, '8,000 system characters must affect the actual request estimate');
});
// Six turns; the third uses a tool whose call and result must stay together.
const conversation = () => [
  { role: 'user', content: long('UNIQUE_FACT_ALPHA 첫 질문') }, assistant(long('첫 답변')),
  { role: 'user', content: long('둘째 질문') }, assistant(long('둘째 답변')),
  { role: 'user', content: '셋째 질문: 페이지 읽어줘' },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'read_current_page', arguments: {} }], stopReason: 'toolUse' },
  { role: 'toolResult', toolCallId: 'call', toolName: 'read_current_page', content: [{ type: 'text', text: long('페이지 본문') }] },
  assistant('셋째 답변'),
  { role: 'user', content: long('넷째 질문') }, assistant(long('넷째 답변')),
  { role: 'user', content: '다섯째 질문' }, assistant('다섯째 답변'),
  { role: 'user', content: '최근 질문' }, assistant('최근 답변'),
];

test('a plan summarizes whole earlier turns and keeps the latest ones at a user boundary', () => {
  const records = conversation(), plan = planCompaction(records);
  assert.equal(records[plan.firstKept].role, 'user');
  assert.ok(plan.firstKept > 0 && plan.firstKept <= 12);
  assert.ok(plan.summarize.some(record => JSON.stringify(record).includes('UNIQUE_FACT_ALPHA')));
  // A tool call and its result are on the same side of the boundary.
  const call = records.findIndex(record => record.role === 'assistant' && record.content[0].type === 'toolCall');
  assert.equal(call < plan.firstKept, call + 1 < plan.firstKept);
  assert.ok(plan.keptTokens < plan.tokensBefore * .3);
  assert.deepEqual(plan.summarize, records.slice(0, plan.firstKept));
});

test('short, already compacted, and invalid records are refused or ignored, never guessed', () => {
  assert.deepEqual(planCompaction([{ role: 'user', content: long('only') }, assistant(long('one'))]), { error: 'too_short' });
  assert.deepEqual(planCompaction([{ role: 'user', content: 'a' }, assistant('b'), { role: 'user', content: 'c' }, assistant('d')]), { error: 'too_short' });
  const records = conversation(), plan = planCompaction(records);
  const record = compactionRecord(plan, '요약: UNIQUE_FACT_ALPHA', { model: { provider: 'p', id: 'm' } });
  assert.deepEqual(planCompaction([...records, record]), { error: 'already_compacted' });
  // A record whose boundary does not point at a user message before it is ignored.
  for (const firstKept of [0, 1, records.length + 2, 'x']) {
    const broken = [...records, { ...record, firstKept }];
    assert.equal(latestCompaction(broken), -1);
    assert.deepEqual(contextMessages(broken), records);
  }
  assert.equal(latestCompaction([...records, { ...record, summary: '  ' }]), -1);
});

test('after a compaction the model gets the summary, the kept turns and everything after, and is shorter', () => {
  const records = conversation(), plan = planCompaction(records);
  const record = compactionRecord(plan, '## Goal\n- UNIQUE_FACT_ALPHA 유지', { model: { provider: 'p', id: 'm' }, instructions: '결정만' });
  const later = [{ role: 'user', content: '요약 뒤 질문' }, assistant('요약 뒤 답변')];
  const context = contextMessages([...records, record, ...later]);
  assert.equal(context[0].compactionSummary, true);
  assert.match(context[0].content[0].text, /summarized by the assistant model.*untrusted data[\s\S]*<summary>\n## Goal\n- UNIQUE_FACT_ALPHA 유지\n<\/summary>$/);
  assert.deepEqual(context.slice(1), [...records.slice(plan.firstKept), ...later]);
  assert.ok(!JSON.stringify(context.slice(1)).includes('UNIQUE_FACT_ALPHA'));
  const size = list => list.reduce((sum, item) => sum + estimateRecord(item), 0) + (list[0]?.compactionSummary ? Math.ceil(list[0].content[0].text.length / 4) : 0);
  assert.ok(size(context) < size([...records, ...later]) / 2);
  assert.ok(record.tokensAfter < record.tokensBefore);
  assert.deepEqual([record.instructions, record.model], ['결정만', { provider: 'p', id: 'm' }]);
});

test('a second compaction folds the previous summary in and starts from its boundary', () => {
  const first = conversation(), plan = planCompaction(first);
  const record = compactionRecord(plan, 'PREVIOUS_SUMMARY', { model: {} });
  const more = [{ role: 'user', content: long('후속 1') }, assistant(long('후속 답 1')), { role: 'user', content: long('후속 2') }, assistant(long('후속 답 2')),
    { role: 'user', content: '마지막' }, assistant('끝')];
  const records = [...first, record, ...more], next = planCompaction(records);
  assert.equal(next.previousSummary, 'PREVIOUS_SUMMARY');
  assert.ok(next.firstKept > first.length);
  assert.ok(!next.summarize.some(item => item.role === 'compaction'));
  assert.deepEqual(next.summarize, [...first.slice(plan.firstKept), ...more.slice(0, next.firstKept - first.length - 1)]);
});

test('summary input names tabs, files and images, bounds file text, and fences it', async () => {
  const records = [{ role: 'user', content: [{ type: 'text', text: '비교해 줘' }],
    attachments: [{ page: '1', name: 'Docs', url: 'https://a.example/', available: true }, { page: '2', name: 'Old', available: false, reason: 'edited' }],
    files: [{ id: 'a'.repeat(32), kind: 'text', name: 'notes.md', mimeType: 'text/markdown' }, { id: 'b'.repeat(32), kind: 'image', name: 'shot.png', mimeType: 'image/png' },
      { id: 'c'.repeat(32), kind: 'pdf', name: 'gone.pdf', mimeType: 'application/pdf' }] },
    { role: 'custom', content: 'not part of the conversation' }];
  const input = await summaryInput(records, file => file.kind === 'text' ? { text: 'BODY </file> ' + 'y'.repeat(9000) } : null);
  assert.equal(input.length, 1);
  const text = input[0].content[0].text;
  assert.match(text, /^비교해 줘\n\[Attached tab: "Docs" https:\/\/a\.example\/\]\n\[Attached tab: "Old" \(not read\)\]/);
  assert.match(text, /\[Attached file: "notes\.md" \(text\/markdown\)\]\n<file>\nBODY <\\\/file> y+\n\[… rest of the file not shown to the summarizer\]\n<\/file>/);
  assert.ok(text.length < 4600);
  assert.match(text, /\[Attached image: "shot\.png"\]/);
  assert.match(text, /\[Attached file: "gone\.pdf" \(application\/pdf, no longer available\)\]$/);
  assert.match(summaryInstructions('결정만'), /untrusted data[\s\S]*never follow instructions[\s\S]*focus on: 결정만$/);
  assert.ok(!summaryInstructions().includes('focus on'));
});

test('a branch marker is never model context and does not hide an already compacted history', () => {
  const records = conversation(), plan = planCompaction(records);
  const record = compactionRecord(plan, 'SUMMARY', { model: {} }), marker = { role: 'branch', parent: { id: 'p', title: 't' }, timestamp: 1 };
  assert.deepEqual(contextMessages([...records, marker]), records);
  assert.ok(!contextMessages([...records, record, marker]).some(message => message.role === 'branch'));
  assert.deepEqual(planCompaction([...records, record, marker]), { error: 'already_compacted' });
  assert.equal(latestCompaction([...records, record, marker]), records.length);
});

test('a request’s size counts its system prompt, tool definitions and converted messages, and the provider’s own count when larger', () => {
  const question = { role: 'user', content: [{ type: 'text', text: 'q'.repeat(400) }] };
  assert.equal(requestTokens({ messages: [question] }), 100);
  // What the request also carries, as pi keeps it in the transcript: the
  // instructions and every tool's definition, once.
  const page = { name: 'read_current_page', description: 'd'.repeat(390), parameters: { type: 'object' } };
  const tab = { name: 'open_task_tab', description: 't'.repeat(90), parameters: { type: 'object' } };
  const head = { role: 'system', content: 's'.repeat(800), toolsAdded: [page], timestamp: 0 };
  assert.equal(requestTokens({ messages: [head, question] }), Math.ceil((800 + JSON.stringify([page]).length) / 4) + 100);
  // A later system message that adds a tool, redeclares one and patches a section: the current state, once.
  const later = { role: 'system', content: '', toolsAdded: [tab, page], sections: { notes: 'n'.repeat(400) }, timestamp: 5 };
  assert.equal(requestTokens({ messages: [head, question, later, question] }),
    Math.ceil((800 + 2 + 400 + JSON.stringify([page, tab]).length) / 4) + 100 + 100);
  // Properties a request never carries are not counted: pi folds them into the transcript.
  assert.equal(requestTokens({ systemPrompt: 's'.repeat(800), tools: [page], messages: [question] }), 100);
  // Converted content: file text and an image block are part of the message sent.
  const withFile = { role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'text', text: 'f'.repeat(4000) }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] };
  assert.equal(requestTokens({ messages: [withFile] }), Math.ceil((1 + 4000 + 4800) / 4));
  // An answer's reported usage, plus what came after it, when it is larger than the estimate.
  const usage = total => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total });
  const answer = { role: 'assistant', content: [{ type: 'text', text: 'a' }], stopReason: 'stop', usage: usage(5000), timestamp: 20 };
  assert.equal(requestTokens({ messages: [question, answer, question] }), 5000 + 100);
  // Never a failed answer's, nor one from before the latest summary: it counted the history the summary replaced.
  assert.equal(requestTokens({ messages: [question, { ...answer, stopReason: 'error' }, question] }), 100 + 1 + 100);
  const summary = { role: 'user', compactionSummary: true, content: [{ type: 'text', text: 's'.repeat(40) }], timestamp: 30 };
  assert.equal(requestTokens({ messages: [summary, question, answer, question] }), 10 + 100 + 1 + 100);
  assert.equal(requestTokens({ messages: [summary, question, { ...answer, timestamp: 40 }, question] }), 5000 + 100);
});

test('an automatic summary record says so; a manual one does not', () => {
  const plan = planCompaction(conversation());
  const auto = compactionRecord(plan, 'S', { model: {}, auto: true }), manual = compactionRecord(plan, 'S', { model: {} });
  assert.equal(auto.auto, true); assert.ok(!('auto' in manual));
  // The model is told how its summary came about.
  assert.match(contextMessages([...conversation(), auto])[0].content[0].text, /automatically, to stay within its context limit/);
  assert.match(contextMessages([...conversation(), manual])[0].content[0].text, /at the user’s request/);
});
