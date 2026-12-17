import { appendMessageText, appendMentionText, createEnterGuard, messageKey, shownText, shownMatches } from './message-format.mjs';
import { FILE_LIMITS, FILE_ACCEPT, FILE_ERRORS, checkFile } from './file-types.mjs';
import { LEVEL_LABELS, DEFAULT_LEVEL, isLevel, normalizeLevel, defaultLevel, menuLevels } from './thinking-levels.mjs';
const $ = id => document.getElementById(id);
const token = new URLSearchParams(location.hash.slice(1)).get('token');
const context = new URLSearchParams(location.hash.slice(1)).get('context');
history.replaceState(null, '', location.pathname);
let socket, connected = false, sessionId = null, sessionModel = null, runId = null, seq = 0;
let messages = [], partial = null, busy = false, muted = false, opening = false, models = [];
let generation = 0, draftModel = null, manualSelection = false, preferSubscription = false;
let authState = null, authBusy = false, authCatalogKey = '', lastConnectedProfileId = null;
let historyItems = [], activeTool = null, followNextRender = true;
let pendingAsk = null;
let nativeShell = false, lastShellState = '', pendingShellCommand = null;
let passwords = null, excludedShown = false;
let extensions = null;
// @ attachments of the draft on screen. Each conversation's draft keeps its own;
// references are opaque and only the browser can turn one into page text.
let attachments = [], mention = null, mentionDismissed = null, composing = false, submitHoldUntil = 0, tabNonce = 0, checkingTabs = false;
let attachmentText = '', attachmentEdit = null;
// Files picked for the draft on screen. The service checks each one's bytes and
// keeps the content; the panel holds metadata, state and a local image preview.
let files = [], fileNonce = 0, pendingSend = null, attachmentStatus = '';
const uploads = new Map(), sentPreviews = new Map();
// Editing a sent question (Aside "Edit message"): one inline editor, tied to its
// conversation, message index and the transcript revision it was opened on.
let revision = 0, editing = null;
// Manual compaction (Aside /compact): the service summarizes with this
// conversation's model; the panel shows progress, the result row and failures.
let compacting = false, compactRequest = null;
// Aside's automatic compaction inside a running response: 'running' while its
// summary is made, 'failed' until the next response starts.
let autoCompaction = null;
// Aside's Branch: the conversation this one started from, and a branch request in flight.
let sessionParent = null, branching = null, openNotice = null;
// Reasoning level (Aside's Effort): the new conversation draft's choice, the open
// conversation's stored level (null: never chosen), and a change in flight.
let draftThinking = DEFAULT_LEVEL, sessionThinking = null, reasoningRequest = null;
// This window's conversation changes not yet answered, the draft choices made
// since it opened, and the default level waiting to be stored.
const ownReasoning = new Set();
let thinkingEdits = 0, defaultSave = null, savingDefault = false;
// Aside's model change in a conversation: this window's change in flight, and
// this window's changes not answered yet (an accepted one is also where its
// next new conversation starts, as Aside's default model follows the choice).
let modelRequest = null;
const ownModel = new Set();
// The model the running response or summary started with, as the service
// names it (null when nothing runs or it is not known). A steer joins that
// response; everything else goes to the conversation's model (sessionModel).
let activeModel = null;
// Aside's Queue and Steer: the messages the service keeps for the open
// conversation until each is delivered, whether its queue is paused and why,
// this window's requests not answered yet (or refused while the input was in
// use), and what a message sent while a response runs does.
let pending = [], held = null, followUp = 'queue', followUpEdits = 0, followUpSave = null, savingFollowUp = false, queueShown = '';
const outgoing = new Map(), FOLLOW_UPS = ['queue', 'steer'];
// Conversation search (Aside's tasks search, which matches each title and
// latest answer): the service matches the hub's query in titles and in every
// stored question and answer, a page at a time; until it answers, the titles
// listed here are filtered as before. A result opens its conversation at the
// message it names, only while that message is still the one there.
let search = null, searchTimer = null, searchComposing = false, searchFocus = null, foundRow = null, searchObserver = null;
const SEARCH_DELAY = 300; // Aside's wait after typing.
const editDrafts = new Map();
const tabReplies = new Map(), tabCache = { items: [], loadedAt: 0, error: false, pending: null }, MAX_TABS = 5;
const drafts = new Map();
const renderedMessages = new WeakMap(), thoughtStates = new Map();
const toolProgress = { read_current_page: "현재 페이지 읽는 중", read_attached_tab: "첨부한 탭 읽는 중", open_task_tab: "작업 탭 여는 중", read_task_tab: "작업 탭 읽는 중", list_task_tabs: "작업 탭 확인하는 중", click_task_element: "요소 클릭하는 중", fill_task_element: "텍스트 입력하는 중", select_task_option: "항목 선택하는 중", close_task_tab: "작업 탭 닫는 중", list_task_logins: "저장된 로그인 확인하는 중", fill_task_login: "로그인 정보 채우는 중" };
const providerNames = { 'beside-local': '로컬 · 호환', 'beside-chatgpt': 'ChatGPT', openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', groq: 'Groq', mistral: 'Mistral', xai: 'xAI', openrouter: 'OpenRouter',
  'alibaba': 'Alibaba Cloud (International)',
  'alibaba-cn': 'Alibaba Cloud (China)',
  'baseten': 'Baseten',
  'byteplus': 'BytePlus',
  'cerebras': 'Cerebras',
  'chutes': 'Chutes',
  'cohere': 'Cohere',
  'deepinfra': 'DeepInfra',
  'deepseek': 'DeepSeek',
  'fireworks': 'Fireworks AI',
  'friendli': 'FriendliAI',
  'huggingface': 'Hugging Face',
  'inception': 'Inception',
  'kimi-coding': 'Kimi Coding',
  'longcat': 'LongCat',
  'meta': 'Meta',
  'xiaomi': 'Xiaomi MiMo',
  'xiaomi-token-plan-ams': 'Xiaomi MiMo Token Plan (Amsterdam)',
  'xiaomi-token-plan-cn': 'Xiaomi MiMo Token Plan (China)',
  'xiaomi-token-plan-sgp': 'Xiaomi MiMo Token Plan (Singapore)',
  'minimax': 'MiniMax',
  'minimax-cn': 'MiniMax (China)',
  'modelscope': 'ModelScope',
  'moonshotai': 'Moonshot AI',
  'moonshotai-cn': 'Moonshot AI (China)',
  'naver': 'NAVER CLOVA Studio',
  'nebius': 'Nebius Token Factory',
  'novita-ai': 'Novita AI',
  'nvidia': 'NVIDIA',
  'ollama-cloud': 'Ollama Cloud',
  'opengateway': 'OpenGateway',
  'ovhcloud': 'OVHcloud',
  'perplexity-agent': 'Perplexity Agent',
  'sambanova': 'SambaNova',
  'scaleway': 'Scaleway',
  'siliconflow': 'SiliconFlow',
  'siliconflow-cn': 'SiliconFlow (China)',
  'stepfun': 'StepFun',
  'together': 'Together AI',
  'upstage': 'Upstage',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  'zai': 'Z.ai Coding Plan',
  'zai-api': 'Z.ai API',
  'zai-coding-cn': 'Z.ai Coding Plan (China)',
};
// Constant markup only; message and model text always go through textContent.
const icons = {
  globe: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8Z"/><path d="M14 3.5V8h4.5M9 12.5h6M9 16h4"/></svg>',
  branch: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="8.5" r="2"/><path d="M7 7.5v9M17 10.5c0 4-4 4.5-8.6 6.6"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5 18.5 9.5M4.5 19.5l1-4.2L15.8 5a2 2 0 0 1 2.9 0l.3.3a2 2 0 0 1 0 2.9L8.7 18.5Z"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>',
  alert: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5M12 16h.01"/></svg>',
  done: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/></svg>',
  queue: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h8"/></svg>',
  steer: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 18v-4a5 5 0 0 1 5-5h9M15 5l4 4-4 4"/></svg>',
};
const status = (text, quiet = false) => {
  $('status').textContent = text;
  if (quiet) $('status').dataset.quiet = 'true'; else delete $('status').dataset.quiet;
};
const providerName = id => providerNames[id] || id || '모델';
function connectedProfile() {
  return authState?.profiles?.find(p => p.id === authState.activeProfileId && p.state === 'connected') || null;
}
function chooseDraftModel({ catalog, previous, connectedProfileId, preferChatGPT = false }) {
  if (preferChatGPT && connectedProfileId) {
    const available = catalog.filter(m => m.provider === 'beside-chatgpt');
    const match = previous?.provider === 'beside-chatgpt' && available.find(m => m.id === previous.id);
    return { provider: 'beside-chatgpt', id: match?.id || available[0]?.id || '', profileId: connectedProfileId };
  }
  if (previous?.provider) {
    const group = catalog.filter(m => m.provider === previous.provider);
    const match = group.find(m => m.id === previous.id);
    return { provider: previous.provider, id: match?.id || group[0]?.id || '',
      ...(previous.provider === 'beside-chatgpt' ? { profileId: connectedProfileId || previous.profileId } : {}) };
  }
  if (connectedProfileId) return chooseDraftModel({ catalog, connectedProfileId, preferChatGPT: true });
  // Without a subscription, prefer a provider whose key is already entered.
  const first = catalog.find(m => m.keyEntered === true) || catalog.find(m => m.provider === 'openai') || catalog[0];
  return first ? { provider: first.provider, id: first.id } : { provider: '', id: '' };
}
function selected() { return sessionModel || draftModel || { provider: '', id: '' }; }
function selectedCatalogModel() {
  const selection = selected();
  return models.find(m => m.provider === selection.provider && m.id === selection.id);
}
// The selected model's reasoning levels from the service catalog: its own
// capability, or null when the model is not in the catalog right now.
function modelLevels() {
  const levels = selectedCatalogModel()?.thinkingLevels;
  return Array.isArray(levels) ? levels : null;
}
// The level the next request goes with, kept within the model's levels the
// same way the service keeps it.
function currentLevel() {
  return normalizeLevel(sessionId ? sessionThinking ?? 'off' : draftThinking, modelLevels() ?? ['off']);
}
function needsKey() {
  const selection = selected();
  return Boolean(selection.provider && selection.provider !== 'beside-chatgpt' && selectedCatalogModel()?.keyEntered === false);
}
function needsLogin() {
  const selection = selected();
  if (selection.provider !== 'beside-chatgpt') return false;
  const profileId = selection.profileId || connectedProfile()?.id;
  return !authState?.profiles?.some(p => p.id === profileId && p.state === 'connected');
}
function selectionReady() {
  const selection = selected();
  if (!selection.id || needsLogin() || needsKey()) return false;
  if (selection.provider === 'beside-local' && !selectedCatalogModel()) return false;
  return Boolean(sessionModel || selectedCatalogModel());
}
// A message sent now can go: a steer joins the running response on its own
// model, decided when it is sent (here and by the service); anything else goes
// to the conversation's next model, which must be usable.
function sendReady() { return followUp === 'steer' && following() || selectionReady(); }
function controls() {
  document.documentElement.dataset.connectionState = connected ? 'ready' : 'disconnected';
  document.documentElement.dataset.run = busy || compacting ? 'busy' : 'idle';
  // As in Aside, a running response shows Stop until there is something to
  // send; that message then goes to the queue or steers, as the setting says.
  const drafted = Boolean($('prompt').value.trim() || files.length), follow = following(), stoppable = (busy || compacting) && !drafted;
  $('send').disabled = !connected || !!compactRequest || opening || checkingTabs || !sendReady() || files.some(file => file.state !== 'ready') ||
    (follow ? !drafted : busy || compacting);
  $('send').hidden = stoppable; $('stop').hidden = !stoppable; $('stop').disabled = muted || !connected;
  const sendLabel = !follow ? '보내기' : followUp === 'steer' ? '방향 전환으로 보내기' : '대기열에 추가';
  $('send').title = sendLabel + ' (↵)'; $('send').setAttribute('aria-label', follow ? sendLabel : '메시지 보내기');
  renderQueue();
  $('composer-compact').disabled = !sessionId || busy || compacting || !!compactRequest || opening || !connected;
  $('new').disabled = opening;
  // A change made now waits for the next request.
  $('model-picker-note').hidden = !(sessionId && (busy || compacting));
  $('model-picker-note').textContent = sessionId && (busy || compacting) ? '진행 중인 ' + (compacting ? '요약' : '응답') + '은 ' + startedWith() + '로 마치고, 바꾼 모델은 다음 요청부터 써요.' : '';
  $('subscription-new').disabled = opening;
  // Aside: "Ask AI a task, @ for context". The chooser needs the browser-owned shell.
  $('prompt').placeholder = (sessionId ? '이어서 물어보기' : '무엇을 도와드릴까요?') + (nativeShell ? ' · @로 탭 첨부' : '');
  syncShell(); updateEditor();
  if (connected && !opening && pendingAsk !== null) {
    $('prompt').value = pendingAsk; pendingAsk = null; growPrompt();
    if (sendReady()) $('composer').requestSubmit();
  }
  if (connected && !opening && pendingShellCommand) {
    const command = pendingShellCommand; pendingShellCommand = null; handleShellCommand(command);
  }
}
// A message sent now is a follow-up: a response or summary runs, or the queue
// is about to send its next message.
function following() { return busy || compacting || pending.length > 0 && !held; }
const heldReasons = { interrupted: '응답을 중단해서 대기 목록을 멈췄어요.', errored: '응답을 완료하지 못해 대기 목록을 멈췄어요.',
  restart: '앱을 다시 시작해서 대기 목록을 멈췄어요. 저절로 보내지 않아요.', model_not_ready: '모델 연결을 확인할 수 없어 대기 목록을 멈췄어요.' };
