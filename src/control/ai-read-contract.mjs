import { FRAME_LIMIT, INSTANCE_ID } from './protocol.mjs';
import { THINKING_LEVELS } from '../panel/thinking-levels.mjs';

export const AI_READ_LIMITS = Object.freeze({
  sessions: 30, messages: 30, models: 100, profiles: 16,
  title: 256, preview: 320, text: 16384, modelName: 256, searchScan: 64,
  responseBytes: 384 * 1024, transcriptBytes: 8 * 1024 * 1024, transcriptLines: 50000,
  searchBudget: 150, deadline: 5000,
});
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export const SESSION_ID = new RegExp(`^${uuid}(?![\\s\\S])`);
export const SESSION_POSITION = new RegExp(`^(0|[1-9][0-9]{0,15}):(${uuid})(?![\\s\\S])`);
const L = AI_READ_LIMITS;
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (maxLength, pattern) => ({ type: 'string', maxLength, ...(pattern ? { pattern: pattern.source } : {}) });
const int = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const array = (items, maxItems) => ({ type: 'array', items, maxItems });
const states = values => ({ type: 'string', enum: values });
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const bool = { type: 'boolean' };
const id = str(36, SESSION_ID), position = str(53, SESSION_POSITION);
const order = states(['desc', 'asc']);
export const SEARCH_SKIP_REASONS = Object.freeze(['read_limit', 'invalid_transcript', 'invalid_encoding']);
const searchSkipped = object({ id, reason: states(SEARCH_SKIP_REASONS) });
const model = object({ provider: str(256), id: str(256), profileId: nullable(id) });
const level = states([...THINKING_LEVELS]);
export const DEFAULTS_FIELDS = { thinkingLevel: nullable(level), followUp: states(['queue', 'steer']) };
export const ACCOUNT_STATES = Object.freeze(['connected', 'disconnected', 'authorizing', 'validating', 'cancelled',
  'reauth_required', 'permission_required', 'temporarily_unavailable', 'storage_unavailable', 'refresh_unknown', 'configuration_error']);
const accountState = states([...ACCOUNT_STATES, 'unknown']);
const session = object({ id, title: str(L.title), titleTruncated: bool, model,
  status: states(['idle', 'running', 'interrupted', 'errored']), revision: int(),
  parent: nullable(object({ id, revision: int(), index: int() })), thinkingLevel: nullable(level), createdAt: int(), updatedAt: int() });
const sessionListItem = object({ ...session.properties, preview: str(L.preview) });
const excerpt = { before: str(L.preview), match: str(L.preview), after: str(L.preview), truncated: bool };
const searchItem = object({ ...session.properties, titleMatch: nullable(object(excerpt)), count: int(),
  matches: array(object({ index: int(), role: states(['user', 'assistant']), key: str(64), ...excerpt }), 3),
  preview: str(L.preview) });
const message = { role: states(['user', 'assistant']), text: str(L.text), textTruncated: bool, attachmentCount: int(0, 10),
  state: states(['recorded', 'interrupted', 'errored']) };
const shownMessage = object({ ...message, index: int(), delivery: object({ id: str(64, /^[\w-]{8,64}$/), mode: states(['queue', 'steer']) }) }, [...Object.keys(message), 'index']);
const live = object({ activeModel: nullable(model), compacting: bool, autoCompacting: bool, toolRunning: bool,
  pendingCount: int(), held: nullable(states(['restart', 'interrupted', 'errored', 'model_not_ready'])), partial: nullable(object(message)) });
const modelItem = object({ ...model.properties, name: str(L.modelName), nameTruncated: bool,
  available: bool, reasoning: bool, thinkingLevels: array(level, THINKING_LEVELS.length), images: bool });
const account = object({ id, displayName: str(256), state: accountState });
const listPage = { order, limit: int(1, L.sessions), after: position };
const showPage = { id, limit: int(1, L.messages), revision: int(), after: int() };

// Registry candidates only. The shared registry still owns command availability.
const command = (name, domain, summary, params, result, args = [], options = []) => {
  const wireResult = object({ instanceId: str(24, INSTANCE_ID), ...result.properties });
  return Object.freeze({ name, method: name, cli: name.split('.'), domain, scope: 'instance', effect: 'none',
    idempotent: true, replay: false, timeout: L.deadline + 1000, summary, params, wireResult, cliResult: wireResult, args, options });
};

export const AI_READ_COMMANDS = Object.freeze([
  command('connections.list', 'D08', '저장된 로컬/OpenAI 호환 연결의 메모리 목록. 키 유효성·원격 상태 확인 아님', object({}),
    object({ source: { const: 'memory' }, freshness: { const: 'unverified' }, available: bool, persistent: bool,
      local: array(object({ id, baseUrl: str(L.responseBytes), modelId: str(256), keyEntered: bool }), 64) })),
  command('models.defaults', 'D08', 'AI 기본값 조회. 새 패널의 선호값이며 CLI 새 대화에 자동 적용하지 않음', object({}), object(DEFAULTS_FIELDS)),
  command('session.list', 'D07', '대상 instance의 저장된 대화 목록과 짧은 미리보기',
    object(listPage, []), object({ items: array(sessionListItem, L.sessions), next: nullable(position), truncated: bool }), [], ['order', 'limit', 'after']),
  command('session.show', 'D07', '정확한 대화 ID의 질문·답변과 현재 상태. 다음 페이지는 revision과 after를 함께 지정',
    { anyOf: [object({ id, limit: showPage.limit, revision: showPage.revision }, ['id']), object(showPage, ['id', 'revision', 'after'])] },
    object({ session, messages: array(shownMessage, L.messages), live, next: nullable(int()), truncated: bool }), ['id'], ['limit', 'revision', 'after']),
  command('session.search', 'D07', '대상 instance의 저장된 대화에서 제목과 GUI에 표시되는 질문·답변 검색',
    object({ query: str(FRAME_LIMIT, /\S/u), ...listPage }, ['query']),
    object({ items: array(searchItem, L.sessions), skipped: array(searchSkipped, L.searchScan), partial: bool,
      next: nullable(position), truncated: bool }), ['query'], ['order', 'limit', 'after']),
  command('models.list', 'D08', '대상 instance의 현재 모델 목록과 로컬 설정 기준 사용 가능 여부',
    object({ offset: int(), limit: int(1, L.models) }, []), object({ items: array(modelItem, L.models), total: int(), nextOffset: nullable(int()), truncated: bool,
      chatgptCatalog: states(['cached', 'stale', 'unloaded', 'no_active_profile', 'unavailable']) }), [], ['offset', 'limit']),
  command('accounts.status', 'D08', '대상 instance의 메모리에 있는 ChatGPT 연결 상태', object({}),
    object({ source: { const: 'memory' }, freshness: { const: 'unverified' }, state: accountState,
      activeProfileId: nullable(id), profiles: array(account, L.profiles) })),
]);
