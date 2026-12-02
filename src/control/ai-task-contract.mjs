import { INSTANCE_ID, WINDOW_ID, TAB_ID } from './protocol.mjs';
import { SESSION_ID } from './ai-read-contract.mjs';
import { AI_WRITE_COMMANDS } from './ai-write-contract.mjs';

const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const string = (maxLength, pattern) => ({ type: 'string', maxLength, ...(pattern ? { pattern: pattern.source } : {}) });
const id = string(36, SESSION_ID);
const enumeration = (...values) => ({ type: 'string', enum: values });
const fileMetadata = object({ id: string(32, /^[a-f0-9]{32}$/), kind: enumeration("text", "image", "pdf"), name: string(255), mimeType: string(128), size: { type: "integer", minimum: 0 }, chars: { type: "integer", minimum: 0 }, truncated: { type: "boolean" } }, ["id", "kind", "name", "mimeType", "size"]);
const attachments = { type: "array", maxItems: 5, items: fileMetadata };
const accepted = object({ instanceId: string(24, INSTANCE_ID), id, runId: id, status: enumeration('accepted'), window: string(64, WINDOW_ID), files: attachments }, ["instanceId", "id", "runId", "status", "window"]);
const result = object({ instanceId: string(24, INSTANCE_ID), id, runId: id,
  outcome: enumeration('running', 'completed', 'error', 'interrupted', 'unavailable'),
  answer: string(32768), truncated: { type: 'boolean' }, files: attachments }, ['instanceId', 'id', 'runId', 'outcome', 'answer', 'truncated']);
const create = AI_WRITE_COMMANDS.find(item => item.name === 'session.new').params;
export const validTaskTabs = value => value === undefined || Array.isArray(value) && value.length >= 1 && value.length <= 5 && new Set(value).size === value.length && value.every(id => typeof id === 'string' && TAB_ID.test(id));
export const validTaskFiles = value => value === undefined || Array.isArray(value) && value.length >= 1 && value.length <= 5 && value.every(path => typeof path === "string" && path.startsWith("/") && path.length <= 4096 && !path.includes("\0"));
const files = { type: "array", minItems: 1, maxItems: 5, items: string(4096) };
const tabs = { type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: string(64, TAB_ID) };
const text = AI_WRITE_COMMANDS.find(item => item.name === 'session.prompt').params.properties.text;
const write = (name, params, args, options) => ({ name, method: name, cli: name.split('.'), domain: 'D07', scope: 'instance',
  effect: 'conversation', idempotent: false, replay: true, timeout: 120000, summary: '명시한 창의 AI 작업 실행과 정확한 실행 답변 기다림. 시간 초과는 대기만 종료',
  params, wireResult: accepted, cliResult: object({ ...result.properties, window: string(64, WINDOW_ID), files: attachments,
    outcome: enumeration('completed', 'error', 'interrupted', 'unavailable', 'timed_out', 'disconnected', 'wait_interrupted') }, [...result.required, 'window']), args, options });
const pendingId = string(64, /^[\w-]{8,64}$/);
const pendingItem = object({ id: pendingId, mode: enumeration('queue', 'steer'), text: string(500),
  files: { type: 'array', maxItems: 5, items: object({ name: string(255), kind: enumeration('text', 'image', 'pdf') }) },
  tabs: { type: 'integer', minimum: 0, maximum: 5 }, createdAt: { type: 'integer', minimum: 0 }, sending: { type: 'boolean' } },
  ['id', 'mode', 'text', 'files', 'tabs', 'createdAt']);