// Aside's queue above the input: each message not delivered yet, its Steer and
// remove actions, and Resume when the queue is paused. Rebuilt only when what
// it shows changes, so a click is never lost to a streaming update.
function renderQueue() {
  const local = [...outgoing].filter(([id, entry]) => entry.key === sessionId && !pending.some(item => item.id === id));
  const drafted = Boolean($('prompt').value.trim() || files.length || attachments.length);
  const shown = JSON.stringify([sessionId, pending, held, local.map(([id, entry]) => [id, entry.failed || '']), busy, muted, compacting, connected, opening, drafted]);
  if (shown === queueShown) return;
  queueShown = shown;
  const rows = sessionId ? [...pending, ...local.map(([id, entry]) => ({ id, mode: entry.mode, text: entry.text, tabs: entry.tabs.length,
    files: entry.files.map(file => ({ name: file.name, kind: file.kind })), local: entry }))] : [];
  $('queue').hidden = !rows.length;
  $('queue-held').hidden = !held || !pending.length;
  $('queue-held-text').textContent = heldReasons[held] || '대기 목록을 멈췄어요.';
  $('queue-resume').disabled = busy || compacting || !connected || opening;
  const list = $('queue-list');
  list.replaceChildren();
  for (const item of rows) {
    const row = document.createElement('div'), mark = document.createElement('span'), text = document.createElement('span');
    row.className = 'queue-row'; row.setAttribute('role', 'listitem'); row.dataset.mode = item.mode;
    row.dataset.state = item.local?.failed ? 'failed' : item.local || item.sending ? 'sending' : item.mode;
    mark.className = 'queue-mark'; mark.innerHTML = item.mode === 'steer' ? icons.steer : icons.queue;
    text.className = 'queue-text'; text.textContent = item.text.trim() || item.files[0]?.name || '첨부'; text.title = item.text;
    row.append(mark, text);
    const label = item.local?.failed ? '보내지 못했어요' : item.local || item.sending ? '보내는 중' : item.mode === 'steer' ? '방향 전환 대기' : '';
    const detail = [label, item.files.length ? '파일 ' + item.files.length : '', item.tabs ? '탭 ' + item.tabs : ''].filter(Boolean).join(' · ');
    if (detail) { const small = document.createElement('span'); small.className = 'queue-detail'; small.textContent = detail; row.append(small); }
    if (item.local?.failed) {
      // Refused while the input held another draft: it waits here, never lost.
      const back = document.createElement('button'); back.type = 'button'; back.className = 'queue-action'; back.textContent = '입력창으로';
      back.disabled = drafted; back.title = drafted ? '입력창을 비우면 되돌릴 수 있어요' : '입력창으로 되돌리기';
      back.onclick = () => { outgoing.delete(item.id); restoreOutgoing(item.local, ''); controls(); };
      row.append(back, queueRemove('보내지 못한 메시지 지우기', () => { outgoing.delete(item.id); releaseFiles(item.local.files); controls(); }));
    } else if (!item.local && !item.sending) {
      // Aside's Steer on a queued message: it joins the running response.
      if (item.mode === 'queue' && busy && !muted && !item.tabs) {
        const steer = document.createElement('button'); steer.type = 'button'; steer.className = 'queue-action'; steer.textContent = '방향 전환';
        steer.title = '진행 중인 응답의 다음 단계 전에 전달해요'; steer.onclick = () => pendingAction('steer', item.id);
        row.append(steer);
      }
      row.append(queueRemove('대기 메시지 지우기', () => pendingAction('cancel', item.id)));
    }
    list.append(row);
  }
}
function queueRemove(label, onclick) {
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'icon-button queue-remove';
  remove.innerHTML = icons.close; remove.setAttribute('aria-label', label); remove.title = '지우기'; remove.onclick = onclick;
  return remove;
}
function pendingAction(action, id) {
  try { command({ type: 'pending', action, ...(id ? { id } : {}) }); } catch (error) { status(humanError(error)); }
}
function releaseFiles(list) {
  const ids = list.map(file => file.id).filter(Boolean);
  if (ids.length) api('files/release', { ids }).catch(() => {});
}
function shellRequest(data) {
  if (nativeShell) window.dispatchEvent(new CustomEvent('BesideShellRequest', { detail: JSON.stringify(data) }));
}
function syncShell() {
  if (!nativeShell) return;
  const state = JSON.stringify([sessionId, busy, $('chat-title').textContent, document.documentElement.dataset.view]);
  if (state === lastShellState) return;
  lastShellState = state; shellRequest({ type: 'state', sessionId, title: $('chat-title').textContent, view: document.documentElement.dataset.view });
}
function handleShellCommand(data) {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'init') { nativeShell = true; $('panel-hide').hidden = $('panel-expand').hidden = false; $('feature-nav').hidden = $('password-nav').hidden = $('extensions-nav').hidden = false; document.documentElement.dataset.mode = data.mode || 'side'; controls(); return; }
  if (data.type === 'tabs') {
    if (Number.isSafeInteger(data.reply)) tabReplies.get(data.reply)?.(data);
    if (Array.isArray(data.stale)) { tabCache.loadedAt = 0; markStale(data.stale); }
    return;
  }
  if (data.type === 'passwords') {
    const hadTouchId = passwords?.touchId === true;
    if (data.state && typeof data.state === 'object') { passwords = data.state; renderPasswords(); }
    if (data.result && typeof data.result === 'object') passwordResult(data.result, hadTouchId);
    return;
  }
  if (data.type === 'extensions') {
    if (data.state && typeof data.state === 'object') { extensions = data.state; renderExtensions(); }
    if (data.ok === false) $('ext-status').textContent = extensionError(data);
    else if (data.action === 'enable') $('ext-status').textContent = '확장 프로그램을 사용하도록 설정했어요.';
    else if (data.action === 'disable') $('ext-status').textContent = '확장 프로그램을 사용 중지했어요.';
    else if (data.action === 'remove') $('ext-status').textContent = '확장 프로그램을 삭제했어요.';
    return;
  }
  if (data.type === 'mode') { closeMention(); document.documentElement.dataset.mode = data.mode; $('panel-expand').title = data.mode === 'full' ? '옆 패널로 보기' : '대화 펼치기'; $('panel-expand').setAttribute('aria-label', $('panel-expand').title);
    if ($('settings-dialog').open) {
      if (data.mode === 'full') document.querySelector('[data-settings-section=chatgpt-settings]').click();
      else showAllSettings();
    }
    growPrompt(); return; }
  if (data.type === 'visibility') { closeMention(); if (data.open) growPrompt(); return; }
  if (!['new', 'session', 'history', 'settings', 'ask'].includes(data.type)) return;
  if (!connected || opening) { pendingShellCommand = data; return; }
  if (data.type === 'new') startNewChat();
  if (data.type === 'ask' && typeof data.text === 'string' && data.text.length <= 16000) { startNewChat(); pendingAsk = data.text; }
  if (data.type === 'session') setView('chat');
  if (data.type === 'session' && typeof data.sessionId === 'string' && /^[a-f0-9-]{36}$/.test(data.sessionId) && data.sessionId !== sessionId) openSession(data.sessionId);
  if (data.type === 'history') { loadHistory().then(() => { closeLayers(); if (document.documentElement.dataset.view !== 'hub') startNewChat(); setView('hub'); }).catch(error => status(humanError(error))); }
  if (data.type === 'settings') openSettings();
}
window.addEventListener('BesideShellCommand', event => {
  if (typeof event.detail !== 'string' || event.detail.length > 65536) return;
  try { handleShellCommand(JSON.parse(event.detail)); } catch { /* invalid native command */ }
});
const draftKey = () => sessionId || 'new';
function saveDraft() { drafts.set(draftKey(), { text: $('prompt').value, tabs: attachments.map(tab => ({ ...tab })), files: files.map(file => ({ ...file })) }); }
function restoreDraft() {
  const draft = drafts.get(draftKey());
  $('prompt').value = draft?.text || ''; attachments = draft?.tabs ? draft.tabs.map(tab => ({ ...tab })) : [];
  files = draft?.files ? draft.files.map(file => ({ ...file })) : [];
  attachmentText = $('prompt').value; attachmentEdit = null;
  closeMention(); renderAttachments(); growPrompt();
}
async function api(path, data, { signal } = {}) {
  const response = await fetch('/api/' + path, {
    method: data ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}), ...(signal ? { signal } : {}),
  });
  const result = await response.json();
  if (!response.ok) { const error = new Error(result.error); error.code = result.code || result.errorCode; throw error; }
  return result;
}
function command(data) {
  if (!connected || socket.readyState !== WebSocket.OPEN) throw new Error('연결을 기다려 주세요.');
  socket.send(JSON.stringify(data));
}
function humanError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/api.?key|explicit.?key|API 키|키를 연결/i.test(message)) {
    return providerName(selected().provider) + ' API는 별도 API 키가 필요해요. 연결 설정에서 키를 입력하거나 모델 메뉴에서 ChatGPT 구독 같은 다른 모델로 바꿔 주세요.';
  }
  const known = { reauth_required: 'ChatGPT에 다시 로그인해 주세요.', permission_required: 'ChatGPT 구독 사용 권한을 확인해 주세요.',
    storage_unavailable: '안전한 인증 저장소를 사용할 수 없어요.', temporarily_unavailable: '잠시 후 다시 시도해 주세요.',
    session_changed: '계정 연결이 변경됐어요. 새 대화를 시작해 주세요.', model_unavailable: '모델 목록을 새로고침해 주세요.',
    reasoning_unsupported: '이 모델은 고른 추론 강도를 지원하지 않아요. 다른 강도를 골라 주세요.' };
  const edits = { stale_revision: '대화가 그사이 바뀌었어요. 최신 내용에서 다시 수정해 주세요.', edit_unavailable: '이 질문은 수정할 수 없어요.',
    busy: '응답이 끝난 뒤 수정할 수 있어요.', model_not_ready: '모델 연결을 확인해 주세요. 수정한 질문은 아직 보내지 않았어요.' };
  return known[error?.code] || edits[error?.code] || FILE_ERRORS[error?.code] || '요청을 완료하지 못했어요. 연결 설정을 확인하고 다시 시도해 주세요.';
}
function setTitle(text, empty = false) {
  $('chat-title').textContent = text;
  $('chat-title').dataset.empty = String(empty);
}
function openSettings(keyProvider) {
  if (keyProvider) $('key-provider').value = keyProvider;
  openLayer('settings-dialog');
  if (document.documentElement.dataset.mode === 'full') document.querySelector('[data-settings-section="' + (keyProvider ? 'api-settings' : 'chatgpt-settings') + '"]').click();
  else showAllSettings();
  refreshConnections().catch(error => status(humanError(error)));
  if (nativeShell) { passwordRequest({ action: 'state' }); extensionRequest({ action: 'list' }); }
}
// The narrow panel stacks every section; passwords and extensions need the browser-owned shell.
function showAllSettings() {
  for (const card of document.querySelectorAll('.settings-card')) card.hidden = (card.id === 'password-settings' || card.id === 'extensions-settings') && !nativeShell;
  $('settings-models').hidden = false;
}
function labelModel() {
  const selection = selected();
  const model = selectedCatalogModel();
  const subscription = selection.provider === 'beside-chatgpt';
  $('model-label').textContent = model?.name || selection.id || '모델 선택';
  $('model-toggle').title = providerName(selection.provider) + ' · ' + (model?.name || selection.id || '모델 선택') + (modelRequest ? ' (바꾸는 중)' : '');
  $('model-origin').textContent = !selection.provider ? '모델을 연결해 주세요' : subscription ? 'ChatGPT 구독' : providerName(selection.provider) + ' API';
  $('plan-usage').hidden = !subscription;
  const profile = connectedProfile();
  const changed = Boolean(profile && sessionModel && (sessionModel.provider !== 'beside-chatgpt' || sessionModel.profileId !== profile.id));
  const login = !changed && needsLogin(), key = !changed && !login && needsKey();
  const missingLocal = selection.provider === 'beside-local' && !model;
  $('connection-notice').hidden = !(changed || login || key || missingLocal);
  $('connection-notice-text').textContent = changed ? 'ChatGPT가 연결됐어요. 이 대화는 ' + providerName(sessionModel.provider) + ' 모델을 써요. 모델 메뉴에서 바꿀 수 있어요.' :
    missingLocal ? '이 대화의 로컬 모델 연결이 삭제됐어요. 모델 메뉴에서 다른 모델로 바꾸거나 연결을 다시 추가해 주세요.' : login ? 'ChatGPT 구독 모델은 로그인한 뒤 쓸 수 있어요.' : key ? providerName(selection.provider) + ' API 키가 필요해요.' : '';
  $('subscription-new').hidden = !changed;
  $('notice-action').hidden = !(login || key || missingLocal);
  $('notice-action').textContent = missingLocal ? '연결 설정' : login ? '로그인' : '키 입력';
  $('notice-action').onclick = () => openSettings(key ? selection.provider : undefined);
  labelReasoning();
}
// As in Aside, the level button is there only when the model has levels to
// choose from; otherwise the model menu says why.
const reasoningNotes = { 'beside-local': '로컬·호환 연결에는 추론 강도 값을 보내지 않아요.',
  'beside-chatgpt': 'ChatGPT 계정 모델 목록에 이 모델의 추론 강도가 없어서 강도 설정 없이 보내요.' };
