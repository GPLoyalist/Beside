import { ControlError } from './protocol.mjs';
import { validate } from './registry.mjs';
import { AI_WRITE_COMMANDS, validPrompt } from './ai-write-contract.mjs';
import { SessionError } from '../session.mjs';

const commands = new Map(AI_WRITE_COMMANDS.map(item => [item.method, item]));
// Uses only the service's mutation facade. No store/profile access, model
// implementation, browser capture or inference cancellation lives in control.
export function createAiWriteAdapter(getService) {
  return (method, params, { deadline = Infinity } = {}) => {
    const command = commands.get(method);
    if (!command || validate(command.params, params) ||
        method === 'session.prompt' && !validPrompt(params.text) ||
        method === 'session.new' && (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined)) {
      throw new ControlError('invalid_params');
    }
    const service = getService();
    const state = service?.state;
    if (state === 'starting') throw new ControlError('service_starting');
    if (state === 'stopping' || state === 'closed') throw new ControlError('app_stopping');
    if (state !== 'ready' || !service.write) throw new ControlError('refused', undefined, { reason: 'conversation_failed' });
    if (Date.now() >= deadline) throw new ControlError('refused', undefined, { reason: 'deadline' });
    try {
      if (method.startsWith('accounts.')) return (async () => {
        try {
          if (method === 'accounts.login') return await service.write.loginAccount(params.account, { deadline });
          if (method === 'accounts.cancel') return await service.write.cancelAccountLogin({ deadline });
          if (method === 'accounts.select') return await service.write.selectAccount(params.profileId, { deadline });
          return await service.write.logoutAccount(params.profileId, { deadline });
        } catch (error) {
          if (method === 'accounts.logout' && error.code === 'revoke_unavailable') return { profileId: params.profileId, status: 'signed_out', remoteRevocation: 'unconfirmed' };
          if (error.beforeEffect === true) {
            if (error.code === 'invalid_profile') throw new ControlError('invalid_params');
            throw new ControlError(error.code === 'busy' ? 'busy' : 'refused');
          }
          throw new ControlError('outcome_unknown');
        }
      })();
      if (method.startsWith('connections.') || method.startsWith('keys.')) return (async () => {
        try {
          if (method.startsWith('keys.')) {
            if (method === 'keys.set' && !params.key.trim()) throw Object.assign(new Error(), { code: 'connection_invalid' });
            await service.write.setProviderKey(params.provider, method === 'keys.set' ? params.key : '', { deadline });
            return { provider: params.provider, status: method === 'keys.set' ? 'stored' : 'absent' };
          }
          if (method === 'connections.add') return { id: await service.write.addConnection(params, { deadline }), status: 'added' };
          await service.write.removeConnection(params.id, { deadline });
          return { id: params.id, status: 'absent' };
        } catch (error) {
          if (error.code === 'connection_invalid') throw new ControlError('invalid_params');
          if (error.code === 'connection_deadline' || error.code === 'connection_limit' || error.beforeWrite === true) throw new ControlError('refused');
          throw new ControlError('outcome_unknown');
        }
      })();
      if (method === 'models.defaults.set') {
        const result = service.write.defaults(params.key, params.value);
        if (validate(command.wireResult, { instanceId: '0'.repeat(24), ...result })) throw new Error('Unconfirmed defaults');
        return result;
      }
      if (method === 'session.new') {
        const row = service.write.create({ provider: params.provider, id: params.model,
          ...(params.account === undefined ? {} : { profileId: params.account }) }, params.reasoning);
        return { id: row.id, status: 'created' };
      }
      if (method === 'session.prompt') return { id: params.id, runId: service.write.start(params.id, params.text), status: 'accepted' };
      return service.write.stop(params.id);
    } catch (error) {
      if (error instanceof SessionError && ['model_unavailable', 'reasoning_unsupported', 'session_not_found', 'busy'].includes(error.code)) {
        throw new ControlError(error.code === 'busy' ? 'busy' : 'refused', undefined, { reason: error.code });
      }
      // Storage/start/interrupt can throw after changing state. No raw errors,
      // and no assertion that a failed acknowledgement rolled anything back.
      throw new ControlError('outcome_unknown');
    }
  };
}
