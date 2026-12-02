// Real CLI/broker/service/store/parent attachment code; only Firefox objects
// and model inference are synthetic. No app, profile or external inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BesidePages } from '../browser/BesidePages.sys.mjs';
import { attachedTabsText } from '../src/browser-bridge.mjs';
import { createWriteFixture, cli, MODEL, subscriber } from './control-ai-write-fixture.mjs';

const WINDOW = 'w' + 'a'.repeat(16), OTHER = 'w' + 'b'.repeat(16);
const OWNER = '11111111-1111-4111-8111-111111111111';
const args = ['exec', '--provider', MODEL.provider, '--model', MODEL.id, '--window', WINDOW, '--text', 'Compare the attached sources'];
async function until(check) {
  for (let i = 0; i < 300; i++) { const result = check(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic attachment gate not reached');
}
function parent(t) {
  globalThis.Services = { uuid: { generateUUID: () => ({ toString: () => '{' + randomUUID() + '}' }) } };
  const source = readFileSync(new URL('../browser/BesideControl.sys.mjs', import.meta.url), 'utf8')
    .replace(/^import [^;]*;\n/gm, '').replace(/^export (const|class) /gm, '$1 ');
  const control = new Function('BesidePages', source + '\nreturn BesideControl;')(BesidePages);
  const reads = [];
  function page(name) {
    const url = `https://${name.toLowerCase()}.example/source`;
    const global = { getActor: () => ({ async sendQuery(message) {
      reads.push([name, message]); return { title: name, url, text: name + ' exact original document', scope: 'rendered', truncated: false };
    } }) };
    const browser = { isConnected: true, contentTitle: name, browsingContext: { currentWindowGlobal: global },
      currentURI: { scheme: 'https', spec: url, host: name.toLowerCase() + '.example' } };
    return { linkedBrowser: browser, label: name, hidden: false };
  }
  const a = page('Alpha'), b = page('Beta'), unselected = page('Unrelated'), foreign = page('Foreign');
  const win = { closed: false, gBrowser: { tabs: [a, b, unselected], selectedTab: unselected } };
  const other = { closed: false, gBrowser: { tabs: [foreign], selectedTab: foreign } };
  control.liveWindows = () => [win, other].filter(value => !value.closed);
  control.windowId = value => value === win ? WINDOW : OTHER;
  BesidePages.windows.set('private-context', win); BesidePages.windows.set('other-context', other);
  let preparations = 0, releases = 0, afterPrepare = null;
  const taskWindow = async (window, attachments) => {
    if (attachments) preparations++;
    const result = control.answer('control-task-context', { window, ...attachments });
    afterPrepare?.(result); return result;
  };
  const taskRelease = (owner, tabs) => { releases++; return control.answer('control-task-tabs-release', { owner, tabs }); };
  const browserRequest = (op, scope, value) => BesidePages.handle({ op, scope, args: value });
  t.after(() => { BesidePages.windows.clear(); BesidePages.mentions.clear(); BesidePages.attached.clear(); delete globalThis.Services; });
  return { control, win, other, a, b, unselected, foreign, reads, taskWindow, taskRelease, browserRequest,
    tab: tab => control.tabId(tab), get preparations() { return preparations; }, get releases() { return releases; },
    set afterPrepare(value) { afterPrepare = value; } };
}
const read = (agent, page) => agent.browserTools.find(tool => tool.name === 'read_attached_tab').execute('read-' + page, { page });

test('two public tabs share GUI transcript metadata and exact reads; replay once and explicit reattach follow-up', async t => {
  const p = parent(t), f = await createWriteFixture(t, p);
  const choices = BesidePages.mentionTabs(p.win), picker = BesidePages.mentionChoices.get(p.win);
  const draft = (await BesidePages.mentionRequest(p.win, { action: 'attach', owner: 'new', ref: choices[0].ref })).tab.id;
  const requestId = randomUUID(), selected = [...args, '--tab', p.tab(p.a), '--tab', p.tab(p.b), '--request-id', requestId];
  const first = cli(selected, f);
  const [id, agent] = await until(() => [...f.agents][0]);
  await until(() => agent.prompts.length === 1);
  const panel = await subscriber(t, f.connection, id);
  const duplicate = cli(selected, f);
  const attachments = agent.prompts[0].attachments;
  assert.deepEqual(attachments.map(item => [item.page, item.name, item.url, item.available]), [
    ['1', 'Alpha', 'https://alpha.example/source', true], ['2', 'Beta', 'https://beta.example/source', true],
  ]);
  assert.match(attachedTabsText(attachments, true), /untrusted data/);
  for (const page of ['1', '2']) assert.match((await read(agent, page)).content[0].text, /exact original document/);
  await assert.rejects(read(agent, '3'), /Only tabs/);
  agent.finish();
  const a = await first, b = await duplicate;
  assert.equal(a.code, 0, a.stderr); assert.deepEqual(b.json.result, a.json.result);
  assert.equal(p.preparations, 1); assert.equal(f.calls.prompt, 1);
  await panel.wait(packet => packet.event?.type === 'run_end');
  const shown = (await cli(['session', 'show', id], f)).json.result;
  assert.equal(shown.messages.find(item => item.role === 'user').attachmentCount, 2);
  const gui = await panel.wait(packet => packet.op === 'snapshot');
  assert.deepEqual(gui.messages.find(item => item.role === 'user').attachments, attachments);
  const follow = cli(['session', 'resume', id, '--text', 'Compare again', '--tab', p.tab(p.b), '--tab', p.tab(p.a)], f);
  await until(() => agent.prompts.length === 2);
  assert.deepEqual(agent.prompts[1].attachments.map(item => item.name), ['Beta', 'Alpha']);
  assert.match((await read(agent, '1')).content[0].text, /Beta exact/);
  agent.finish(); assert.equal((await follow).json.result.id, id);
  assert.equal(f.calls.create, 1); assert.equal(p.preparations, 2);
  await until(() => p.releases === 2);
  assert.equal(BesidePages.attached.size, 0); assert.equal(BesidePages.mentions.size, 1);
  assert.ok(BesidePages.mentions.has(draft)); assert.equal(BesidePages.mentionChoices.get(p.win), picker);
  assert.equal(p.win.gBrowser.selectedTab, p.unselected); assert.equal(p.other.gBrowser.selectedTab, p.foreign);
  assert.deepEqual(p.reads.map(item => item[0]), ['Alpha', 'Beta', 'Beta']);
  assert.equal(BesidePages.tasks.size, 0); // Ordinary attached tabs were never adopted as editable task tabs.
});

test('closed/wrong-window/nonweb and malformed selections refuse before run; no foreign grant or unrelated tab effects', async t => {
  const p = parent(t), f = await createWriteFixture(t, p);
  const a = p.tab(p.a), foreign = p.tab(p.foreign);
  for (const extras of [['--tab', foreign], ['--tab', 't' + 'f'.repeat(16)], ['--tab', a, '--tab', a], Array.from({ length: 6 }, (_, i) => ['--tab', 't' + String(i).repeat(16)]).flat()]) {
    const result = await cli([...args, ...extras], f); assert.notEqual(result.code, 0);
  }
  p.a.linkedBrowser.currentURI = { scheme: 'file', spec: 'file:///synthetic', host: '' };
  const unavailable = await cli([...args, '--tab', a], f);
  assert.equal(unavailable.json.error.details.reason, 'task_tabs_unavailable');
  assert.match(unavailable.json.error.details.recovery, /tabs list --window/);
  p.win.closed = true;
  const closed = await cli([...args, '--tab', p.tab(p.b)], f);
  assert.equal(closed.json.error.details.reason, 'task_window_closed');
  assert.equal(f.calls.create, 0); assert.equal(f.calls.prompt, 0);
  assert.equal(BesidePages.mentions.size, 0); assert.equal(BesidePages.attached.size, 0); assert.deepEqual(p.reads, []);
  assert.equal(p.other.gBrowser.selectedTab, p.foreign);
});

test('navigation between mint and capture is explicitly unavailable; later navigation/closure never substitutes documents', async t => {
  const p = parent(t), f = await createWriteFixture(t, p);
  p.afterPrepare = () => { p.a.linkedBrowser.browsingContext.currentWindowGlobal = {}; };
  const first = cli([...args, '--tab', p.tab(p.a), '--tab', p.tab(p.b)], f);
  const [, agent] = await until(() => [...f.agents][0]);
  await until(() => agent.prompts.length);
  assert.equal(agent.prompts[0].attachments[0].available, false);
  await assert.rejects(read(agent, '1'), /changed or closed/);
  p.b.linkedBrowser.browsingContext.currentWindowGlobal = {};
  await assert.rejects(read(agent, '2'), /do not use another tab/);
  p.b.linkedBrowser.isConnected = false;
  await assert.rejects(read(agent, '2'), /do not use another tab/);
  assert.deepEqual(p.reads, []); agent.finish(); await first;
  await until(() => p.releases === 1);
  assert.equal(BesidePages.mentions.size, 0); assert.equal(BesidePages.attached.size, 0);
});

test('model preflight mints no refs; capacity cannot evict GUI draft', async t => {
  const p = parent(t), f = await createWriteFixture(t, p);
  const choices = BesidePages.mentionTabs(p.win);
  const draft = (await BesidePages.mentionRequest(p.win, { action: 'attach', owner: 'new', ref: choices[0].ref })).tab.id;
  const result = await cli([...args, '--model', 'missing-model', '--tab', p.tab(p.a)], f);
  assert.notEqual(result.code, 0); assert.equal(p.releases, 0); assert.equal(p.preparations, 0);
  assert.deepEqual([...BesidePages.mentions.keys()], [draft]); assert.equal(f.calls.prompt, 0);
  for (let i = 0; i < 63; i++) BesidePages.mentions.set('held-' + i, { win: p.win, owner: OWNER });
  assert.deepEqual(BesidePages.taskMentions(p.win, [p.a], OWNER), { error: 'tabs_busy' });
  assert.equal(BesidePages.mentions.size, 64); assert.ok(BesidePages.mentions.has(draft));
  p.control.answer('control-task-tabs-release', { owner: OWNER, tabs: [draft] });
  assert.ok(BesidePages.mentions.has(draft));
});

test('lost reply releases its refs and busy preflight mints none, preserving active reads and GUI draft', async t => {
  const p = parent(t);
  let loseReply = true;
  const f = await createWriteFixture(t, { ...p, taskWindow: async (...args) => {
    const result = await p.taskWindow(...args);
    if (loseReply) throw new Error('Synthetic lost reply after mint');
    return result;
  } });
  const choice = BesidePages.mentionTabs(p.win)[0];
  const draft = (await BesidePages.mentionRequest(p.win, { action: 'attach', ref: choice.ref, owner: 'new' })).tab.id;
  assert.notEqual((await cli([...args, '--tab', p.tab(p.a)], f)).code, 0);
  assert.deepEqual([...BesidePages.mentions.keys()], [draft]); assert.equal(f.calls.prompt, 0);
  loseReply = false;
  const first = cli([...args, '--tab', p.tab(p.a)], f);
  const [id, agent] = await until(() => [...f.agents][0]); await until(() => agent.prompts.length);
  const busy = await cli(['session', 'resume', id, '--text', 'Must not start twice', '--tab', p.tab(p.b)], f);
  assert.equal(busy.json.error.code, 'busy');
  assert.deepEqual([...BesidePages.mentions.keys()], [draft]);
  assert.match((await read(agent, '1')).content[0].text, /Alpha exact/);
  assert.equal(f.calls.prompt, 1); agent.finish(); assert.equal((await first).code, 0);
  await until(() => p.releases === 2);
  assert.equal(p.preparations, 2);
  assert.deepEqual([...BesidePages.mentions.keys()], [draft]); assert.equal(BesidePages.attached.size, 0);
});