const pendingResult = object({ instanceId: string(24, INSTANCE_ID), id, pending: { type: 'array', maxItems: 20, items: pendingItem }, held: { anyOf: [{ type: 'null' }, string(64)] } });
const queuedResult = object({ instanceId: string(24, INSTANCE_ID), id, pendingId, status: enumeration('queue', 'steer', 'delivered') });
const pendingCommand = (name, params, options, result) => ({ name, method: name, cli: name.split('.'), domain: 'D07', scope: 'instance',
  effect: 'conversation', replay: true, idempotent: false, timeout: 120000, summary: ({
    'session.model': '기존 대화의 다음 요청 모델 선택. 실행 중인 모델과 다른 패널 초안은 유지',
    'session.reasoning': '기존 대화와 다음 대화 기본 추론 강도 선택. 실행 중인 요청은 유지',
    'session.compact': 'exact revision의 기록 압축과 요청별 종결 조회. timeout은 기다림만 종료',
    'session.branch': 'exact revision의 완료 답에서 기록·파일을 복사해 새 대화 생성. 추론 없음',
  })[name] ?? '기존 대화의 추가 지시와 대기 요청 관리. 접수는 답변 완료가 아님',
  params, wireResult: result, cliResult: result, args: ['id'], options });
const natural = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const nullableWindow = { anyOf: [string(64, WINDOW_ID), { type: 'null' }] };
const identity = { instanceId: string(24, INSTANCE_ID), id };
const model = object({ provider: string(200, /\S/u), id: string(200, /\S/u), profileId: id }, ['provider', 'id']);
const settings = object({ ...identity, model, reasoning: string(16), omitted: object({ images: natural, reasoning: natural }, []) });
const compactResult = object({ ...identity, requestId: pendingId, outcome: enumeration('running', 'completed', 'error', 'interrupted', 'unavailable'), code: string(64) }, [...Object.keys(identity), 'requestId', 'outcome']);
export const AI_TASK_COMMANDS = Object.freeze([
  pendingCommand('session.model', object({ id, provider: string(200, /\S/u), model: string(200, /\S/u), account: id }, ['id', 'provider', 'model']), ['provider', 'model', 'account'], settings),
  pendingCommand('session.reasoning', object({ id, level: enumeration('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max') }), ['level'], settings),
  { ...pendingCommand('session.compact', object({ id, revision: natural, instructions: string(2000), result: pendingId }, ['id']), ['revision', 'instructions', 'result'], compactResult),
    cliResult: object({ ...compactResult.properties, outcome: enumeration('running', 'completed', 'error', 'interrupted', 'unavailable', 'timed_out', 'disconnected', 'wait_interrupted') }, compactResult.required) },
  pendingCommand('session.branch', object({ id, revision: natural, index: natural }), ['revision', 'index'], object({ ...identity, parent: object({ id, revision: natural, index: natural }), window: nullableWindow })),
  { ...write('session.edit', object({ id, revision: natural, index: natural, text }), ['id'], ['revision', 'index', 'text', 'stdin']),
    wireResult: object({ ...accepted.properties, window: nullableWindow }, accepted.required),
    cliResult: object({ ...result.properties, window: nullableWindow, outcome: enumeration('completed', 'error', 'interrupted', 'unavailable', 'timed_out', 'disconnected', 'wait_interrupted') }, [...result.required, 'window']) },
  pendingCommand('session.queue', object({ id, text, tabs, files }, ['id', 'text']), ['text', 'stdin', 'tab', 'file'], queuedResult),
  pendingCommand('session.steer', object({ id, text, files }, ['id', 'text']), ['text', 'stdin', 'file'], queuedResult),
  pendingCommand('session.pending', object({ id, action: enumeration('list', 'cancel', 'resume'), pending: pendingId }, ['id', 'action']), ['action', 'pending'], pendingResult),
  write('exec', object({ ...create.properties, text, window: string(64, WINDOW_ID), tabs, files }, [...create.required, 'text', 'window']), [],
    ['provider', 'model', 'account', 'reasoning', 'text', 'stdin', 'window', 'tab', 'file']),
  write('session.resume', object({ id, text, tabs, files }, ['id', 'text']), ['id'], ['text', 'stdin', 'tab', 'file']),
  { name: 'session.result', method: 'session.result', cli: ['session', 'result'], domain: 'D07', scope: 'instance', replay: false,
    summary: '메모리에 보관된 정확 runId의 답변 조회. 앱 재시작/오래된 실행은 unavailable; session show로 기록 확인',
    params: object({ id, runId: id }), wireResult: result, cliResult: result, args: ['id', 'runId'], options: [] },
]);