function labelReasoning() {
  const selection = selected(), levels = modelLevels(), choices = menuLevels(levels), level = currentLevel();
  const shown = Boolean(selection.id && choices.length && !(sessionId && !sessionModel));
  $('reasoning-toggle').hidden = !shown;
  $('reasoning-label').textContent = LEVEL_LABELS[level];
  $('reasoning-toggle').title = '추론 강도 · ' + LEVEL_LABELS[level] + (reasoningRequest ? ' (바꾸는 중)' : '');
  const note = Boolean(selection.id && levels && !choices.length);
  $('reasoning-note').hidden = !note;
  $('reasoning-note').textContent = note ? reasoningNotes[selection.provider] || '이 모델은 추론 강도를 고를 수 없어요.' : '';
  if (!shown && $('reasoning-picker').open) closeLayer('reasoning-picker');
}
function renderReasoningList() {
  const list = $('reasoning-list'), level = currentLevel();
  list.replaceChildren();
  for (const choice of menuLevels(modelLevels())) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'model-option'; button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', String(choice === level)); button.dataset.level = choice;
    const label = document.createElement('span'); label.className = 'model-name'; label.textContent = LEVEL_LABELS[choice];
    const check = document.createElement('span'); check.className = 'check';
    button.append(label, check); button.onclick = () => pickLevel(choice);
    list.append(button);
  }
}
// A conversation's level is stored by the service and used from its next
// request; a request already running keeps its own. As in Aside, the last
// choice, once stored, is also where the next new conversation starts.
function pickLevel(level) {
  closeLayer('reasoning-picker');
  if (!menuLevels(modelLevels()).includes(level)) return;
  if (sessionId && (level !== currentLevel() || reasoningRequest)) {
    if (!connected || !sessionModel) { status('대화가 다시 연결된 뒤 추론 강도를 바꿀 수 있어요.'); labelReasoning(); return; }
    // The service stores an accepted change as the default too.
    reasoningRequest = { key: sessionId, level, requestId: requestKey() };
    ownReasoning.add(reasoningRequest.requestId);
    command({ type: 'reasoning', level, requestId: reasoningRequest.requestId });
  } else { draftLevel(level); saveDefaultLevel(level); }
  labelReasoning();
}
function draftLevel(level) { thinkingEdits++; draftThinking = level; }
// One save at a time, the latest choice last: a slow answer cannot leave an
// older level stored. A failed save keeps the choice in this window.
async function saveDefaultLevel(level) {
  defaultSave = level;
  if (savingDefault) return;
  savingDefault = true;
  try {
    while (defaultSave) {
      const next = defaultSave; defaultSave = null;
      try { await api('defaults', { thinkingLevel: next }); }
      catch { status('추론 강도를 기본값으로 저장하지 못했어요. 이 창에서만 유지돼요.'); }
    }
  } finally { savingDefault = false; }
}
// A new panel starts at the stored default. A choice made while it loads wins,
// and an unreadable default leaves the level as it is.
async function restoreDefaultLevel() {
  const edits = thinkingEdits, followUpChanges = followUpEdits;
  try {
    const { thinkingLevel, followUp: storedFollowUp } = await api('defaults');
    if (edits === thinkingEdits && isLevel(thinkingLevel)) { draftThinking = thinkingLevel; labelReasoning(); }
    // The follow-up behavior comes with it, the same way.
    if (followUpChanges === followUpEdits && FOLLOW_UPS.includes(storedFollowUp)) { followUp = storedFollowUp; $('follow-up').value = followUp; controls(); }
  } catch {}
}
// Aside's Follow-up behavior is a service setting: one save at a time, the latest last.
async function saveFollowUp(value) {
  followUpSave = value;
  if (savingFollowUp) return;
  savingFollowUp = true;
  try {
    while (followUpSave) {
      const next = followUpSave; followUpSave = null;
      try { await api('defaults', { followUp: next }); }
      catch { status('응답 중 메시지 설정을 저장하지 못했어요. 이 창에서만 유지돼요.'); }
    }
  } finally { savingFollowUp = false; }
}
for (const [value, label] of [['queue', '대기열 · 응답이 끝난 뒤 보내기'], ['steer', '방향 전환 · 진행 중인 응답에 전달']]) $('follow-up').add(new Option(label, value));
$('follow-up').value = followUp;
$('follow-up').onchange = () => {
  if (!FOLLOW_UPS.includes($('follow-up').value)) return;
  followUpEdits++; followUp = $('follow-up').value; saveFollowUp(followUp); controls();
};
function modelProviders() {
  const selection = selected();
  const providers = [...new Set(models.map(m => m.provider))];
  if (!providers.includes('beside-chatgpt')) providers.unshift('beside-chatgpt');
  if (selection.provider && !providers.includes(selection.provider)) providers.push(selection.provider);
  const keyed = provider => models.some(m => m.provider === provider && m.keyEntered === true);
  return providers.sort((a, b) => a === b ? 0 : a === 'beside-chatgpt' ? -1 : b === 'beside-chatgpt' ? 1 :
    (Number(keyed(b)) - Number(keyed(a))) || providerName(a).localeCompare(providerName(b)));
}
function modelOption(provider, id, name, { detail = '', disabled = false } = {}) {
  const selection = selected();
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'model-option'; button.disabled = disabled;
  button.setAttribute('role', 'menuitemradio');
  button.setAttribute('aria-checked', String(provider === selection.provider && id === selection.id));
  button.dataset.provider = provider; button.dataset.id = id;
  const label = document.createElement('span'); label.className = 'model-name'; label.textContent = name;
  const check = document.createElement('span'); check.className = 'check';
  button.append(label);
  if (detail) { const extra = document.createElement('span'); extra.className = 'model-detail'; extra.textContent = detail; button.append(extra); }
  button.append(check);
  button.onclick = () => pickModel(provider, id);
  return button;
}
function modelAction(label, onclick) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'model-action'; button.setAttribute('role', 'menuitem');
  button.textContent = label; button.onclick = onclick;
  return button;
}
function renderModelList() {
  const selection = selected(), list = $('model-list');
  const query = String($('model-search').value || '').trim().toLowerCase();
  list.replaceChildren();
  for (const provider of modelProviders()) {
    const subscription = provider === 'beside-chatgpt';
    const items = models.filter(m => m.provider === provider);
    const matches = items.filter(m => !query || [m.name, m.id, providerName(provider)].some(value => String(value || '').toLowerCase().includes(query)));
    // A conversation's model the catalog no longer lists: shown, not offered.
    const missing = Boolean(sessionId && !query && provider === selection.provider && selection.id && !items.some(m => m.id === selection.id));
    if (query && !matches.length) continue;
    const group = document.createElement('div'); group.className = 'model-group'; group.setAttribute('role', 'group');
    const heading = document.createElement('div'); heading.className = 'model-group-label';
    const profile = connectedProfile();
    heading.textContent = subscription ? 'ChatGPT 구독' + (profile?.displayName ? ' · ' + profile.displayName : '') :
      providerName(provider) + (items.some(m => m.keyEntered === true) ? ' · API 키' : ' · API 키 필요');
    group.setAttribute('aria-label', heading.textContent); group.append(heading);
    if (missing) group.append(modelOption(provider, selection.id, selection.id, { detail: '이 대화의 모델 · 지금 목록에 없음', disabled: true }));
    if (subscription && !profile) group.append(modelAction('로그인하고 구독 모델 쓰기', () => openSettings()));
    else if (subscription && !items.length) group.append(modelAction('구독 모델 목록 새로고침', () => authAction('models')));
    for (const model of matches) group.append(modelOption(provider, model.id, model.name || model.id));
    list.append(group);
  }
  if (!list.children.length) {
    const empty = document.createElement('p'); empty.className = 'menu-empty'; empty.textContent = '일치하는 모델이 없어요.'; list.append(empty);
  }
}
function keyProviders() {
  const previous = $('key-provider').value, selection = selected();
  const providers = [...new Set(models.map(m => m.provider))].filter(p => !['beside-chatgpt', 'beside-local'].includes(p))
    .sort((a, b) => providerName(a).localeCompare(providerName(b)));
  $('key-provider').replaceChildren();
  for (const provider of providers) {
    const entered = models.some(m => m.provider === provider && m.keyEntered === true);
    $('key-provider').add(new Option(providerName(provider) + (entered ? ' · 연결됨' : ''), provider));
  }
  // An API selection decides which key the form asks for; otherwise keep the user's choice.
  $('key-provider').value = selection.provider && selection.provider !== 'beside-chatgpt' ? selection.provider :
    providers.includes(previous) ? previous : providers[0] || '';
}
function modelOptions() {
  renderModelList(); keyProviders();
  labelModel(); controls();
}
async function reloadModels() {
  const catalog = await api('models');
  models = catalog;
  const profile = connectedProfile();
  draftModel = chooseDraftModel({ catalog: models, previous: draftModel, connectedProfileId: profile?.id,
    preferChatGPT: preferSubscription || (!manualSelection && !draftModel) });
  preferSubscription = false;
  modelOptions(); render();
}
function pickModel(provider, id) {
  if (sessionId) { changeModel(provider, id); return; }
  manualSelection = true; preferSubscription = false;
  draftModel = { provider, id, ...(provider === 'beside-chatgpt' ? { profileId: connectedProfile()?.id } : {}) };
  // A picked model starts at high, or the highest level it takes (Aside). The
  // stored default stays the last level picked from the level menu.
  draftLevel(defaultLevel(models.find(m => m.provider === provider && m.id === id)?.thinkingLevels));
  closeLayer('model-picker');
  modelOptions(); render(); $('prompt').focus();
}
// Aside's model change in a conversation: the service checks the model, keeps
// it with the level it starts at (high, or the highest it takes), and every
// window shows it. A request already running keeps the model it started with.
function changeModel(provider, id) {
  closeLayer('model-picker');
  const from = sessionModel, next = { provider, id, ...(provider === 'beside-chatgpt' ? { profileId: connectedProfile()?.id } : {}) };
  if (!from || !connected) { status('대화가 다시 연결된 뒤 모델을 바꿀 수 있어요.'); return; }
  if (provider === from.provider && id === from.id && next.profileId === from.profileId) return;
  if (provider === 'beside-chatgpt' && !next.profileId) { status('ChatGPT에 로그인한 뒤 구독 모델로 바꿀 수 있어요.'); return; }
  const target = models.find(m => m.provider === provider && m.id === id);
  if (provider !== 'beside-chatgpt' && target?.keyEntered === false) { status(providerName(provider) + ' API 키를 넣은 뒤 이 모델로 바꿀 수 있어요.'); return; }
  modelRequest = { key: sessionId, requestId: requestKey() };
  ownModel.add(modelRequest.requestId);
  command({ type: 'model', model: next, requestId: modelRequest.requestId });
  labelModel();
}
const modelName = model => models.find(m => m.provider === model?.provider && m.id === model?.id)?.name || model?.id || '모델';
// The running response's or summary's model, named only as the service said it.
const startedWith = () => activeModel ? modelName(activeModel) + ' 모델' : (compacting ? '요약' : '응답') + '을 시작한 모델';
// When the change applies, and what of the history the new model cannot take.
function modelChanged(event) {
  const name = modelName(event.session.model);
  const parts = [compacting ? `진행 중인 요약은 ${startedWith()}로 마치고, 다음 요청부터 ${name} 모델로 보내요.`
    : busy ? `다음 요청과 대기 메시지부터 ${name} 모델로 보내요. 진행 중인 응답과 방향 전환 메시지는 ${startedWith()}로 마쳐요.`
      : `다음 질문부터 ${name} 모델로 이 대화를 이어가요.`];
  if (event.omitted?.images > 0) parts.push(`이전 이미지 ${event.omitted.images}개는 이 모델이 읽지 못해 생략 표시로 보내요.`);
  if (event.omitted?.reasoning > 0) parts.push(`이전 모델의 암호화된 추론 ${event.omitted.reasoning}건은 이 모델에 보낼 수 없어 빼고 보내요.`);
  return parts.join(' ');
}
function renderAuth() {
  const states = { connected: 'ChatGPT가 연결됐어요', disconnected: '연결된 계정이 없어요', authorizing: '브라우저에서 로그인을 마쳐 주세요',
    validating: '연결을 확인하고 있어요', cancelled: '로그인을 취소했어요', reauth_required: '다시 로그인해 주세요',
    permission_required: 'ChatGPT 구독 사용 권한이 필요해요', temporarily_unavailable: '잠시 후 다시 시도해 주세요',
    storage_unavailable: '안전한 인증 저장소를 사용할 수 없어요', refresh_unknown: '갱신 결과를 확인할 수 없어요. 다시 로그인해 주세요',
    configuration_error: '로그인 연결을 완료하지 못했어요. 다시 시도해 주세요' };
  $('auth-status').textContent = states[authState?.state] || '연결 상태를 확인해 주세요';
  $('auth-status').dataset.state = authState?.state || '';
  $('auth-profile').replaceChildren();
  for (const profile of authState?.profiles || []) $('auth-profile').add(new Option(profile.displayName || 'ChatGPT 계정', profile.id));
  $('auth-profile').value = authState?.activeProfileId || '';
  $('auth-profile-row').hidden = (authState?.profiles?.length || 0) < 2;
  const pending = ['authorizing', 'validating'].includes(authState?.state);
  const unavailable = authState?.state === 'storage_unavailable';
  $('auth-login').disabled = authBusy || pending || unavailable;
  $('auth-login').hidden = authState?.state === 'connected';
  $('auth-cancel').hidden = !pending; $('auth-cancel').disabled = authBusy;
  $('auth-manage').hidden = !authState?.activeProfileId;
  for (const id of ['auth-profile', 'auth-reconnect', 'auth-models', 'auth-logout']) $(id).disabled = authBusy || pending || !authState?.activeProfileId || unavailable;
}
async function refreshAuth() {
  authState = await api('auth'); renderAuth();
  const profile = connectedProfile();
  const key = profile ? profile.id + ':' + profile.epoch + ':connected' : '';
  if (profile && profile.id !== lastConnectedProfileId) {
    preferSubscription = true; manualSelection = false;
  }
  lastConnectedProfileId = profile?.id || null;
  if (key && authState.planNoticeRequired && !$('plan-notice').open) { closeLayers(); $('plan-notice').showModal(); }
  if (key && key !== authCatalogKey) {
    authCatalogKey = key;
    await api('auth/models', {}); await reloadModels();
  } else if (!key && authCatalogKey) { authCatalogKey = ''; await reloadModels(); }
  else { labelModel(); controls(); }
}
async function authAction(action, data = {}) {
  if (authBusy) return;
  authBusy = true; renderAuth();
  try {
    await api('auth/' + action, data);
    if (['select', 'logout'].includes(action)) authCatalogKey = '';
    if (action === 'models') {
      const profile = connectedProfile();
      authCatalogKey = profile ? profile.id + ':' + profile.epoch + ':connected' : '';
    }
    await refreshAuth(); await reloadModels();
  } catch (error) {
    try { authState = await api('auth'); } catch { /* Keep last known state on service loss. */ }
    status(humanError(error));
  } finally { authBusy = false; renderAuth(); labelModel(); controls(); }
}
const layerTriggers = { 'history-dialog': 'history-toggle', 'settings-dialog': 'settings-toggle', 'model-picker': 'model-toggle', 'reasoning-picker': 'reasoning-toggle' };
function closeLayer(id) {
  const dialog = $(id);
  if (dialog.open) dialog.close();
  $(layerTriggers[id]).setAttribute('aria-expanded', 'false');
  if (id === 'history-dialog') $('history').hidden = true;
  if (id === 'settings-dialog') $('settings').hidden = true;
}
function closeLayers() { for (const id of Object.keys(layerTriggers)) closeLayer(id); }
function positionModelMenu(id) {
  const { top, right } = $('composer').getBoundingClientRect();
  $(id).style.right = Math.max(12, window.innerWidth - right) + 'px';
  $(id).style.setProperty('--picker-bottom', Math.max(8, window.innerHeight - top + 6) + 'px');
}
function openLayer(id) {
  if ($(id).open) { closeLayer(id); return; }
  if ($('plan-notice').open) return;
  closeLayers();
  if (id === 'history-dialog') { $('history').hidden = false; loadHistory().catch(e => status(humanError(e))); }
  if (id === 'settings-dialog') { $('settings').hidden = false; refreshAuth().catch(e => status(humanError(e))); }
  if (id === 'model-picker' || id === 'reasoning-picker') {
    if (id === 'model-picker') { $('model-search').value = ''; renderModelList(); } else renderReasoningList();
    // The menu opens upward above the input card, aligned with the model trigger.
    positionModelMenu(id);
  }
  $(layerTriggers[id]).setAttribute('aria-expanded', 'true');
  $(id).showModal();
}
function moveFocus(container, event) {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  const items = [...container.querySelectorAll('button:not([disabled])')];
  if (!items.length) return;
  const index = items.indexOf(document.activeElement);
  const next = event.key === 'ArrowDown' ? items[(index + 1) % items.length] : items[(index - 1 + items.length) % items.length];
  next.focus(); event.preventDefault();
}
function growPrompt() {
  const prompt = $('prompt');
  const max = Math.max(28, Math.min(180, window.innerHeight * .3));
  prompt.style.height = 'auto';
  prompt.style.height = Math.min(max, Math.max(28, prompt.scrollHeight)) + 'px';
  prompt.style.overflowY = prompt.scrollHeight > max ? 'auto' : 'hidden';
  // Mode/visibility messages and viewport resize both reflow this document.
  // Keep open menus aligned after either path, including attachment growth.
  for (const id of ['model-picker', 'reasoning-picker']) if ($(id).open) positionModelMenu(id);
}
function messageText(message) {
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content || [];
  return content.filter(block => block?.type === 'text').map(block => block.text || '').join('');
}
function copyAction(message) {
  const actions = document.createElement('div'); actions.className = 'message-actions';
  const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-button';
  button.setAttribute('aria-label', '답변 복사'); button.title = '복사'; button.innerHTML = icons.copy;
  button.onclick = () => navigator.clipboard?.writeText(messageText(message)).then(() => {
    button.dataset.done = 'true'; button.title = '복사됨';
    setTimeout(() => { delete button.dataset.done; button.title = '복사'; }, 1500);
  }).catch(() => status('복사하지 못했어요.'));
  actions.append(button);
  return actions;
}
function welcome() {
  const box = document.createElement('div'); box.id = 'welcome';
  const brand = document.createElement('div'); brand.className = 'brand';
  const mark = document.createElement('img'); mark.src = '/brand-logo.png'; mark.alt = ''; mark.width = 64; mark.height = 64;
  brand.append(mark);
  const title = document.createElement('h1'); title.className = 'sr-only'; title.textContent = '새 대화';
  box.append(brand, title);
  if (!selectionReady()) {
    const hint = document.createElement('p');
    hint.textContent = needsKey() ? providerName(selected().provider) + ' API 키를 넣으면 바로 대화할 수 있어요.' :
      'ChatGPT로 로그인하거나 API 키를 연결하면 대화를 시작할 수 있어요.';
    const action = document.createElement('button'); action.type = 'button'; action.className = 'welcome-action';
    action.textContent = '연결 설정'; action.onclick = () => openSettings(needsKey() ? selected().provider : undefined);
    box.append(hint, action);
  }
  return box;
}
function updateJumpButton() {
  const list = $('messages');
  $('jump-latest').hidden = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  $('jump-latest').dataset.running = String(busy);
}
function jumpToLatest(smooth = false) {
  const list = $('messages');
  list.scrollTo({ top: list.scrollHeight, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' });
  updateJumpButton();
}
function reconcileRows(list, rows) {
  // Keep settled message DOM attached: selection and expanded thoughts survive deltas.
  rows.forEach((row, index) => { if (list.childNodes[index] !== row) list.insertBefore(row, list.childNodes[index] || null); });
  while (list.childNodes.length > rows.length) list.lastChild.remove();
}
async function copyCode(text, button) {
  try {
    await navigator.clipboard.writeText(text); button.textContent = '복사됨';
    setTimeout(() => { button.textContent = '복사'; }, 1500);
  } catch { status('코드를 복사하지 못했어요.'); }
}
function render() {
  const list = $('messages'), oldTop = list.scrollTop;
  const nearBottom = followNextRender || list.scrollHeight - oldTop - list.clientHeight < 80;
  const desired = [];
  if (!messages.length && !partial && !busy) desired.push(welcome());
  const browserTools = { read_current_page: '읽은 페이지', read_attached_tab: '첨부한 탭 읽기', open_task_tab: '작업 탭 열기', read_task_tab: '작업 탭 읽기', list_task_tabs: '작업 탭 목록', click_task_element: '요소 클릭', fill_task_element: '텍스트 입력', select_task_option: '항목 선택', close_task_tab: '작업 탭 닫기', list_task_logins: '저장된 로그인 확인', fill_task_login: '로그인 정보 채우기' };
  const rows = [...messages, ...(partial ? [partial] : [])].filter(message => ['user', 'assistant', 'compaction', 'branch'].includes(message.role) || message.role === 'toolResult' && Object.hasOwn(browserTools, message.toolName));
  // A branch whose start marker was edited away still shows where it came from.
  if (sessionParent && messages.length && !messages.some(message => message.role === 'branch')) desired.push(branchRow({ id: sessionParent.id }));
  // Messages before the latest summary's boundary stay readable but are no longer sent.
  const summarizedBefore = latestCompactionBoundary(messages);
  const lastAssistant = [...messages].reverse().find(message => message.role === 'assistant');
  const positions = new Map(messages.map((message, index) => [message, index]));
  for (const [rowIndex, message] of rows.entries()) {
    if (editing?.key === sessionId && message.role === 'user' && positions.get(message) === editing.index) { desired.push(editorRow(message)); continue; }
    const cached = message !== partial && renderedMessages.get(message);
    if (cached) {
      if (message.role === 'assistant') cached.className = 'message assistant' + (message === lastAssistant && !busy ? ' last' : '');
      markSummarized(cached, positions.get(message) < summarizedBefore);
      desired.push(cached); continue;
    }
    if (message.role === 'compaction') { const row = compactionRow(message); renderedMessages.set(message, row); desired.push(row); continue; }
    if (message.role === 'branch') { const row = branchRow(message.parent); renderedMessages.set(message, row); desired.push(row); continue; }
    if (message.role === 'toolResult') {
      // Aside-style step row: status icon, then the action and its page.
      const row = document.createElement('div'); row.className = 'page-source'; row.dataset.state = message.isError ? 'error' : 'done';
      row.innerHTML = message.isError ? icons.alert : icons.done;
      if (message.isError) row.append(browserTools[message.toolName] + ' · 완료하지 못했어요');
      else {
        const link = document.createElement('a');
        const url = message.details?.url;
        link.textContent = browserTools[message.toolName] + (message.details?.title ? ' · ' + message.details.title : '');
        if (typeof url === 'string' && /^https?:\/\//.test(url)) { link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; }
        row.append(link);
        if (message.details?.truncated) row.append(' · 일부 내용');
      }
      markSummarized(row, positions.get(message) < summarizedBefore);
      renderedMessages.set(message, row); desired.push(row); continue;
    }
    const row = document.createElement('article'); row.className = 'message ' + message.role;
    row.setAttribute('aria-label', message.role === 'user' ? '내 메시지' : 'Beside 답변');
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content || [];
    const tabs = message.role === 'user' && Array.isArray(message.attachments) ? message.attachments.slice(0, MAX_TABS) : [];
    const sentFiles = message.role === 'user' && Array.isArray(message.files) ? message.files.slice(0, FILE_LIMITS.files) : [];
    for (const [blockIndex, block] of content.entries()) {
      if (!block) continue;
      if (block.type === 'text' && tabs.length) appendMentionText(row, block.text, tabs);
      else if (block.type === 'text') appendMessageText(row, block.text, { markdown: message.role === 'assistant', onCopy: copyCode });
      else if (block.type === 'thinking' && block.thinking) {
        const details = document.createElement('details'), summary = document.createElement('summary'), text = document.createElement('div');
        const thoughtKey = rowIndex + ':' + blockIndex, version = generation;
        details.open = thoughtStates.get(thoughtKey) === true;
        details.ontoggle = () => { if (version === generation) thoughtStates.set(thoughtKey, details.open); };
        summary.textContent = '생각 과정'; text.textContent = block.thinking; details.append(summary, text); row.append(details);
      }
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      const error = document.createElement('div'); error.className = 'message-error' + (message.stopReason === 'aborted' ? ' aborted' : '');
      error.innerHTML = icons.alert;
      const text = document.createElement('p');
      const hints = { usage_limited: 'ChatGPT 사용 한도에 도달했어요. 구독 사용량에서 한도를 확인해 주세요.',
        temporarily_unavailable: '지금은 서비스에 연결할 수 없어요. 잠시 후 다시 시도해 주세요.', reauth_required: 'ChatGPT에 다시 로그인해 주세요.',
        permission_required: 'ChatGPT 구독 사용 권한을 확인해 주세요.', storage_unavailable: '안전한 인증 저장소를 사용할 수 없어요.',
        refresh_unknown: '인증 갱신을 확인하지 못했어요. 다시 로그인해 주세요.', session_changed: '계정 연결이 변경됐어요. 새 대화를 시작해 주세요.',
        model_unavailable: '이 계정의 모델 목록을 새로고침해 주세요.', response_incomplete: '응답이 중간에 끝났어요. 필요한 내용을 다시 물어봐 주세요.',
        stream_interrupted: '응답 연결이 끊어졌어요. 잠시 후 다시 시도해 주세요.',
        reasoning_unsupported: '이 모델이 지금 이 추론 강도를 받지 않아서 보내지 않았어요. 추론 강도를 다시 골라 주세요.', context_full: contextFull(message) };
      text.textContent = message.stopReason === 'aborted' ? '응답을 중단했어요.' : hints[message.errorCode] ||
        (selected().provider !== 'beside-chatgpt' ? providerName(selected().provider) + ' API 연결을 확인해 주세요. ChatGPT 구독 로그인과 API 키는 별도예요.' : '응답을 완료하지 못했어요. 연결 상태를 확인해 주세요.');
      error.append(text);
      if (message.stopReason === 'error' && message.errorCode !== 'context_full') {
        const action = document.createElement('button'); action.type = 'button'; action.textContent = '연결 설정'; action.onclick = () => openSettings();
        error.append(action);
      }
      row.append(error);
    }
    if (message.role === 'assistant' && message !== partial && messageText(message).trim()) {
      if (message === lastAssistant && !busy) row.className += ' last';
      const actions = copyAction(message);
      // A finished answer (no pending tool call) can start a branch; branches do not branch again.
      if (sessionId && !sessionParent && branchable(message)) actions.append(branchButton(message));
      row.append(actions);
    }
    if (row.children.length || sentFiles.length) {
      const turn = message.role === 'user' ? userTurn(row, tabs, sentFiles, message) : row;
      if (message !== partial) renderedMessages.set(message, turn);
      markSummarized(turn, positions.get(message) < summarizedBefore);
      desired.push(turn);
    }
  }
  if (compacting || autoCompaction === 'running') {
    const pending = document.createElement('div'); pending.className = 'pending compaction-pending';
    const label = document.createElement('span'); label.className = 'shimmer';
    label.textContent = compacting ? (muted ? '요약을 취소하는 중' : '대화를 요약하는 중') : muted ? '중단하는 중' : '대화가 길어 자동으로 요약하는 중';
    pending.append(label); desired.push(pending);
  } else if (autoCompaction === 'failed') {
    // Aside's "Compaction failed" row, until the next response starts.
    const failed = document.createElement('div'); failed.className = 'compaction-row compaction-failed'; failed.setAttribute('role', 'note');
    failed.textContent = '자동 요약에 실패했어요'; desired.push(failed);
  }
  if (busy && autoCompaction !== 'running' && !messageText(partial || {}).trim()) {
    // Aside shows a shimmering progress line until the first visible text arrives.
    const pending = document.createElement('div'); pending.className = 'pending' + (toolProgress[activeTool?.name] && !muted ? ' tool' : '');
    const label = document.createElement('span'); label.className = 'shimmer'; label.textContent = muted ? '중단하는 중' : toolProgress[activeTool?.name] || '생각하는 중';
    pending.append(label); desired.push(pending);
  }
  reconcileRows(list, desired);
  list.scrollTop = nearBottom ? list.scrollHeight : oldTop;
  followNextRender = false; updateJumpButton();
}
function branchable(message) {
  return message.role === 'assistant' && message.stopReason !== 'toolUse' &&
    !(Array.isArray(message.content) && message.content.some(block => block?.type === 'toolCall'));
}
function branchButton(message) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-button branch-action';
  button.setAttribute('aria-label', '이 답변에서 새 대화로 분기'); button.title = '분기'; button.innerHTML = icons.branch;
  button.onclick = () => branchFrom(messages.indexOf(message));
  return button;
}
const requestKey = () => globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
function branchFrom(index) {
  if (!sessionId || branching || index < 0) return;
  if (!connected || opening) { status('연결을 기다려 주세요.'); return; }
  branching = { key: sessionId, requestId: requestKey() };
  try {
    command({ type: 'branch', revision, index, requestId: branching.requestId });
    status('이 답변까지의 대화로 새 대화를 만드는 중', true);
  } catch (error) { branching = null; status(humanError(error)); }
}
// Aside's "Branched from" divider: where this conversation started, and a way back.
function branchRow(parent) {
  const row = document.createElement('div'), label = document.createElement('span'), link = document.createElement('button');
  row.className = 'branch-row'; row.setAttribute('role', 'note');
  label.textContent = '분기한 대화 ·';
  link.type = 'button'; link.className = 'branch-parent';
  link.textContent = parent?.title || historyItems.find(item => item.id === parent?.id)?.title || '원래 대화';
  link.title = '원래 대화 열기';
  link.onclick = () => { if (parent?.id && /^[a-f0-9-]{36}$/.test(parent.id)) openSession(parent.id); };
  row.append(label, link);
  return row;
}
const branchErrors = { stale_revision: '대화가 그사이 바뀌었어요. 최신 내용에서 다시 분기해 주세요.',
  branch_unavailable: '이 답변에서는 분기할 수 없어요.', branch_failed: '분기한 대화를 만들지 못했어요. 원래 대화는 그대로예요.' };
const modelErrors = { model_unavailable: '이 모델은 지금 쓸 수 없어요. 로그인·API 키·연결 설정을 확인해 주세요. 대화 모델은 그대로예요.',
  pending_images: '대기 중인 메시지의 이미지를 이 모델이 읽지 못해요. 그 메시지를 지운 뒤 바꿔 주세요. 대화 모델은 그대로예요.',
  context_too_large: '대화가 이 모델의 컨텍스트 한도보다 길어요. 대화를 요약해 줄인 뒤 바꿔 주세요. 대화 모델은 그대로예요.',
  model_failed: '모델을 바꾸지 못했어요. 대화 모델은 그대로예요.' };
const reasoningErrors = { reasoning_unsupported: '이 모델은 고른 추론 강도를 지원하지 않아요. 다른 강도를 골라 주세요.',
  model_not_ready: '모델 연결을 확인한 뒤 추론 강도를 바꿀 수 있어요. 지금 강도는 그대로예요.' };
// The record's boundary, checked as the service checks it; -1 when none applies.
function latestCompactionBoundary(list) {
  for (let at = list.length - 1; at >= 0; at--) {
    if (list[at]?.role !== 'compaction') continue;
    const first = list[at].firstKept;
    return Number.isSafeInteger(first) && first > 0 && first < at && list[first]?.role === 'user' ? first : -1;
  }
  return -1;
}
function markSummarized(row, summarized) {
  if (summarized) { row.dataset.context = 'summarized'; row.title = '요약에 담겨 이 원문은 이제 모델에 보내지 않아요'; }
  else if (row.dataset?.context) { delete row.dataset.context; row.title = ''; }
}
// Aside's "Context compacted" row; its summary opens on request.
function compactionRow(record) {
  const row = document.createElement('div'), details = document.createElement('details'), summary = document.createElement('summary'), body = document.createElement('div');
  row.className = 'compaction-row'; row.setAttribute('role', 'note');
  const estimate = value => Number(value || 0).toLocaleString('ko-KR');
  summary.textContent = (record.auto ? '대화를 자동으로 요약했어요' : '대화를 요약했어요') + ' · 약 ' + estimate(record.tokensBefore) + ' → ' + estimate(record.tokensAfter) + ' 토큰(추정)';
  details.append(summary);
  const note = document.createElement('p'); note.className = 'compaction-note';
  note.textContent = (record.auto ? '모델이 한 번에 받을 수 있는 길이에 가까워져 자동으로 요약했어요. ' : '') +
    '이후 질문에는 이 요약과 최근 대화만 보내요. 원래 메시지는 위에 그대로 남아 있어요.';
  body.className = 'compaction-summary';
  appendMessageText(body, record.summary, { markdown: true, onCopy: copyCode });
  details.append(note, body); row.append(details);
  return row;
}
function requestCompact(instructions, typed = '') {
  if (!sessionId) { status('대화를 시작한 뒤 요약할 수 있어요.'); return false; }
  if (busy || compacting || compactRequest || opening || !connected) { status('응답이나 요약이 끝난 뒤 다시 시도해 주세요.'); return false; }
  if (instructions && instructions.length > 2000) { status(compactErrors.compact_invalid); return false; }
  try {
    command({ type: 'compact', revision, ...(instructions ? { instructions } : {}) });
    compactRequest = { key: sessionId, typed };
    controls();
    return true;
  } catch (error) { status(humanError(error)); return false; }
}
// A response stopped before a request because automatic compaction could not
// make it fit the model. Before its first request nothing of it was sent; later,
// what earlier requests answered and their tools did stays, and sending the same
// question again could repeat those actions.
const contextFullCauses = {
  summary_failed: '대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 자동 요약을 만들지 못해',
  save_failed: '대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 자동 요약을 저장하지 못해',
  no_reduction: '대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 요약해도 짧아지지 않아',
  still_too_large: '앞부분을 요약해도 모델이 한 번에 받을 수 있는 길이를 넘어',
  too_short: '모델이 한 번에 받을 수 있는 길이를 넘는데 더 요약할 앞부분이 없어',
  already_compacted: '모델이 한 번에 받을 수 있는 길이를 넘는데 더 요약할 앞부분이 없어',
  limit_reached: '이번 응답에서 자동 요약을 이미 여러 번 해서' };
function contextFull(message) {
  const reason = message?.contextFull?.reason, afterSteps = message?.contextFull?.afterSteps === true;
  const cause = Object.hasOwn(contextFullCauses, reason) ? contextFullCauses[reason] : '대화가 모델이 한 번에 받을 수 있는 길이에 가까운데 자동 요약으로 줄이지 못해';
  if (afterSteps) return cause + ' 다음 단계를 모델에 보내지 않고 멈췄어요. 이번 응답에서 앞서 받은 답변과 실행한 도구 결과는 위에 그대로 남아 있어요. ' +
    '같은 질문을 다시 보내면 이미 한 작업을 되풀이할 수 있으니, 이어서 할 일만 요청해 주세요.';
  return cause + ' 이 질문을 모델에 보내지 않았어요. 대화와 질문은 그대로 남아 있어요. ' +
    (['summary_failed', 'save_failed'].includes(reason) ? '다시 보내면 요약을 다시 시도해요.' : '질문이나 첨부를 줄이거나 새 대화에서 이어가 주세요.');
}
const compactErrors = { too_short: '아직 요약할 만큼 대화가 길지 않아요.', already_compacted: '마지막 요약 뒤로 새 대화가 없어요.',
  busy: '응답이나 요약이 끝난 뒤 다시 시도해 주세요.', model_not_ready: '모델 연결을 확인해 주세요. 대화는 그대로예요.',
  stale_revision: '대화가 그사이 바뀌었어요. 다시 시도해 주세요.', summary_failed: '요약을 만들지 못했어요. 기존 대화를 그대로 사용해요.',
  save_failed: '요약을 저장하지 못했어요. 기존 대화를 그대로 사용해요.', cancelled: '요약을 취소했어요. 기존 대화를 그대로 사용해요.',
  no_reduction: '요약해도 대화가 더 짧아지지 않아 기존 대화를 그대로 사용해요.', compact_invalid: '요약 지시는 2,000자까지 쓸 수 있어요.', compact_unavailable: '이 대화는 요약할 수 없어요.' };
// Aside shows a sent message's attachments as cards above it: title, then site or
// type; below it, on hover or focus, its time, Copy and Edit.
function userTurn(row, tabs, sentFiles = [], message = null) {
  const turn = document.createElement('div');
  turn.className = 'user-turn';
  // Aside marks a message delivered into a running response.
  if (message?.delivery?.mode === 'steer') {
    const tag = document.createElement('span'); tag.className = 'steer-tag'; tag.innerHTML = icons.steer; tag.append('방향 전환');
    tag.title = '진행 중인 응답의 다음 단계 전에 전달한 메시지'; turn.append(tag);
  }
  if (tabs.length || sentFiles.length) turn.append(sentAttachments(tabs, sentFiles));
  if (row.children.length) turn.append(row);
  if (message) turn.append(userActions(message));
  return turn;
}
function sentAttachments(tabs, sentFiles) {
  const list = document.createElement('div');
  list.className = 'message-attachments'; list.setAttribute('aria-label', '참고한 탭');
  for (const tab of tabs) {
    const href = tab.available === true && typeof tab.url === 'string' && /^https?:\/\//.test(tab.url) ? tab.url : null;
    const card = document.createElement(href ? 'a' : 'div'), text = document.createElement('span'), name = document.createElement('span'), detail = document.createElement('span');
    card.className = 'attachment-chip'; card.dataset.state = href ? 'ready' : 'stale';
    if (href) { card.href = href; card.target = '_blank'; card.rel = 'noopener noreferrer'; }
    card.innerHTML = href ? icons.globe : icons.alert;
    text.className = 'attachment-text'; name.className = 'attachment-name'; name.textContent = tab.name || tab.host || '탭';
    detail.className = 'attachment-host';
    detail.textContent = href ? tab.host : tab.reason === 'edited' ? '수정한 질문에서는 다시 읽지 않았어요' : tab.reason === 'editing' ? '수정하면 다시 읽지 않아요' : '보내기 전에 바뀌어 읽지 못했어요';
    card.title = (tab.name || tab.host || '탭') + (href ? ' — ' + tab.host : '');
    text.append(name, detail); card.append(text); list.append(card);
  }
  for (const file of sentFiles) list.append(fileCard(file, { sent: true }));
  return list;
}
function userActions(message) {
  const actions = document.createElement('div'); actions.className = 'message-actions user-actions';
  if (Number.isFinite(message.timestamp)) {
    const time = document.createElement('time'); time.textContent = new Date(message.timestamp).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
    actions.append(time);
  }
  const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'icon-button';
  copy.setAttribute('aria-label', '질문 복사'); copy.title = '복사'; copy.innerHTML = icons.copy;
  copy.onclick = () => navigator.clipboard?.writeText(messageText(message)).then(() => { copy.dataset.done = 'true'; setTimeout(() => { delete copy.dataset.done; }, 1500); })
    .catch(() => status('복사하지 못했어요.'));
  const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'icon-button edit-action';
  edit.setAttribute('aria-label', '질문 수정'); edit.title = '수정'; edit.innerHTML = icons.edit;
  edit.onclick = () => beginEdit(messages.indexOf(message));
  actions.append(copy, edit);
  return actions;
}

// The edited question replaces this one and everything after it; the history
// before it stays. Files go again with their stored content; attached tabs are
// not read again (their references were spent), and the editor says so.
function beginEdit(index) {
  const message = messages[index];
  if (message?.role !== 'user' || !sessionId || editing?.sending) return;
  if (busy || compacting || compactRequest || opening || !connected) { status('응답이나 요약이 끝난 뒤 수정할 수 있어요.'); return; }
  editing = { key: sessionId, index, revision, text: messageText(message), sending: false, row: null };
  render(); focusEditor();
}
function focusEditor() {
  const input = editing?.input;
  if (!input) return;
  input.focus(); input.setSelectionRange?.(input.value.length, input.value.length);
}
function editorRow(message) {
  if (editing.row) return editing.row;
  const tabs = Array.isArray(message.attachments) ? message.attachments.slice(0, MAX_TABS) : [];
  const sentFiles = Array.isArray(message.files) ? message.files.slice(0, FILE_LIMITS.files) : [];
  const turn = document.createElement('div'), box = document.createElement('div'), input = document.createElement('textarea');
  const buttons = document.createElement('div'), cancel = document.createElement('button'), send = document.createElement('button');
  turn.className = 'user-turn editing';
  if (tabs.length || sentFiles.length) turn.append(sentAttachments(tabs.map(tab => ({ ...tab, available: false, reason: 'editing' })), sentFiles));
  box.className = 'message-editor'; box.setAttribute('role', 'group'); box.setAttribute('aria-label', '질문 수정');
  input.className = 'edit-input'; input.rows = 3; input.value = editing.text; input.placeholder = '질문 수정'; input.setAttribute('aria-label', '수정할 질문');
  const guard = createEnterGuard();
  input.addEventListener('compositionstart', () => guard.start());
  input.addEventListener('compositionend', () => guard.end());
  input.oninput = () => { editing.text = input.value; updateEditor(); };
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); cancelEdit(); return; }
    // Enter or ⌘/Ctrl+Enter sends; Shift+Enter is a new line; an IME's Enter is its own.
    if (guard.shouldSubmit(event)) { event.preventDefault(); sendEdit(); }
  };
  box.append(input);
  if (tabs.length) {
    const note = document.createElement('p'); note.className = 'edit-note';
    note.textContent = '첨부한 탭은 다시 읽지 않아요. 탭 내용이 필요하면 다음 질문에 @로 다시 첨부해 주세요.';
    box.append(note);
  }
  buttons.className = 'edit-actions';
  cancel.type = 'button'; cancel.className = 'edit-cancel'; cancel.textContent = '취소'; cancel.onclick = () => cancelEdit();
  send.type = 'button'; send.className = 'edit-send'; send.onclick = () => sendEdit();
  buttons.append(cancel, send); box.append(buttons); turn.append(box);
  Object.assign(editing, { row: turn, input, send, cancel, files: sentFiles });
  updateEditor();
  return turn;
}
function updateEditor() {
  if (!editing?.row) return;
  const empty = !editing.input.value.trim() && !editing.files.length;
  editing.send.disabled = editing.sending || busy || compacting || !!compactRequest || opening || !connected || empty;
  editing.send.textContent = editing.sending ? '보내는 중…' : '보내기';
  editing.cancel.disabled = editing.sending; editing.input.readOnly = editing.sending;
  editing.row.dataset.state = editing.sending ? 'sending' : 'editing';
  editing.row.setAttribute('aria-busy', String(editing.sending));
}
function sendEdit() {
  if (!editing || editing.sending) return;
  const message = messages[editing.index], text = editing.input.value.trim();
  if (message?.role !== 'user' || editing.key !== sessionId) { closeEditor(); return; }
  if (!text && !editing.files.length) return;
  if (busy || compacting || compactRequest || opening || !connected) { status('응답이나 요약이 끝난 뒤 보낼 수 있어요.'); return; }
  if (editing.files.some(file => file.kind === 'image') && selectedCatalogModel()?.images !== true) { status(FILE_ERRORS.images_unsupported); return; }
  editing.sending = true; updateEditor();
  try {
    command({ type: 'edit', revision: editing.revision, index: editing.index, text });
    status('수정한 질문을 보내는 중', true);
  } catch (error) { editing.sending = false; updateEditor(); status(humanError(error)); }
}
function closeEditor() { editing = null; render(); }
function cancelEdit() { closeEditor(); status(''); $('prompt').focus(); }
// Leaving a conversation keeps its unsent edit for when it is opened again.
function stashEdit() {
  if (editing && !editing.sending) editDrafts.set(editing.key, { index: editing.index, revision: editing.revision, text: editing.input?.value ?? editing.text });
  editing = null;
}
// A snapshot is the service's word on this conversation: an edit opened on an
// older revision closes, and one that was being sent either landed or did not.
function reconcileEdit() {
  if (editing && editing.key === sessionId) {
    if (editing.revision !== revision || messages[editing.index]?.role !== 'user') {
      const applied = editing.sending; editing = null;
      return applied ? '' : '대화가 바뀌어 수정을 닫았어요.';
    }
    if (editing.sending) { editing.sending = false; updateEditor(); return '수정한 질문을 보내지 못했어요. 다시 보내 주세요.'; }
    return '';
  }
  const draft = editDrafts.get(sessionId);
  editDrafts.delete(sessionId);
  if (!draft) return '';
  if (draft.revision !== revision || messages[draft.index]?.role !== 'user') return '대화가 바뀌어 수정을 닫았어요.';
  editing = { key: sessionId, ...draft, sending: false, row: null };
  return '';
}
function historyGroup(time) {
  const day = 86400000, today = new Date(); today.setHours(0, 0, 0, 0);
  const value = Number(time) || 0, start = today.getTime();
  return value >= start ? '오늘' : value >= start - day ? '어제' : value >= start - 6 * day ? '지난 7일' : '이전';
}
async function loadHistory() {
  historyItems = await api('sessions');
  $('history').replaceChildren();
  if (!historyItems.length) { const hint = document.createElement('p'); hint.className = 'menu-empty'; hint.textContent = '아직 저장된 대화가 없어요.'; $('history').append(hint); }
  let group = null;
  for (const item of historyItems) {
    const name = historyGroup(item.updatedAt);
    if (name !== group) {
      group = name;
      const label = document.createElement('div'); label.className = 'menu-label'; label.textContent = name; $('history').append(label);
    }
    const button = document.createElement('button'); button.type = 'button'; button.className = 'menu-item';
    button.textContent = item.title || '제목 없는 대화';
    if (item.parent) { const tag = document.createElement('span'); tag.className = 'branch-tag'; tag.textContent = '분기'; button.append(tag); }
    button.title = item.title || '제목 없는 대화'; button.setAttribute('aria-current', String(item.id === sessionId));
    button.onclick = () => openSession(item.id); $('history').append(button);
  }
  renderHub();
  const current = historyItems.find(item => item.id === sessionId);
  if (current) setTitle(current.title || '대화'); else if (sessionId) setTitle('대화'); else setTitle('새 대화', true);
}
function openSession(id, focus = null) {
  if (!connected || opening) return;
  clearFound(); searchFocus = focus ? { id, ...focus } : null;
  branching = null; sessionParent = null; sessionThinking = null; reasoningRequest = null; modelRequest = null; activeModel = null; pending = []; held = null; if (openNotice?.id !== id) openNotice = null;
  setView('chat'); saveDraft(); stashEdit(); compacting = false; compactRequest = null; autoCompaction = null;
  thoughtStates.clear(); followNextRender = true; activeTool = null; generation++; sessionId = id; sessionModel = null; opening = true; busy = false; muted = false; partial = null;
  restoreDraft(); labelReasoning();
  controls(); command({ type: 'subscribe', sessionId }); closeLayers();
}
function startNewChat(useSubscription = false) {
  if (opening) return;
  clearFound(); searchFocus = null;
  branching = null; sessionParent = null; sessionThinking = null; reasoningRequest = null; modelRequest = null; activeModel = null; pending = []; held = null; openNotice = null;
  setView('chat'); saveDraft(); stashEdit(); compacting = false; compactRequest = null; autoCompaction = null;
  if (useSubscription && connectedProfile()) {
    manualSelection = false;
    draftModel = chooseDraftModel({ catalog: models, previous: draftModel, connectedProfileId: connectedProfile().id, preferChatGPT: true });
  }
  thoughtStates.clear(); followNextRender = true; activeTool = null; generation++; sessionId = null; sessionModel = null; runId = null; seq = 0; messages = []; partial = null; busy = false; muted = false;
  restoreDraft();
  closeLayers();
  // Dropping this view leaves its background conversation running.
  // This deliberate reconnect suppresses onclose too: acknowledgements still
  // in flight must be reconciled when their conversation is opened again.
  for (const entry of outgoing.values()) if (!entry.failed) entry.unsure = true;
  connected = false; if (socket) { socket.onclose = null; socket.close(); } connect();
  setTitle('새 대화', true); modelOptions(); render(); controls(); status(''); growPrompt(); $('prompt').focus();
}
function packet(data) {
  if (data.op === 'ready') { connected = true; if (sessionId) { opening = true; command({ type: 'subscribe', sessionId }); } status(''); controls(); return; }
  if (data.op === 'branched') {
    if (!branching || data.requestId !== branching.requestId || typeof data.session?.id !== 'string') return;
    const sameView = branching.key === sessionId; branching = null;
    loadHistory().catch(() => {});
    // The notice is shown once the branch's own snapshot has replaced the view.
    if (sameView && /^[a-f0-9-]{36}$/.test(data.session.id)) { openNotice = { id: data.session.id, text: '분기한 대화예요. 원래 대화는 그대로 남아 있어요.' }; openSession(data.session.id); status(openNotice.text); }
    return;
  }
  if (data.op === 'accepted') {
    // Stored by the service; its pending list shows it from here on.
    outgoing.delete(data.requestId); controls(); return;
  }
  if (data.op === 'error') {
    if (data.command === 'queue' || data.command === 'steer') {
      // Refused: nothing was kept, and the message comes back to the input.
      const entry = outgoing.get(data.requestId);
      const code = data.command === 'steer' && data.code === 'images_unsupported' ? 'steer_images' : data.code;
      if (entry) { outgoing.delete(data.requestId); restoreOutgoing(entry, followUpErrors[code] || humanError({ code })); }
      controls(); return;
    }
    if (data.command === 'pending') { status(pendingErrors[data.code] || humanError({ code: data.code })); controls(); return; }
    if (data.command === 'model') {
      // Refused: the conversation keeps its model and level.
      ownModel.delete(data.requestId);
      if (!modelRequest || modelRequest.requestId !== data.requestId) return;
      const sameView = modelRequest.key === sessionId; modelRequest = null;
      if (sameView) { status(modelErrors[data.code] || humanError({ code: data.code })); labelModel(); }
      return;
    }
    if (data.command === 'reasoning') {
      // Refused: the conversation and the default both stay as they were.
      ownReasoning.delete(data.requestId);
      if (!reasoningRequest || reasoningRequest.requestId !== data.requestId) return;
      const sameView = reasoningRequest.key === sessionId; reasoningRequest = null;
      if (sameView) { status(reasoningErrors[data.code] || humanError({ code: data.code })); labelReasoning(); }
      return;
    }
    if (data.command === 'branch') {
      if (!branching || branching.requestId !== data.requestId) return;
      const sameView = branching.key === sessionId; branching = null;
      if (sameView) { status(branchErrors[data.code] || humanError({ code: data.code })); controls(); }
      return;
    }
    if (compactRequest) {
      // A refused compaction changes nothing; say why.
      // A typed /compact comes back to the input it was sent from.
      const { key, typed } = compactRequest; compactRequest = null;
      if (typed && key === sessionId && !$('prompt').value) { $('prompt').value = typed; attachmentText = typed; saveDraft(); growPrompt(); }
      status(compactErrors[data.code] || humanError({ code: data.code })); controls(); return;
    }
    opening = false; restorePendingSend(data.code);
    // A refused edit keeps its editor and text.
    if (editing?.sending) { editing.sending = false; updateEditor(); }
    status(humanError({ message: data.message, code: data.code })); controls(); return;
  }
  if (data.op === 'snapshot') {
    if (data.session.id !== sessionId) return;
    activeTool = data.activeTool || null; opening = false; messages = data.messages; partial = data.partial; runId = data.runId; seq = data.seq;
    compacting = data.compacting === true; compactRequest = null; autoCompaction = data.autoCompacting === true ? 'running' : null;
    sessionParent = data.session.parent && /^[a-f0-9-]{36}$/.test(data.session.parent.id) ? data.session.parent : null;
    sessionModel = data.session.model; busy = data.session.status === 'running'; muted = false;
    sessionThinking = data.session.thinkingLevel ?? null; reasoningRequest = null; modelRequest = null;
    activeModel = (busy || compacting) && data.activeModel?.provider ? data.activeModel : null;
    revision = Number.isSafeInteger(data.session.revision) ? data.session.revision : 0;
    pending = Array.isArray(data.pending) ? data.pending : []; held = typeof data.held === 'string' ? data.held : null;
    // A follow-up in flight when the connection dropped either reached the
    // service (it is listed, or already in the transcript) or it comes back.
    const reached = new Set([...pending.map(item => item.id), ...messages.flatMap(message => typeof message.delivery?.id === 'string' ? [message.delivery.id] : [])]);
    let lostNote = '';
    for (const [id, entry] of outgoing) {
      if (entry.key !== sessionId || !entry.unsure) continue;
      outgoing.delete(id);
      if (!reached.has(id)) { restoreOutgoing(entry, ''); lostNote = '연결이 끊겨 보내지 못한 메시지를 되돌렸어요. 다시 보내 주세요.'; }
    }
    const editNote = reconcileEdit();
    setTitle(data.session.title || '대화');
    modelOptions(); render(); controls();
    const opened = openNotice?.id === data.session.id ? openNotice.text : ''; openNotice = null;
    const focus = searchFocus?.id === data.session.id ? searchFocus : null; searchFocus = null;
    const searchNote = focus && !showResult(focus) ? '검색한 뒤 이 메시지가 바뀌어서 대화만 열었어요. 검색 결과를 새로 고쳤어요.' : '';
    if (searchNote) status(searchNote);
    else if (compacting) status('대화를 요약하는 중', true); else if (autoCompaction) status('대화가 길어 자동으로 요약하는 중', true); else if (busy) status('응답하는 중', true); else status(editNote || lostNote || opened || (data.session.status === 'interrupted' ? '이전 응답이 중단됐어요.' : ''));
    return;
  }
  if (data.op !== 'event' || data.seq <= seq || opening) return;
  const event = data.event;
  if (event.type === 'pending') {
    // The service's list for this conversation, after any change from any window.
    pending = Array.isArray(event.pending) ? event.pending : []; held = typeof event.held === 'string' ? event.held : null;
  } else if (['compaction_start', 'compacted', 'compaction_end'].includes(event.type)) {
    // Compaction is not a model run; its events carry no new run id.
    if (event.type === 'compaction_start') { compacting = true; compactRequest = null; muted = false; activeModel = event.model?.provider ? event.model : null; status('대화를 요약하는 중', true); }
    if (event.type === 'compacted' && event.message?.role === 'compaction' && event.index === messages.length) { messages.push(event.message); followNextRender = true; }
    if (event.type === 'compaction_end') {
      compacting = false; muted = false; activeModel = null;
      status(event.ok ? '대화를 요약했어요. 이후 질문에는 요약과 최근 대화를 보내요.' : compactErrors[event.code] || compactErrors.summary_failed);
    }
  } else if (event.type === 'revised') {
    // The service replaced the history after an edit (here or in another window).
    revision = Number.isSafeInteger(event.session?.revision) ? event.session.revision : revision;
    if (Array.isArray(event.messages)) messages = event.messages;
    partial = null; followNextRender = true;
    if (editing?.key === sessionId) editing = null;
  } else if (event.type === 'settings') {
    // The level or model changed here or in another window; the next request
    // uses it. This window's own level change, in the order asked, is also its
    // next draft's level; the service stored it as the default. Its own model
    // change is where its next new conversation starts.
    if (ownReasoning.delete(event.requestId) && isLevel(event.session?.thinkingLevel)) draftLevel(event.session.thinkingLevel);
    if (ownModel.delete(event.requestId) && event.session?.model?.provider) {
      draftModel = { ...event.session.model }; manualSelection = true; preferSubscription = false;
      if (isLevel(event.session.thinkingLevel)) draftLevel(event.session.thinkingLevel);
    }
    if (event.session?.id === sessionId) {
      sessionThinking = event.session.thinkingLevel ?? null;
      if (event.session.model?.provider) sessionModel = event.session.model;
      if (modelRequest && modelRequest.requestId === event.requestId) { modelRequest = null; status(modelChanged(event)); }
      modelOptions();
      if (reasoningRequest && reasoningRequest.requestId === event.requestId) {
        reasoningRequest = null;
        if (busy) status('추론 강도 ' + LEVEL_LABELS[currentLevel()] + ' · 진행 중인 응답은 그대로이고 다음 요청부터 적용돼요.');
      }
      labelReasoning();
    }
  } else if (event.type === 'run_start') {
    pendingSend = null; followNextRender = true; runId = data.runId; muted = false; busy = true; activeTool = null; partial = null; autoCompaction = null;
    activeModel = event.model?.provider ? event.model : null; status('응답하는 중', true); loadHistory().catch(() => {});
  }
  else if (data.runId !== runId) return;
  seq = data.seq;
  if (event.type === 'tool_progress') activeTool = event.tool;
  if (event.type === 'message_start' && !muted) partial = event.message;
  if (event.type === 'message_delta' && !muted) {
    partial ||= { role: 'assistant', content: [] };
    const kind = event.kind === 'thinking_delta' ? 'thinking' : 'text';
    const block = partial.content[event.contentIndex] ||= { type: kind, [kind]: '' };
    block[kind] = (block[kind] || '') + event.delta;
  }
  if (event.type === 'message_end') { messages.push(event.message); partial = null; }
  if (event.type === 'interrupting') { muted = true; status('중단하는 중', true); }
  if (event.type === 'auto_compaction_start') { autoCompaction = 'running'; status('대화가 길어 자동으로 요약하는 중', true); }
  if (event.type === 'auto_compaction_end') {
    autoCompaction = event.ok || event.code === 'cancelled' ? null : 'failed';
    if (event.ok) status('대화를 자동으로 요약했어요. 이어서 답하는 중', true);
  }
  if (event.type === 'error') status(humanError({ message: event.message, code: event.errorCode }));
  if (event.type === 'run_end') {
    busy = false; muted = false; partial = null; activeTool = null; activeModel = null;
    // Preparation failed or was stopped before a revised event. Keep the edit
    // editable; its original conversation is still current on the service.
    if (editing?.sending) editing.sending = false;
    const full = event.status === 'errored' && messages.at(-1)?.errorCode === 'context_full';
    status(event.status === 'interrupted' ? '응답을 중단했어요.' : full ? contextFull(messages.at(-1)) :
      event.status === 'errored' ? '응답을 완료하지 못했어요. 연결 설정을 확인해 주세요.' : '', event.status === 'interrupted');
    loadHistory().catch(() => {});
  }
  render(); controls();
}
function connect() {
  socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/agents/chat');
  const current = socket;
  socket.onopen = () => current.send(JSON.stringify({ type: 'auth', token, context }));
  socket.onmessage = event => { if (socket === current) packet(JSON.parse(event.data)); };
  socket.onclose = event => {
    if (socket !== current) return;
    // The fate of a prompt in flight is unknown here; never restore it later.
    connected = false; pendingSend = null; branching = null; reasoningRequest = null; ownReasoning.clear(); modelRequest = null; ownModel.clear();
    // Whether a follow-up in flight arrived is known from the next snapshot.
    for (const entry of outgoing.values()) if (!entry.failed) entry.unsure = true;
    controls();
    if (event.code === 1008) { status('앱 연결이 만료됐어요. 패널을 다시 열어 주세요.'); return; }
    status('다시 연결하는 중…'); setTimeout(connect, 1000);
  };
}
for (const id of Object.keys(layerTriggers)) {
  $(id).addEventListener('click', event => { if (event.target === $(id)) { const r = $(id).getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) closeLayer(id); } });
  $(id).addEventListener('cancel', event => { event.preventDefault(); closeLayer(id); });
  $(id).addEventListener('close', () => { $(layerTriggers[id]).setAttribute('aria-expanded', 'false'); if (id === 'history-dialog') $('history').hidden = true; if (id === 'settings-dialog') $('settings').hidden = true; });
}
$('history').addEventListener('keydown', event => moveFocus($('history'), event));
$('model-picker').addEventListener('keydown', event => moveFocus($('model-list'), event));
// As in Aside, a number key picks that level from the menu.
$('reasoning-picker').addEventListener('keydown', event => {
  const choice = /^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey ? menuLevels(modelLevels())[Number(event.key) - 1] : null;
  if (choice) { event.preventDefault(); pickLevel(choice); return; }
  moveFocus($('reasoning-list'), event);
});
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => closeLayer(button.dataset.close);
$('history-toggle').onclick = () => openLayer('history-dialog');
$('settings-toggle').onclick = () => openSettings();
$('panel-expand').onclick = () => shellRequest({ type: 'expand' });
$('panel-hide').onclick = () => shellRequest({ type: 'hide' });
$('model-toggle').onclick = () => openLayer('model-picker');
$('reasoning-toggle').onclick = () => openLayer('reasoning-picker');
$('model-search').oninput = renderModelList;
$('model-settings').onclick = () => openSettings();
$('settings-models').onclick = () => openLayer('model-picker');
$('subscription-new').onclick = () => startNewChat(true);
$('auth-login').onclick = () => authAction('login');
$('auth-reconnect').onclick = () => authAction('login', { profileId: authState.activeProfileId });
$('auth-cancel').onclick = () => authAction('cancel');
$('auth-profile').onchange = () => authAction('select', { profileId: $('auth-profile').value });
$('auth-logout').onclick = () => authAction('logout', { profileId: authState.activeProfileId });
$('auth-models').onclick = () => authAction('models');
$('plan-notice-ok').onclick = async () => {
  try { await api('auth/acknowledge', {}); authState.planNoticeRequired = false; $('plan-notice').close(); }
  catch (error) { status(humanError(error)); }
};
$('new').onclick = () => startNewChat();
$('key-form').onsubmit = async event => {
  event.preventDefault();
  const provider = $('key-provider').value;
  if (!provider || !$('key').value.trim()) return;
  try {
    const result = await api('keys', { provider, key: $('key').value }); $('key').value = '';
    $('key-note').textContent = result.persistent ? 'API 키를 Keychain에 저장했어요.' : '테스트 모드: 키를 메모리에만 저장했어요.';
    await reloadModels();
  } catch (error) { status(humanError(error)); }
};
async function refreshConnections() {
  const state = await api('connections');
  $('key-note').textContent = !state.available ? 'Keychain 저장소를 사용할 수 없어요.' : state.persistent ? '키는 macOS Keychain에 저장해요.' : '테스트 모드: 연결은 메모리에만 보관해요.';
  $('local-connections').replaceChildren();
  for (const item of state.local) {
    const row = document.createElement('div'), label = document.createElement('p'), remove = document.createElement('button');
    label.textContent = item.modelId + ' · ' + item.baseUrl;
    remove.type = 'button'; remove.textContent = '연결 삭제';
    remove.onclick = async () => {
      try { await api('connections', { remove: item.id }); await refreshConnections(); await reloadModels(); }
      catch (error) { status(humanError(error)); }
    };
    row.append(label, remove); $('local-connections').append(row);
  }
}
$('key-remove').onclick = async () => {
  try { await api('keys', { provider: $('key-provider').value, key: '' }); $('key').value = ''; await reloadModels(); $('key-note').textContent = '저장된 API 키를 삭제했어요.'; }
  catch (error) { status(humanError(error)); }
};
$('local-form').onsubmit = async event => {
  event.preventDefault();
  try {
    await api('connections', { baseUrl: $('local-url').value, modelId: $('local-model').value, key: $('local-key').value });
    $('local-key').value = ''; await refreshConnections(); await reloadModels();
    $('local-note').textContent = '모델을 추가했어요. 모델 메뉴에서 선택하고 새 대화를 시작하세요.';
  } catch (error) { $('local-note').textContent = error.code === 'storage_unavailable' ? 'Keychain 저장소를 사용할 수 없어요.' : '주소와 모델 이름을 확인해 주세요. 주소에 비밀번호나 쿼리는 넣을 수 없어요.'; }
};
$('stop').onclick = () => { muted = true; controls(); status(compacting ? '요약을 취소하는 중' : '중단하는 중', true); render(); command({ type: 'interrupt' }); };
$('jump-latest').onclick = () => jumpToLatest(true);
$('messages').addEventListener('scroll', updateJumpButton, { passive: true });
// @ chooser over this window's open tabs (Aside: "@ for context"). The browser
// returns titles, hosts and one-use references; picking one asks it to hold that
// exact document for this conversation's draft.
function tabRequest(data) {
  if (!nativeShell) return Promise.resolve({ error: 'unavailable' });
  const nonce = ++tabNonce;
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (settled) return; settled = true; tabReplies.delete(nonce); resolve(value && typeof value === 'object' ? value : { error: 'unavailable' }); };
    tabReplies.set(nonce, finish);
    setTimeout(() => finish({ error: 'unavailable' }), 5000);
    shellRequest({ type: 'tabs', nonce, ...data });
  });
}
function loadTabs() {
  if (Date.now() - tabCache.loadedAt < 5000 || tabCache.pending) return tabCache.pending;
  tabCache.pending = tabRequest({ action: 'list' }).then(reply => {
    tabCache.error = !Array.isArray(reply.tabs);
    tabCache.items = (reply.tabs || []).filter(item => typeof item?.ref === 'string' && typeof item.name === 'string').slice(0, 60);
    tabCache.loadedAt = Date.now(); tabCache.pending = null;
    if (mention) renderMention();
  });
  return tabCache.pending;
}
function promptCaret() {
  const prompt = $('prompt'), end = Number.isInteger(prompt.selectionEnd) ? prompt.selectionEnd : prompt.value.length;
  return { start: Number.isInteger(prompt.selectionStart) ? prompt.selectionStart : end, end };
}
function setCaret(position) { $('prompt').setSelectionRange?.(position, position); }
// "@query" right before the caret, after a space or at the start (not inside an address).
function mentionAtCaret() {
  const { start, end } = promptCaret();
  if (start !== end) return null;
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec($('prompt').value.slice(0, end));
  return match ? { start: end - match[1].length - 1, end, query: match[1] } : null;
}
function tabRank(item, query) {
  const needle = query.toLocaleLowerCase(), boost = item.active ? 0 : 1;
  if (!needle) return boost;
  let best = Infinity;
  for (const field of [item.name, item.host, item.url]) {
    const value = String(field || '').toLocaleLowerCase(), at = value.indexOf(needle);
    if (at >= 0) best = Math.min(best, value === needle ? 0 : at === 0 ? 1 : 2 + at);
  }
  return best * 2 + boost;
}
function mentionItems() {
  return tabCache.items.map(item => ({ item, rank: tabRank(item, mention.query) })).filter(entry => entry.rank !== Infinity)
    .sort((a, b) => a.rank - b.rank || a.item.name.localeCompare(b.item.name)).map(entry => entry.item);
}
function closeMention() {
  mention = null; $('tab-menu').hidden = true; $('tab-menu').replaceChildren();
  $('prompt').setAttribute('aria-expanded', 'false'); $('prompt').removeAttribute?.('aria-activedescendant');
}
function updateMention() {
  const found = nativeShell ? mentionAtCaret() : null;
  if (!found || mentionDismissed === found.start) { if (!found) mentionDismissed = null; if (mention) closeMention(); return; }
  const same = mention?.start === found.start && mention.query === found.query;
  // A newly opened menu lists the tabs as they are now (each listing replaces the
  // browser's references); typing then filters that list.
  if (!mention) { tabCache.loadedAt = 0; tabCache.items = []; }
  mention = { ...found, index: same ? mention.index : 0 };
  loadTabs(); renderMention();
}
function renderMention() {
  const menu = $('tab-menu'), items = mentionItems();
  mention.index = Math.min(mention.index, Math.max(0, items.length - 1));
  menu.replaceChildren();
  const label = document.createElement('div'); label.className = 'menu-label'; label.textContent = '열린 탭'; menu.append(label);
  if (!items.length) {
    const empty = document.createElement('p'); empty.className = 'menu-empty';
    empty.textContent = tabCache.pending && !tabCache.loadedAt ? '탭을 불러오는 중' : tabCache.error ? '탭 목록을 불러오지 못했어요.' :
      mention.query ? '일치하는 탭이 없어요.' : '첨부할 수 있는 웹 페이지 탭이 없어요.';
    menu.append(empty);
  }
  items.forEach((item, index) => {
    const option = document.createElement('button'), name = document.createElement('span'), host = document.createElement('span');
    option.type = 'button'; option.className = 'tab-option'; option.id = 'tab-option-' + index; option.tabIndex = -1;
    option.setAttribute('role', 'option'); option.setAttribute('aria-selected', String(index === mention.index));
    option.innerHTML = icons.globe; name.className = 'tab-name'; name.textContent = item.name; host.className = 'tab-host'; host.textContent = item.host;
    option.title = item.url || item.host; option.append(name, host);
    option.onmousedown = event => event.preventDefault(); // Keep the caret in the message.
    option.onclick = () => chooseTab(item);
    menu.append(option);
  });
  if (items.length) { $('prompt').setAttribute('aria-activedescendant', 'tab-option-' + mention.index); menu.children[mention.index + 1]?.scrollIntoView?.({ block: 'nearest' }); }
  // Above the input card like the model menu; below it when the card sits at the top (hub).
  const rect = $('composer').getBoundingClientRect(), above = rect.top > window.innerHeight / 2;
  menu.style.left = rect.left + 'px'; menu.style.width = Math.min(360, Math.max(260, rect.right - rect.left)) + 'px';
  menu.style.top = above ? 'auto' : rect.bottom + 6 + 'px'; menu.style.bottom = above ? window.innerHeight - rect.top + 6 + 'px' : 'auto';
  menu.hidden = false; $('prompt').setAttribute('aria-expanded', 'true');
}
async function chooseTab(item) {
  const range = mention, key = draftKey(), version = generation;
  closeMention();
  if (attachments.length >= MAX_TABS) { status('탭은 한 메시지에 ' + MAX_TABS + '개까지 첨부할 수 있어요.'); return; }
  const reply = await tabRequest({ action: 'attach', ref: item.ref, owner: key });
  if (generation !== version || draftKey() !== key) { if (reply.tab) tabRequest({ action: 'release', ids: [reply.tab.id] }); return; }
  if (!reply.tab || typeof reply.tab.id !== 'string' || typeof reply.tab.name !== 'string') {
    tabCache.loadedAt = 0;
    status(reply.error === 'changed' ? '그 탭의 페이지가 바뀌었어요. 다시 선택해 주세요.' : '탭을 첨부하지 못했어요. 다시 선택해 주세요.');
    return;
  }
  const tab = { id: reply.tab.id, name: reply.tab.name, host: String(reply.tab.host || '') };
  const existing = attachments.find(other => other.id === tab.id);
  if (existing) { setCaret(existing.end); $('prompt').focus(); status('이미 첨부한 탭이에요.'); return; }
  syncAttachments();
  const prompt = $('prompt'), value = prompt.value, token = '@' + tab.name + ' ';
  // Replace the typed "@query" if it is still there; otherwise add the token at the caret.
  const current = mentionAtCaret(), typed = '@' + (range?.query || '');
  const [from, to] = current && current.start === range?.start ? [current.start, current.end] :
    range && value.startsWith(typed, range.start) ? [range.start, range.start + typed.length] : [promptCaret().end, promptCaret().end];
  prompt.value = value.slice(0, from) + token + value.slice(to);
  syncAttachments();
  tab.start = from; tab.end = from + token.length - 1;
  setCaret(from + token.length); prompt.focus();
  if (!attachments.some(other => other.id === tab.id)) attachments.push(tab);
  mentionDismissed = null; status(''); renderAttachments(); saveDraft(); growPrompt();
}
// Deleting a token drops its tab; a chip's remove button drops both.
function removeAttachment(id, { editText = true } = {}) {
  const tab = attachments.find(item => item.id === id);
  if (!tab) return;
  attachments = attachments.filter(item => item !== tab);
  if (editText) {
    const prompt = $('prompt');
    if (prompt.value.slice(tab.start, tab.end) === '@' + tab.name) {
      const end = tab.end + (prompt.value[tab.end] === ' ' ? 1 : 0);
      attachmentEdit = { start: tab.start, end };
      prompt.value = prompt.value.slice(0, tab.start) + prompt.value.slice(end);
      syncAttachments();
    }
  }
  tabRequest({ action: 'release', ids: [id] });
  renderAttachments(); saveDraft(); growPrompt();
}
function syncAttachments() {
  const text = $('prompt').value, before = attachmentText;
  attachmentText = text;
  if (text === before) { attachmentEdit = null; return; }
  let from = 0, oldEnd = before.length, newEnd = text.length;
  const edit = attachmentEdit; attachmentEdit = null;
  // beforeinput disambiguates deleting the first of two identical tokens.
  if (edit && text.startsWith(before.slice(0, edit.start)) && text.endsWith(before.slice(edit.end)) &&
      text.length >= edit.start + before.length - edit.end) {
    from = edit.start; oldEnd = edit.end; newEnd = text.length - (before.length - oldEnd);
  } else {
    while (from < oldEnd && from < newEnd && before[from] === text[from]) from++;
    while (oldEnd > from && newEnd > from && before[oldEnd - 1] === text[newEnd - 1]) { oldEnd--; newEnd--; }
  }
  const removed = [], delta = newEnd - oldEnd;
  attachments = attachments.filter(tab => {
    if ((from < tab.end && oldEnd > tab.start) || (from === oldEnd && from > tab.start && from < tab.end)) { removed.push(tab.id); return false; }
    if (tab.start >= oldEnd) { tab.start += delta; tab.end += delta; }
    if (text.slice(tab.start, tab.end) !== '@' + tab.name) { removed.push(tab.id); return false; }
    return true;
  });
  if (removed.length) tabRequest({ action: 'release', ids: removed });
  renderAttachments();
}
function removeTokenBeforeCaret() {
  const { start, end } = promptCaret(), prompt = $('prompt');
  if (start !== end) return false;
  const tab = attachments.find(item => end === item.end || end === item.end + 1 && prompt.value[item.end] === ' ');
  if (!tab) return false;
  const position = tab.start;
  removeAttachment(tab.id); setCaret(position);
  return true;
}
function markStale(ids) {
  const stale = new Set(ids.filter(id => typeof id === 'string'));
  for (const list of [attachments, ...[...drafts.values()].map(draft => draft.tabs || [])]) {
    for (const tab of list) if (stale.has(tab.id)) tab.stale = true;
  }
  renderAttachments();
}
function renderAttachments() {
  const box = $('composer-attachments');
  box.replaceChildren(); box.hidden = !attachments.length && !files.length;
  // A notice about an attachment problem goes once the problem is gone.
  if (attachmentStatus && $('status').textContent === attachmentStatus && !attachments.some(tab => tab.stale) &&
      !files.some(file => file.state === 'error')) { status(''); attachmentStatus = ''; }
  for (const tab of attachments) {
    const chip = document.createElement('div'), text = document.createElement('span'), name = document.createElement('span'), detail = document.createElement('span'), remove = document.createElement('button');
    chip.className = 'attachment-chip'; chip.dataset.state = tab.stale ? 'stale' : 'ready'; chip.setAttribute('role', 'listitem');
    chip.innerHTML = tab.stale ? icons.alert : icons.globe;
    text.className = 'attachment-text'; name.className = 'attachment-name'; name.textContent = tab.name;
    detail.className = 'attachment-host'; detail.textContent = tab.stale ? '페이지가 바뀌었어요 · 다시 선택' : tab.host;
    chip.title = tab.stale ? tab.name + ' — 탭이 바뀌었거나 닫혔어요. @로 다시 선택해 주세요.' : tab.name + ' — ' + tab.host;
    remove.type = 'button'; remove.className = 'icon-button attachment-remove'; remove.innerHTML = icons.close;
    remove.setAttribute('aria-label', tab.name + ' 첨부 빼기'); remove.title = '첨부 빼기';
    remove.onclick = () => { removeAttachment(tab.id); $('prompt').focus(); };
    text.append(name, detail); chip.append(text, remove); box.append(chip);
  }
  for (const file of files) box.append(fileCard(file));
  controls();
}
function attachmentNotice(text) { attachmentStatus = text; status(text); }

