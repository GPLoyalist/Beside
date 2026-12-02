import { ControlError, ERRORS } from './protocol.mjs';
import { validate } from './registry.mjs';
import { SETTINGS_COMMANDS, SETTINGS_PROTOCOL_ERRORS, SETTINGS_REFUSALS, SETTINGS_TIMEOUT,
  SETTINGS_UNKNOWN_REASONS, settingsResultMatches } from './settings-contract.mjs';

function refusal(error, key) {
  const details = { reason: error, ...(key === undefined ? {} : { key }) };
  switch (error) {
    case 'setting_locked':
      // The coordinator adds this error to the public protocol at registration.
      return new ControlError(Object.hasOwn(ERRORS, error) ? error : 'refused', SETTINGS_PROTOCOL_ERRORS.setting_locked.message, details);
    case 'setting_changed': return new ControlError('stale_reference', '설정 상태가 바뀌었어요. 현재 값을 다시 읽어 주세요.', details);
    case 'setting_read': return new ControlError('browser_unavailable', 'Firefox 설정 값을 읽지 못했어요.', details);
    case 'setting_type': return new ControlError('unsupported', 'Firefox 설정 형식이 이 명령과 달라요.', details);
    case 'stopping': return new ControlError('app_stopping', undefined, details);
    case 'deadline': return new ControlError('wait_timeout', '처리 전에 Firefox 설정 요청 기한이 지났어요.', details);
    default: return new ControlError(error, undefined, details);
  }
}

// None of these calls selects a window or reaches a different profile.
// The broker owns request replay and stops waiting for a disconnected caller.
export function settingsControl(bridge, isOpen) {
  return async function settings(action, params, { signal, deadline } = {}) {
    if (!Object.hasOwn(SETTINGS_COMMANDS, action)) throw new ControlError('invalid_params');
    const command = SETTINGS_COMMANDS[action];
    if (validate(command.params, params) || (params.ifRevision !== undefined && !params.ifRevision.startsWith(`${params.key}:`))) {
      throw new ControlError('invalid_params');
    }
    const writes = command.effect !== 'none';
    const unknown = reason => new ControlError('outcome_unknown', 'Firefox 설정 변경 결과를 확정하지 못했어요. 현재 값을 확인해 주세요.', { key: params.key, reason });
    const unavailable = reason => new ControlError('browser_unavailable', 'Firefox 설정 응답을 읽지 못했어요.', { reason });
    if (signal?.aborted) throw new ControlError('cancelled');
    if (!isOpen()) throw new ControlError('service_starting');
    const now = Date.now();
    const end = Math.min(now + SETTINGS_TIMEOUT, deadline ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(end)) throw new ControlError('invalid_params');
    if (end <= now) throw refusal('deadline', params.key);

    let result;
    try {
      result = await bridge.request(`control-settings-${action}`, 'control', { ...params, deadline: end }, { timeout: end - now });
    } catch (error) {
      if (!writes && signal?.aborted) throw new ControlError('cancelled');
      if (writes && error?.unsent !== true) throw unknown('reply_lost');
      throw unavailable(error?.unsent === true ? 'unsent' : 'reply_lost');
    }
    // After sending an effect we keep its answer for the broker. Aborting
    // the client's wait is distinct from preventing the native call.
    if (!writes && signal?.aborted) throw new ControlError('cancelled');
    if (result && typeof result === 'object' && !Array.isArray(result) && Object.hasOwn(result, 'error')) {
      const fields = Object.keys(result);
      if (writes && result.error === 'outcome_unknown' && fields.length === 2 && SETTINGS_UNKNOWN_REASONS.includes(result.reason)) {
        throw unknown(result.reason);
      }
      if (fields.length === 1 && SETTINGS_REFUSALS.includes(result.error) &&
          (writes || !['setting_locked', 'setting_changed', 'busy'].includes(result.error))) throw refusal(result.error, params.key);
    }
    if (validate(command.result, result) || !settingsResultMatches(action, result, params)) {
      throw writes ? unknown('reply_invalid') : unavailable('reply_invalid');
    }
    return result;
  };
}
