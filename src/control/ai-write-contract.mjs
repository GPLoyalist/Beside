import { INSTANCE_ID } from './protocol.mjs';
import { SESSION_ID, DEFAULTS_FIELDS } from './ai-read-contract.mjs';
import { THINKING_LEVELS } from '../panel/thinking-levels.mjs';

// Leave room for escaping and the authenticated request envelope (64 KiB).
export const AI_WRITE_LIMITS = Object.freeze({ textBytes: 32768, encodedTextBytes: 49152 });
export function validPrompt(text) {
  return typeof text === 'string' && text.isWellFormed() && /\S/u.test(text) &&
    Buffer.byteLength(text, 'utf8') <= AI_WRITE_LIMITS.textBytes &&
    Buffer.byteLength(JSON.stringify(text), 'utf8') <= AI_WRITE_LIMITS.encodedTextBytes;
}
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (maxLength, pattern) => ({ type: 'string', maxLength, ...(pattern ? { pattern: pattern.source } : {}) });
const id = str(36, SESSION_ID);
const status = (...values) => ({ type: 'string', enum: values });
const nullable = value => ({ anyOf: [value, { type: 'null' }] });
const command = (name, summary, params, result, args, options) => {
  const wireResult = object({ instanceId: str(24, INSTANCE_ID), ...result });
  return { name, method: name, cli: name.split('.'), domain: 'D07', scope: 'instance', effect: 'conversation',
    idempotent: false, replay: true, timeout: 10000, summary, params, wireResult, cliResult: wireResult, args, options };
};
export const AI_WRITE_COMMANDS = Object.freeze([
  { ...command('accounts.login', 'OS 기본 브라우저에서 직접 인증 시작. 접수는 로그인 완료가 아님; --account는 기존 계정 재연결',
    object({ account: id }, []), { status: status('started') }, [], ['account']), domain: 'D08' },
  { ...command('accounts.cancel', '현재 로그인 취소와 저장 보상 대기. 로그인이 없으면 no-op; 계정 로그아웃·응답 중단 아님',
    object({}), { status: status('cancelled') }, [], []), domain: 'D08' },
  { ...command('accounts.select', '정확 계정 선택. 연결 완료나 기존 대화의 계정 변경이 아님',
    object({ profileId: id }), { profileId: id, status: status('selected') }, ['profileId'], []), domain: 'D08' },
  { ...command('accounts.logout', '정확 계정 로컬 연결 해제와 best-effort 원격 revoke. 전체 기기 로그아웃 보장 아님',
    object({ profileId: id }), { profileId: id, status: status('signed_out'), remoteRevocation: status('confirmed', 'unconfirmed', 'not_attempted') }, ['profileId'], []), domain: 'D08' },
  { ...command('keys.set', '제공자 API 키 저장. 명시 --key-stdin 필수, 끝 줄바꿈 없이 입력; 인증·추론 성공 확인 아님',
    object({ provider: str(100, /^[\w-]{1,100}$/), key: str(8192) }),
    { provider: str(100), status: status('stored') }, ['provider'], ['key-stdin']), domain: 'D08' },
  { ...command('keys.remove', '정확 제공자의 저장 키 제거. 없는 키도 정상 완료', object({ provider: str(100, /^[\w-]{1,100}$/) }),
    { provider: str(100), status: status('absent') }, ['provider'], []), domain: 'D08' },
  { ...command('connections.add', '로컬/OpenAI 호환 연결 새로 등록. 같은 주소도 새 UUID; 키는 명시 --key-stdin으로만 끝 줄바꿈 없이 입력',
    object({ baseUrl: str(2048), modelId: str(256), key: str(8192) }, ['baseUrl', 'modelId']),
    { id, status: status('added') }, [], ['base-url', 'model', 'key-stdin']), domain: 'D08' },
  { ...command('connections.remove', '정확 UUID 연결을 없앰. 없는 UUID도 정상 완료; 진행 중 추론 취소 아님', object({ id }),
    { id, status: status('absent') }, ['id'], []), domain: 'D08' },
  { ...command('models.defaults.set', 'AI 기본값 한 항목 저장: reasoning low|medium|high|xhigh|max 또는 follow-up queue|steer. 현재 대화·열린 패널은 변경하지 않음',
    { anyOf: [object({ key: { const: 'reasoning' }, value: status('low', 'medium', 'high', 'xhigh', 'max') }),
      object({ key: { const: 'follow-up' }, value: status('queue', 'steer') })] }, DEFAULTS_FIELDS, ['key', 'value'], []), domain: 'D08' },
  command('session.new', '모델을 선택해 새 대화 생성. 모델 호출·창 전환 없음',
    object({ provider: str(200, /\S/u), model: str(200, /\S/u), account: id, reasoning: status(...THINKING_LEVELS) }, ['provider', 'model']),
    { id, status: status('created') }, [], ['provider', 'model', 'account', 'reasoning']),
  command('session.prompt', '지정 대화에 텍스트 질문 접수. 완료는 session show로 확인; 탭·첨부는 보내지 않음',
    object({ id, text: str(AI_WRITE_LIMITS.textBytes, /\S/u) }),
    { id, runId: id, status: status('accepted') }, ['id'], ['text', 'stdin']),
  command('session.stop', '지정 대화의 응답·요약 중단 요청. 이미 대기 상태면 그대로', object({ id }),
    { id, runId: nullable(id), status: status('requested', 'idle'), activity: nullable(status('inference', 'compaction')) }, ['id'], []),
]);