// Files: Aside's "Upload photos & file", drop and image paste. Each file is checked
// here first, then uploaded; the service checks its bytes, reads text (PDF through
// the browser's built-in reader) and keeps it for this window's draft only.
const fileLabel = file => {
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(file.name || '')?.[1] || file.kind || 'file').toUpperCase();
  if (file.kind === 'image') return ext + ' 이미지' + (file.resized ? ' · 줄여서 첨부' : '');
  const chars = Number(file.chars || 0).toLocaleString('ko-KR') + '자';
  return (file.kind === 'pdf' ? 'PDF' : ext) + ' · ' + chars + (file.truncated ? ' · 앞부분만 전달' : '');
};
function fileCard(file, { sent = false } = {}) {
  const card = document.createElement('div'), text = document.createElement('span'), name = document.createElement('span'), detail = document.createElement('span');
  const state = sent ? 'ready' : file.state;
  card.className = 'attachment-chip file-chip'; card.dataset.state = state === 'error' ? 'stale' : state; card.setAttribute('role', 'listitem');
  if (file.kind === 'image' && (file.preview || sent)) {
    const thumb = document.createElement('img'); thumb.className = 'attachment-thumb'; thumb.alt = '';
    if (file.preview) thumb.src = file.preview;
    else if (sent && sessionId) sentPreview(sessionId, file).then(url => { if (url) thumb.src = url; });
    card.append(thumb);
  } else card.innerHTML = state === 'error' ? icons.alert : icons.file;
  text.className = 'attachment-text'; name.className = 'attachment-name'; name.textContent = file.name;
  detail.className = 'attachment-host';
  detail.textContent = state === 'uploading' ? (file.kind === 'pdf' ? 'PDF 읽는 중…' : '올리는 중…') : state === 'error' ? file.error : fileLabel(file);
  card.title = file.name + ' — ' + detail.textContent;
  text.append(name, detail); card.append(text);
  if (!sent) {
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'icon-button attachment-remove'; remove.innerHTML = icons.close;
    remove.setAttribute('aria-label', file.name + ' 첨부 빼기'); remove.title = state === 'uploading' ? '올리기 취소' : '첨부 빼기';
    remove.onclick = () => { removeFile(file.key); $('prompt').focus(); };
    card.append(remove);
  }
  return card;
}
// A sent image comes back from this conversation's stored files, as a data URL
// (the panel policy allows no blob: images).
function sentPreview(id, file) {
  const key = id + '/' + file.id;
  if (!sentPreviews.has(key)) {
    if (sentPreviews.size >= 40) sentPreviews.delete(sentPreviews.keys().next().value);
    sentPreviews.set(key, fetch('/api/sessions/' + id + '/files/' + file.id, { headers: { Authorization: 'Bearer ' + token } })
      .then(response => response.ok ? response.blob() : null).then(blob => blob && readDataURL(blob)).catch(() => null));
  }
  return sentPreviews.get(key);
}
function readDataURL(blob) {
  if (typeof FileReader !== 'function') return Promise.resolve(null);
  return new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => resolve(null); reader.readAsDataURL(blob); });
}
// Updates one picked file wherever its draft is: on screen or saved for another conversation.
function updateFile(key, patch) {
  let found = false;
  for (const list of [files, ...[...drafts.values()].map(draft => draft.files || [])]) {
    for (const file of list) if (file.key === key) { Object.assign(file, patch); found = true; }
  }
  if (found) renderAttachments();
  return found;
}
// Images over the size limit are redrawn at 2048px; metadata is not carried over.
async function shrinkImage(file) {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file), scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
    const context2d = canvas.getContext('2d');
    context2d.fillStyle = '#fff'; context2d.fillRect(0, 0, canvas.width, canvas.height);
    context2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close?.();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: .86 });
    return blob.size <= FILE_LIMITS.image ? new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : null;
  } catch { return null; }
}
async function pickFiles(list) {
  const picked = [...list].filter(Boolean);
  if (!picked.length) return;
  if (files.length + picked.length > FILE_LIMITS.files) { attachmentNotice(FILE_ERRORS.too_many); picked.length = Math.max(0, FILE_LIMITS.files - files.length); }
  const owner = draftKey(), version = generation;
  for (let file of picked) {
    let checked = checkFile({ name: file.name || (file.type === 'image/png' ? 'image.png' : ''), declaredType: file.type, size: file.size });
    let resized = false;
    if (checked.error === 'too_large' && checkFile({ name: file.name, declaredType: file.type, size: 1 }).kind === 'image') {
      const smaller = await shrinkImage(file);
      if (generation !== version || draftKey() !== owner) return;
      if (smaller) { file = smaller; resized = true; checked = checkFile({ name: file.name, declaredType: file.type, size: file.size }); }
    }
    if (checked.error) { attachmentNotice('“' + (file.name || '파일') + '”: ' + FILE_ERRORS[checked.error]); continue; }
    if (files.reduce((sum, item) => sum + (item.size || 0), 0) + file.size > FILE_LIMITS.totalBytes) { attachmentNotice(FILE_ERRORS.total_too_large); continue; }
    const entry = { key: ++fileNonce, name: checked.name, kind: checked.kind, size: file.size, state: 'uploading', owner, resized };
    files.push(entry); saveDraft(); renderAttachments();
    if (checked.kind === 'image') readDataURL(file).then(preview => { if (preview) { updateFile(entry.key, { preview }); saveDraft(); } });
    uploadFile(entry, file, checked);
  }
}
async function uploadFile(entry, file, checked) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  uploads.set(entry.key, controller);
  let reply, ok = false;
  try {
    if (checked.kind === 'image') {
      // A matching file signature alone does not mean the image can be decoded.
      try { const bitmap = await createImageBitmap(file); bitmap.close(); }
      catch { reply = { code: 'image_unreadable' }; throw new Error('image_unreadable'); }
      if (controller?.signal.aborted) return;
    }
    const query = new URLSearchParams({ owner: entry.owner, context: context || '', name: checked.name });
    const response = await fetch('/api/files?' + query, { method: 'POST', body: file, signal: controller?.signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': file.type || checked.mimeType } });
    reply = await response.json(); ok = response.ok;
  } catch { if (controller?.signal.aborted) return; }
  finally { uploads.delete(entry.key); }
  const result = ok && typeof reply?.id === 'string' ? { state: 'ready', id: reply.id, kind: reply.kind, mimeType: reply.mimeType, chars: reply.chars, truncated: reply.truncated === true }
    : { state: 'error', error: FILE_ERRORS[reply?.code] || FILE_ERRORS.upload_failed };
  // Removed while uploading: the service must not keep it.
  if (!updateFile(entry.key, result)) { if (result.id) api('files/release', { ids: [result.id] }).catch(() => {}); return; }
  if (result.state === 'error') attachmentNotice('“' + entry.name + '”: ' + result.error);
  saveDraft();
}
function removeFile(key) {
  const file = files.find(item => item.key === key);
  if (!file) return;
  uploads.get(key)?.abort();
  files = files.filter(item => item !== file);
  if (file.id) api('files/release', { ids: [file.id] }).catch(() => {});
  saveDraft(); renderAttachments();
}
// A prompt the service refused (before its run started) gives its draft back.
function restorePendingSend(code) {
  const sent = pendingSend; pendingSend = null;
  if (!sent) return;
  busy = false; render();
  if (draftKey() !== sent.key || $('prompt').value || attachments.length || files.length) return;
  $('prompt').value = sent.text; attachmentText = sent.text; attachmentEdit = null;
  attachments = sent.tabs; files = sent.files;
  if (code === 'file_unavailable') for (const file of files) Object.assign(file, { state: 'error', error: FILE_ERRORS.file_unavailable });
  saveDraft(); renderAttachments(); growPrompt();
}
$('file-input').accept = FILE_ACCEPT;
$('file-input').onchange = () => { const picked = [...($('file-input').files || [])]; $('file-input').value = ''; pickFiles(picked); };
const draggedFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragover', event => {
  if (!draggedFiles(event)) return;
  event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; $('composer').dataset.dropping = 'true';
});
window.addEventListener('dragleave', event => { if (!event.relatedTarget) delete $('composer').dataset.dropping; });
window.addEventListener('drop', event => {
  if (!draggedFiles(event)) return;
  event.preventDefault(); delete $('composer').dataset.dropping;
  const items = [...(event.dataTransfer.items || [])];
  if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) { attachmentNotice(FILE_ERRORS.folder); return; }
  pickFiles(event.dataTransfer.files || []);
});
// Pasted images attach; pasted text stays text.
$('prompt').addEventListener('paste', event => {
  const images = [...(event.clipboardData?.files || [])].filter(file => /^image\//.test(file.type));
  if (!images.length) return;
  event.preventDefault(); pickFiles(images);
});
$('prompt').addEventListener('beforeinput', event => {
  const { start, end } = promptCaret();
  attachmentEdit = { start, end };
  if (start === end && event.inputType === 'deleteContentBackward') attachmentEdit.start = Math.max(0, start - 1);
  if (start === end && event.inputType === 'deleteContentForward') attachmentEdit.end++;
});
$('prompt').oninput = () => { if (!composing) syncAttachments(); saveDraft(); growPrompt(); updateMention(); controls(); };
$('prompt').onclick = () => updateMention();
$('prompt').onblur = () => closeMention();
const enterGuard = createEnterGuard();
$('prompt').addEventListener('compositionstart', () => { composing = true; enterGuard.start(); });
$('prompt').addEventListener('compositionend', () => { composing = false; enterGuard.end(); syncAttachments(); saveDraft(); updateMention(); });
$('prompt').onkeydown = event => {
  // Keys inside an IME composition, including the Enter that confirms Korean text, belong to the IME.
  if (event.isComposing || event.keyCode === 229) return;
  if (mention && !$('tab-menu').hidden) {
    const items = mentionItems();
    if (['ArrowDown', 'ArrowUp'].includes(event.key) && items.length) {
      mention.index = (mention.index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      renderMention(); event.preventDefault(); return;
    }
    if (event.key === 'Escape') { mentionDismissed = mention.start; closeMention(); event.preventDefault(); return; }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (composing) return;
      // Picks, never sends; an IME's late confirming Enter is swallowed by the guard.
      event.preventDefault();
      if (enterGuard.shouldSubmit(event) && items[mention.index]) { submitHoldUntil = Date.now() + 500; chooseTab(items[mention.index]); }
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && !composing && items[mention.index]) { event.preventDefault(); chooseTab(items[mention.index]); return; }
  }
  if (event.key === 'Backspace' && !composing && removeTokenBeforeCaret()) { event.preventDefault(); saveDraft(); growPrompt(); return; }
  if (enterGuard.shouldSubmit(event)) { event.preventDefault(); if (!$('send').disabled && Date.now() >= submitHoldUntil) $('composer').requestSubmit(); }
};
$('prompt').onkeyup = event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) updateMention(); };
window.addEventListener('resize', () => { growPrompt(); if (mention) renderMention(); });
$('composer').onsubmit = async event => {
  event.preventDefault();
  const text = $('prompt').value.trim();
  // Aside's "/compact [custom instructions]" runs compaction instead of sending.
  const slash = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text);
  if (slash && !files.length && !attachments.length) {
    if (requestCompact(slash[1]?.trim() || undefined, $('prompt').value)) { $('prompt').value = ''; attachmentText = ''; saveDraft(); growPrompt(); }
    return;
  }
  if (!text && !files.length || opening || checkingTabs || !connected || !sendReady()) return;
  // Aside's follow-ups: sent while a response runs, it is queued or steers.
  if (following()) { await sendFollowUp(); return; }
  if (busy || compacting || compactRequest) return;
  closeMention(); syncAttachments();
  // Never send a message whose files are still uploading, failed, or unreadable by its model.
  if (files.some(file => file.state === 'uploading')) { status('파일을 올리고 있어요. 끝나면 보낼 수 있어요.'); return; }
  if (files.some(file => file.state !== 'ready')) { attachmentNotice('첨부하지 못한 파일을 빼고 다시 보내 주세요.'); return; }
  if (files.some(file => file.kind === 'image') && selectedCatalogModel()?.images !== true) { attachmentNotice(FILE_ERRORS.images_unsupported); return; }
  const version = generation, requestModel = { ...selected() }, tabs = attachments.map(tab => tab.id), fileIds = files.map(file => file.id);
  // A new conversation stores the level shown, when the model's levels are known.
  const requestLevel = sessionId || !modelLevels() ? undefined : currentLevel();
  const draftText = $('prompt').value;
  const unchanged = () => generation === version && $('prompt').value === draftText &&
    tabs.length === attachments.length && tabs.every((id, index) => attachments[index].id === id) &&
    fileIds.length === files.length && fileIds.every((id, index) => files[index].id === id);
  // As in Aside, a message is not sent ahead of a paused queue without asking.
  if (sessionId && held && pending.length) {
    const choice = await confirmHeld();
    if (choice === 'cancel' || !unchanged() || following()) return;
    if (choice === 'clear') pendingAction('clear');
  }
  checkingTabs = true; controls();
  try {
    if (tabs.length) {
      const checked = await tabRequest({ action: 'check', ids: tabs, owner: draftKey() });
      if (!unchanged()) return;
      const stale = Array.isArray(checked.stale) ? checked.stale : tabs;
      if (stale.length) { markStale(stale); attachmentNotice('첨부한 탭의 페이지가 바뀌었거나 닫혔어요. @로 다시 선택하거나 첨부를 빼 주세요.'); return; }
    }
    setView('chat');
    if (!sessionId) {
      opening = true; controls();
      const created = await api('sessions', { model: requestModel, ...(requestLevel ? { thinkingLevel: requestLevel } : {}) });
      if (generation !== version) return;
      drafts.delete('new');
      sessionId = created.id; sessionModel = requestModel; sessionThinking = created.thinkingLevel ?? null;
      command({ type: 'subscribe', sessionId });
      // The new conversation takes over the references its first draft picked.
      if (tabs.length) {
        const adopted = await tabRequest({ action: 'adopt', ids: tabs, owner: sessionId });
        if (generation !== version) return;
        saveDraft();
        const stale = Array.isArray(adopted.stale) ? adopted.stale : tabs;
        if (stale.length) { opening = false; markStale(stale); attachmentNotice('첨부한 탭을 확인하지 못했어요. 다시 선택해 주세요.'); return; }
      }
      if (generation !== version) return;
    }
    if (!unchanged()) { opening = false; saveDraft(); return; }
    command({ type: 'prompt', text, ...(tabs.length ? { tabs } : {}), ...(fileIds.length ? { files: fileIds } : {}) });
    // Held until the run starts: a refused prompt restores this draft.
    pendingSend = tabs.length || fileIds.length ? { key: sessionId, text: draftText, tabs: attachments, files } : null;
    drafts.delete(sessionId);
    $('prompt').value = ''; attachments = []; files = []; attachmentText = ''; attachmentEdit = null; renderAttachments(); growPrompt(); busy = true; controls(); render();
  } catch (error) { opening = false; status(humanError(error)); controls(); }
  finally { checkingTabs = false; controls(); }
};
const followUpErrors = { steer_unavailable: '진행 중인 응답이 없어서 방향 전환으로 보내지 못했어요. 메시지는 입력창에 그대로 있어요.',
  steer_tabs: '탭을 첨부한 메시지는 방향 전환으로 보낼 수 없어요. 탭은 응답이 시작될 때 읽어요. 탭을 빼거나 설정에서 대기열을 골라 주세요.',
  queue_full: '대기 메시지는 20개까지 둘 수 있어요. 메시지는 입력창에 그대로 있어요.', queue_failed: '메시지를 저장하지 못했어요. 입력창에 그대로 있어요.',
  queue_invalid: '메시지를 보내지 못했어요. 다시 보내 주세요.',
  steer_images: '진행 중인 응답의 모델은 이미지를 읽지 못해 방향 전환으로 보낼 수 없어요. 메시지는 입력창에 그대로 있어요.' };
const pendingErrors = { pending_gone: '이미 보냈거나 지운 메시지예요.', steer_tabs: followUpErrors.steer_tabs,
  steer_unavailable: '진행 중인 응답이 없어서 방향 전환으로 바꾸지 못했어요. 대기열에 그대로 있어요.',
  images_unsupported: '진행 중인 응답의 모델은 이미지를 읽지 못해 방향 전환으로 바꾸지 못했어요. 대기열에 그대로 있어요.' };
// A message sent while a response runs: kept by the service for the queue, or
// delivered into the running response (steer). What cannot be done safely now
// is refused here with its reason, and the message stays in the input.
async function sendFollowUp() {
  if (!sessionId) return;
  closeMention(); syncAttachments();
  const mode = followUp === 'steer' ? 'steer' : 'queue', text = $('prompt').value.trim();
  if (files.some(file => file.state === 'uploading')) { status('파일을 올리고 있어요. 끝나면 보낼 수 있어요.'); return; }
  if (files.some(file => file.state !== 'ready')) { attachmentNotice('첨부하지 못한 파일을 빼고 다시 보내 주세요.'); return; }
  if (mode === 'steer' && attachments.length) { attachmentNotice(followUpErrors.steer_tabs); return; }
  if (mode === 'steer' && (!busy || muted)) {
    status(compacting ? '대화를 요약하는 중에는 방향 전환으로 보낼 수 없어요. 메시지는 입력창에 그대로 있어요.' : followUpErrors.steer_unavailable); return;
  }
  // A steer's images go to the running response's model, a queued message's
  // to the conversation's next one. A running model not known here, or not in
  // the catalog now, is left to the service, which refuses what it cannot read.
  const reader = mode === 'steer' ? activeModel && models.find(m => m.provider === activeModel.provider && m.id === activeModel.id) : selectedCatalogModel();
  if (files.some(file => file.kind === 'image') && (mode === 'queue' || reader) && reader?.images !== true) {
    attachmentNotice(mode === 'steer' ? followUpErrors.steer_images : FILE_ERRORS.images_unsupported); return;
  }
  if (pending.length + [...outgoing.values()].filter(entry => entry.key === sessionId).length >= 20) { status(followUpErrors.queue_full); return; }
  const version = generation, key = sessionId, tabs = attachments.map(tab => tab.id), fileIds = files.map(file => file.id), draftText = $('prompt').value;
  const unchanged = () => generation === version && sessionId === key && $('prompt').value === draftText &&
    tabs.length === attachments.length && tabs.every((id, index) => attachments[index].id === id) &&
    fileIds.length === files.length && fileIds.every((id, index) => files[index].id === id);
  if (tabs.length) {
    // Checked now and read again when the queued message's request starts.
    checkingTabs = true; controls();
    let checked;
    try { checked = await tabRequest({ action: 'check', ids: tabs, owner: key }); } finally { checkingTabs = false; controls(); }
    if (!unchanged()) return;
    const stale = Array.isArray(checked.stale) ? checked.stale : tabs;
    if (stale.length) { markStale(stale); attachmentNotice('첨부한 탭의 페이지가 바뀌었거나 닫혔어요. @로 다시 선택하거나 첨부를 빼 주세요.'); return; }
  }
  const requestId = requestKey();
  try { command({ type: mode, requestId, text, ...(tabs.length ? { tabs } : {}), ...(fileIds.length ? { files: fileIds } : {}) }); }
  catch (error) { status(humanError(error)); return; }
  outgoing.set(requestId, { key, mode, text: draftText, tabs: attachments, files });
  drafts.delete(key);
  $('prompt').value = ''; attachments = []; files = []; attachmentText = ''; attachmentEdit = null;
  renderAttachments(); growPrompt(); controls();
  status(mode === 'steer' ? '진행 중인 응답의 다음 단계 전에 전달해요.' : '지금 응답이 끝나면 순서대로 보내요.', true);
}
// A refused follow-up comes back to its input; if that input holds another
// draft, it waits in the queue area until the user brings it back.
function restoreOutgoing(entry, note) {
  const own = entry.key === sessionId, draft = own ? { text: $('prompt').value, tabs: attachments, files } : drafts.get(entry.key);
  if (draft && (draft.text || draft.tabs?.length || draft.files?.length)) {
    outgoing.set(requestKey(), { ...entry, unsure: false, failed: note || '보내지 못했어요' });
    if (own && note) status(note);
    return;
  }
  if (!own) { drafts.set(entry.key, { text: entry.text, tabs: entry.tabs, files: entry.files }); return; }
  $('prompt').value = entry.text; attachmentText = entry.text; attachmentEdit = null; attachments = entry.tabs; files = entry.files;
  saveDraft(); renderAttachments(); growPrompt();
  if (note) status(note);
}
// Aside's "Send message?": clear the paused queue first, or send and leave it paused.
function confirmHeld() {
  return new Promise(resolve => {
    const dialog = $('queue-confirm');
    $('queue-confirm-text').textContent = '멈춘 대기 메시지가 ' + pending.length + '개 있어요. 이 메시지를 보내기 전에 목록을 지울까요? 지우지 않으면 목록은 멈춘 채로 남아요.';
    const finish = value => { dialog.onclose = null; if (dialog.open) dialog.close(); resolve(value); };
    $('queue-confirm-send').onclick = () => finish('send');
    $('queue-confirm-clear').onclick = () => finish('clear');
    $('queue-confirm-cancel').onclick = () => finish('cancel');
    dialog.onclose = () => finish('cancel');
    dialog.showModal(); $('queue-confirm-send').focus();
  });
}
$('queue-resume').onclick = () => { if (!busy && !compacting) pendingAction('resume'); };
async function start() {
  growPrompt();
  if (!token) { status('앱에서 대화 패널을 열어 주세요.'); return; }
  let restoring;
  try {
    // Resolve subscription identity/catalog before a fresh chat can dispatch;
    // the stored default level is read alongside.
    const authorizing = refreshAuth(); restoring = restoreDefaultLevel();
    await authorizing; if (!models.length) await reloadModels();
  } catch (error) { status(humanError(error)); }
  try { await loadHistory(); } catch (error) { status(humanError(error)); }
  // A first message goes with the stored default, not the built-in one.
  await restoring;
  // Keep the authenticated control channel available for explicit recovery;
  // an unresolved selection still cannot dispatch a model request.
  connect(); render(); controls();
  setInterval(() => { if (!authBusy && ($('settings-dialog').open || ['authorizing', 'validating'].includes(authState?.state))) refreshAuth().catch(error => status(humanError(error))); }, 2000);
}

function setView(view) {
  document.documentElement.dataset.view = view;
  $('conversation-hub').hidden = view !== 'hub';
  // Results shown again are searched again: conversations change meanwhile.
  if (view === 'hub') { renderHub(); if ($('hub-search').value.trim()) scheduleSearch(0); }
  syncShell();
}
const hubOrder = () => $('hub-sort').value === 'oldest' ? 'asc' : 'desc';
function renderHub() {
  const query = $('hub-search').value.trim(), order = hubOrder();
  const found = query && search?.query === query && search.order === order ? search : null;
  searchObserver?.disconnect();
  $('hub-cards').replaceChildren();
  let shown = 0;
  // Searched again (the hub shown again, or a result that changed), the earlier
  // results stay until the new ones arrive.
  const listed = found?.items || found?.kept;
  if (listed) {
    for (const item of listed) $('hub-cards').append(resultCard(item, query));
    shown = listed.length;
    if (found.items && found.next) {
      // Aside loads the next page as the list's end comes into view.
      const more = document.createElement('button'); more.type = 'button'; more.className = 'hub-more';
      more.textContent = found.loading ? '더 찾는 중…' : '더 찾기'; more.disabled = found.loading;
      more.onclick = () => runSearch(true); $('hub-cards').append(more);
      if (!found.loading && typeof IntersectionObserver === 'function') {
        searchObserver = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) runSearch(true); });
        searchObserver.observe(more);
      }
    }
  } else {
    const lower = query.toLocaleLowerCase(), items = historyItems.filter(item => (item.title || '').toLocaleLowerCase().includes(lower));
    if (order === 'asc') items.reverse();
    for (const item of items) $('hub-cards').append(historyCard(item));
    shown = items.length;
  }
  const note = !query ? (shown ? '' : '저장된 대화가 없어요.') : found?.error ||
    (shown || found?.next ? '' : found?.items && !found.loading ? '검색 결과가 없어요.' : '검색하는 중…');
  $('hub-empty').hidden = !note; $('hub-empty').textContent = note;
}
function historyCard(item) {
  const card = document.createElement('button'), title = document.createElement('strong'), preview = document.createElement('p'), time = document.createElement('time');
  card.type = 'button'; card.className = 'conversation-card'; card.dataset.sessionId = item.id;
  title.textContent = item.title || '새 대화'; preview.textContent = item.preview || providerName(item.model?.provider) + ' · ' + (item.model?.id || '');
  time.textContent = new Date(item.updatedAt).toLocaleDateString('ko-KR', {month:'short',day:'numeric'});
  card.append(title);
  if (item.parent) { const tag = document.createElement('span'); tag.className = 'branch-tag'; tag.textContent = '분기'; card.append(tag); }
  card.append(preview, time); card.onclick = () => openSession(item.id);
  return card;
}
const marked = text => { const mark = document.createElement('mark'); mark.textContent = text; return mark; };
// A matching conversation: its title opens it as usual; each excerpt opens it at
// that message. Text arrives as plain strings and is never parsed as markup.
function resultCard(item, query) {
  const card = document.createElement('div'), open = document.createElement('button'), title = document.createElement('strong'), time = document.createElement('time');
  card.className = 'conversation-card search-result'; card.dataset.sessionId = item.id;
  open.type = 'button'; open.className = 'search-title';
  if (item.titleMatch) title.append(item.titleMatch.before, marked(item.titleMatch.match), item.titleMatch.after); else title.textContent = item.title || '새 대화';
  open.append(title); open.onclick = () => openSession(item.id); card.append(open);
  if (item.parent) { const tag = document.createElement('span'); tag.className = 'branch-tag'; tag.textContent = '분기'; card.append(tag); }
  for (const match of Array.isArray(item.matches) ? item.matches : []) {
    const button = document.createElement('button'), role = document.createElement('span'), text = document.createElement('span');
    button.type = 'button'; button.className = 'search-match'; button.dataset.index = String(match.index);
    role.className = 'search-role'; role.textContent = match.role === 'user' ? '질문' : '답변';
    text.append(match.before, marked(match.match), match.after);
    button.append(role, text); button.title = '이 메시지로 이동';
    button.onclick = () => openSession(item.id, { index: match.index, key: match.key, query });
    card.append(button);
  }
  if (!item.matches?.length) { const preview = document.createElement('p'); preview.textContent = item.preview || providerName(item.model?.provider) + ' · ' + (item.model?.id || ''); card.append(preview); }
  else if (item.count > item.matches.length) { const more = document.createElement('span'); more.className = 'search-count'; more.textContent = '일치하는 메시지 ' + item.count + '개 중 최근 ' + item.matches.length + '개'; card.append(more); }
  time.textContent = new Date(item.updatedAt).toLocaleDateString('ko-KR', {month:'short',day:'numeric'});
  card.append(time);
  return card;
}
function scheduleSearch(delay = SEARCH_DELAY) {
  clearTimeout(searchTimer); searchTimer = null;
  if (!$('hub-search').value.trim()) { search?.controller.abort(); search = null; renderHub(); return; }
  searchTimer = setTimeout(() => { searchTimer = null; runSearch(); }, delay);
}
// A newer query or order replaces the search in flight; `more` reads the next page.
async function runSearch(more = false) {
  const query = $('hub-search').value.trim(), order = hubOrder();
  // Nothing is searched while a word is being composed (a refresh, a new order,
  // a further page); the composed word is searched once it ends.
  if (!query || searchComposing) return;
  const previous = more ? search : null;
  if (more && (!previous?.next || previous.loading || previous.query !== query || previous.order !== order)) return;
  if (!more) search?.controller.abort();
  const kept = !more && search?.query === query && search.order === order ? search.items || search.kept : null;
  const current = search = { query, order, items: previous?.items || null, kept, next: previous?.next || null, loading: true, error: '', controller: new AbortController() };
  renderHub();
  try {
    const result = await api('search?' + new URLSearchParams({ q: query, order, ...(more ? { after: previous.next } : {}) }), undefined, { signal: current.controller.signal });
    if (search !== current) return;
    const seen = new Set((current.items || []).map(item => item.id));
    current.items = [...(current.items || []), ...result.items.filter(item => !seen.has(item.id))]; current.next = result.next;
  } catch (error) {
    // The titles listed here, or the pages already read, stay with the reason.
    if (search !== current) return;
    current.next = null;
    current.error = error?.code === 'search_too_long' ? '검색어는 200자까지 쓸 수 있어요.' : '검색하지 못했어요. 잠시 후 다시 시도해 주세요.';
  }
  current.loading = false;
  if (document.documentElement.dataset.view === 'hub') renderHub();
}
// The message a result named, if it is still the one at that position: brought
// into view and marked, its matching text highlighted. Otherwise nothing is
// marked and the results are searched again.
function showResult(focus) {
  const message = Number.isSafeInteger(focus.index) ? messages[focus.index] : null;
  const row = message && messageKey(message) === focus.key ? renderedMessages.get(message) : null;
  if (!row) { if ($('hub-search').value.trim()) scheduleSearch(0); return false; }
  row.dataset.found = 'true'; foundRow = row;
  row.scrollIntoView?.({ block: 'center' });
  const ranges = matchedRanges(row, focus.query);
  if (ranges.length) revealRange(row, ranges[0]);
  updateJumpButton();
  if (ranges.length && globalThis.CSS?.highlights && typeof Highlight === 'function') CSS.highlights.set('beside-search', new Highlight(...ranges));
  return true;
}
// The query's matches in the message's own text, as the service matched it
// (shownText: its rendered text boxes, never attachments, reasoning, notices
// or buttons), one range per text node; the markup is not changed.
function matchedRanges(row, query) {
  if (typeof document.createRange !== 'function' || typeof row.querySelectorAll !== 'function') return [];
  let found;
  try { found = shownMatches(shownText(row.querySelectorAll('.message > .markdown, .message > .text')), query); } catch { return []; }
  return found.flat().map(({ node, start, end }) => { const range = document.createRange(); range.setStart(node, start); range.setEnd(node, end); return range; });
}
// The first match, not only its message, in view: a message taller than the
// list is not centred on its middle, and a wide code block or table is
// scrolled sideways to it.
function revealRange(row, range) {
  for (let node = range.startContainer.parentElement; node && node !== row; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const outer = node.getBoundingClientRect(), rect = range.getBoundingClientRect();
    if (rect.left < outer.left || rect.right > outer.right) node.scrollLeft += rect.left - outer.left - (node.clientWidth - rect.width) / 2;
  }
  const list = $('messages'), outer = list.getBoundingClientRect(), rect = range.getBoundingClientRect();
  if (rect.top < outer.top || rect.bottom > outer.bottom) list.scrollTop += rect.top - outer.top - (list.clientHeight - rect.height) / 2;
}
function clearFound() {
  if (foundRow) { delete foundRow.dataset.found; foundRow = null; }
  globalThis.CSS?.highlights?.delete('beside-search');
}
$('hub-search').oninput = event => { searchComposing = !!event?.isComposing; renderHub(); if (!searchComposing) scheduleSearch(); };
// As in Aside: composing a Korean or Japanese word cancels the search pending
// from earlier typing; the composed word is searched after the same pause,
// and leaving the box searches at once.
$('hub-search').addEventListener('compositionstart', () => { searchComposing = true; clearTimeout(searchTimer); searchTimer = null; });
$('hub-search').addEventListener('compositionend', () => { searchComposing = false; scheduleSearch(); });
$('hub-search').addEventListener('blur', () => { if (searchTimer !== null) scheduleSearch(0); });
$('hub-sort').onchange = () => { renderHub(); scheduleSearch(0); };
$('hub-layout').onclick = () => {
  const list = $('hub-cards').classList.toggle('list'), label = list ? '카드 보기' : '목록 보기';
  $('hub-layout').setAttribute('aria-pressed', String(list)); $('hub-layout').setAttribute('aria-label', label); $('hub-layout').title = label;
};
for (const button of document.querySelectorAll('[data-settings-section]')) button.onclick = () => {
  for (const card of $('settings').querySelectorAll('.settings-card')) card.hidden = card.id !== button.dataset.settingsSection;
  for (const item of document.querySelectorAll('[data-settings-section]')) item.setAttribute('aria-current', String(item === button));
  $('settings-title').textContent = button.textContent;
  const page = button.dataset.settingsSection;
  const fullPage = page === 'password-settings' || page === 'extensions-settings';
  $('settings-models').hidden = fullPage;
  if (page === 'password-settings') passwordRequest({ action: 'state' });
  if (page === 'extensions-settings') { $('ext-status').textContent = ''; extensionRequest({ action: 'list' }); }
};

// Extension settings delegate to the browser parent's AddonManager adapter.
// Installing new extensions still uses Firefox's native Add-ons Manager and
// permission prompts; the panel only manages extensions already installed.
function extensionRequest(data) { shellRequest({ type: 'extensions', ...data }); }
const extensionErrors = {
  invalid: '잘못된 요청이에요.',
  locked: '내장 또는 시스템 확장 프로그램은 변경할 수 없어요.',
  not_found: '확장 프로그램을 찾을 수 없어요.',
  already_enabled: '이미 사용 중인 확장 프로그램이에요.',
  unsupported: '이 확장 프로그램은 패널에서 전환할 수 없어요. Firefox 부가 기능 관리에서 설정해 주세요.',
  unavailable: '브라우저에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
  read_failed: '설치된 확장 프로그램을 읽지 못했어요.',
};
function extensionError(data) { return extensionErrors[data?.reason || data?.error] || '확장 프로그램 요청을 완료하지 못했어요.'; }
function renderExtensions() {
  const list = $('extensions-list'); list.replaceChildren();
  const items = Array.isArray(extensions?.items) ? extensions.items : [];
  if (!items.length) {
    const empty = document.createElement('p'); empty.className = 'section-hint'; empty.textContent = '설치된 확장 프로그램이 없어요.';
    list.append(empty); return;
  }
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') continue;
    const row = document.createElement('div'); row.className = 'settings-row';
    const text = document.createElement('div'); text.className = 'row-text';
    const title = document.createElement('h4'); title.textContent = item.name || item.id;
    const desc = document.createElement('p');
    desc.textContent = (item.version ? 'v' + item.version + ' · ' : '') + (item.active ? '사용 중' : item.userDisabled ? '사용 중지됨' : '비활성');
    text.append(title, desc);
    const controls = document.createElement('div'); controls.className = 'row-control';
    const button = (label, action, className = 'row-button') => {
      const node = document.createElement('button'); node.type = 'button'; node.className = className; node.textContent = label;
      node.onclick = () => { $('ext-status').textContent = ''; extensionRequest({ action, id: item.id }); };
      return node;
    };
    if (item.active && item.canDisable) controls.append(button('사용 중지', 'disable'));
    else if (!item.active && item.canEnable) controls.append(button('사용', 'enable'));
    if (item.canRemove) {
      const remove = button('삭제', 'remove', 'row-button destructive');
      remove.onclick = () => {
        if (typeof confirm === 'function' && !confirm(item.name + ' 확장 프로그램을 삭제할까요?')) return;
        $('ext-status').textContent = ''; extensionRequest({ action: 'remove', id: item.id });
      };
      controls.append(remove);
    }
    row.append(text, controls); list.append(row);
  }
}

// Password settings mirror Aside's page. The browser parent owns every value and
// returns the resulting state; controls never keep a value it did not confirm.
function passwordRequest(data) { shellRequest({ type: 'passwords', ...data }); }
function renderPasswords() {
  const s = passwords;
  $('pw-enabled').checked = s.enabled === true;
  $('pw-locked').hidden = !(s.enabled && s.locked);
  $('pw-sections').hidden = !s.enabled || s.locked;
  $('pw-password-desc').textContent = s.primaryPassword ? '잠금 비밀번호로 저장된 비밀번호를 보호해요' : '정하면 Beside를 열 때마다 잠금을 풀어야 비밀번호를 쓸 수 있어요';
  $('pw-password-set').hidden = s.primaryPassword; $('pw-password-change').hidden = $('pw-password-remove').hidden = !s.primaryPassword;
  $('pw-autolock-row').hidden = !s.primaryPassword; $('pw-autolock').value = String(s.autoLock);
  $('pw-touchid-row').hidden = !(s.primaryPassword && s.canTouchId); $('pw-touchid').checked = s.touchId === true;
  $('pw-agent').value = s.agentAccess;
  $('pw-verify-row').hidden = !s.touchId; $('pw-verify').value = String(s.verifyDays);
  $('pw-count').textContent = s.count > 0 ? '로그인 ' + s.count + '개' : '저장된 로그인이 없어요';
  $('pw-autofill').checked = s.autofill === true; $('pw-submit-row').hidden = !s.autofill; $('pw-submit').checked = s.autoSubmit === true;
  $('pw-private').checked = s.disableInPrivate === true;
  $('pw-autofill-more').hidden = !s.autofill;
  $('pw-match').value = s.match; $('pw-insecure').checked = s.insecure === true;
  const list = $('pw-excluded'); list.replaceChildren();
  for (const item of Array.isArray(s.excluded) ? s.excluded : []) {
    const row = document.createElement('li'), name = document.createElement('span'), remove = document.createElement('button');
    name.textContent = item.host;
    remove.type = 'button'; remove.className = 'icon-button'; remove.setAttribute('aria-label', item.host + ' 제외 해제'); remove.title = '제외 해제';
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>';
    remove.onclick = () => passwordRequest({ action: 'include', origin: item.origin });
    row.append(name, remove); list.append(row);
  }
  // Aside opens the excluded list when it has entries.
  if (!excludedShown && list.children.length) $('pw-excluded-details').open = true;
  excludedShown ||= list.children.length > 0;
}
// Cancelled dialogs are answers, not errors; they leave no message.
const passwordMessages = {
  ok: { export: '비밀번호를 CSV 파일로 저장했어요.', clear: '저장된 비밀번호를 모두 삭제했어요.' },
  failed: { unlock: '잠금을 풀지 못했어요.', 'touch-id': 'Touch ID를 켜지 못했어요.', set: '설정을 바꾸지 못했어요.',
    exclude: '사이트 주소를 확인해 주세요. 예: example.com', include: '제외를 해제하지 못했어요.' },
};
function passwordResult({ action, ok }, hadTouchId) {
  if (ok && action === 'exclude') $('pw-exclude-input').value = '';
  let text = (ok ? passwordMessages.ok : passwordMessages.failed)[action] || '';
  if (ok && action === 'touch-id' && passwords?.touchId) text = 'Touch ID로 잠금을 풀 수 있어요.';
  if (ok && action === 'password' && hadTouchId && !passwords?.touchId) text = '잠금 비밀번호를 바꿔서 Touch ID를 껐어요. 다시 켜 주세요.';
  $('pw-status').textContent = text;
}
function confirmPasswordOff() {
  return new Promise(resolve => {
    const dialog = $('pw-confirm');
    const finish = value => { dialog.onclose = null; if (dialog.open) dialog.close(); resolve(value); };
    $('pw-confirm-ok').onclick = () => finish(true);
    $('pw-confirm-cancel').onclick = () => finish(false);
    dialog.onclose = () => finish(false);
    dialog.showModal(); $('pw-confirm-cancel').focus();
  });
}
$('pw-enabled').onchange = async () => {
  if ($('pw-enabled').checked) { passwordRequest({ action: 'set', key: 'enabled', value: true }); return; }
  $('pw-enabled').checked = true;
  if (await confirmPasswordOff()) passwordRequest({ action: 'set', key: 'enabled', value: false });
};
for (const [id, key] of [['pw-autofill', 'autofill'], ['pw-submit', 'autoSubmit'], ['pw-private', 'disableInPrivate'], ['pw-insecure', 'insecure']]) {
  $(id).onchange = () => passwordRequest({ action: 'set', key, value: $(id).checked });
}
for (const [id, key, numeric] of [['pw-autolock', 'autoLock', true], ['pw-verify', 'verifyDays', true], ['pw-agent', 'agentAccess', false], ['pw-match', 'match', false]]) {
  $(id).onchange = () => passwordRequest({ action: 'set', key, value: numeric ? Number($(id).value) : $(id).value });
}
$('pw-touchid').onchange = () => passwordRequest({ action: 'touch-id', value: $('pw-touchid').checked });
$('pw-unlock').onclick = () => passwordRequest({ action: 'unlock' });
$('pw-password-set').onclick = $('pw-password-change').onclick = () => passwordRequest({ action: 'password', mode: 'change' });
$('pw-password-remove').onclick = () => passwordRequest({ action: 'password', mode: 'remove' });
for (const [id, action] of [['pw-open-list', 'open-list'], ['pw-import', 'import'], ['pw-export', 'export'], ['pw-clear', 'clear']]) {
  $(id).onclick = () => { $('pw-status').textContent = ''; passwordRequest({ action }); };
}
$('pw-exclude-form').onsubmit = event => {
  event.preventDefault();
  const host = $('pw-exclude-input').value.trim();
  if (host) passwordRequest({ action: 'exclude', host: host.slice(0, 253) });
};
$('browser-settings').onclick = () => shellRequest({type:'browser-settings'});
$('ext-browse').onclick = () => { $('ext-status').textContent = ''; extensionRequest({ action: 'browse' }); };
$('ext-manager').onclick = () => { $('ext-status').textContent = ''; extensionRequest({ action: 'open-manager' }); };
$('ext-refresh').onclick = () => { $('ext-status').textContent = ''; extensionRequest({ action: 'list' }); };
for (const [id, action] of [['composer-files', () => $('file-input').click()], ['composer-compact', () => requestCompact()], ['composer-new', () => startNewChat()], ['composer-model', () => openLayer('model-picker')], ['composer-settings', () => openSettings()]]) {
  $(id).onclick = () => { $('composer-options').hidePopover(); action(); };
}
$('composer-plus').onclick = () => {
  const rect = $('composer').getBoundingClientRect();
  $('composer-options').style.left = rect.left + 'px';
  $('composer-options').style.bottom = window.innerHeight - rect.top + 6 + 'px';
};

start();
