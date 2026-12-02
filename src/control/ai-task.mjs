import { ControlError } from './protocol.mjs';
import { validate } from './registry.mjs';
import { AI_TASK_COMMANDS, validTaskTabs, validTaskFiles } from './ai-task-contract.mjs';
import { validPrompt } from './ai-write-contract.mjs';
import { FileError } from '../attachments.mjs';
import { SessionError } from '../session.mjs';

export function createAiTaskAdapter(getService) {
  return async (method, params, { deadline = Infinity, requestId } = {}) => {
    const command = AI_TASK_COMMANDS.find(item => item.method === method);
    if (!command || !validTaskTabs(params?.tabs) || !validTaskFiles(params?.files) || validate(command.params, params) || ['exec', 'session.resume', 'session.queue', 'session.steer', 'session.edit'].includes(method) && !validPrompt(params.text) ||
        method === 'exec' && (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined)) throw new ControlError('invalid_params');
    const service = getService();
    if (service?.state !== 'ready' || !service.task) throw new ControlError('refused', undefined, { reason: 'conversation_unavailable' });
    if (Date.now() >= deadline) throw new ControlError('refused', undefined, { reason: 'deadline' });
    try {
      if (['session.model', 'session.reasoning', 'session.compact', 'session.branch', 'session.edit'].includes(method)) {
        if (method === 'session.model' && (params.provider === 'beside-chatgpt' ? !params.account : params.account !== undefined) ||
            method === 'session.compact' && (params.result ? params.revision !== undefined || params.instructions !== undefined : params.revision === undefined)) throw new ControlError('invalid_params');
        return await service.task.action(method.slice(8), params, { deadline, requestId });
      }
      if (method === 'session.result') return service.task.result(params.id, params.runId);
      if (method === 'session.pending') {
        if ((params.action === 'cancel') !== (params.pending !== undefined)) throw new ControlError('invalid_params');
        return await service.task.pending(params, { deadline });
      }
      return await service.task.start(params, { create: method === 'exec', deadline, requestId,
        mode: method === 'session.queue' ? 'queue' : method === 'session.steer' ? 'steer' : null });
    } catch (error) {
      if (error instanceof ControlError) throw error;
      if (error instanceof FileError) throw new ControlError('refused', undefined, { reason: error.code, ...(error.sessionId ? { id: error.sessionId } : {}) });
      if (error instanceof SessionError) throw new ControlError(error.code === 'busy' ? 'busy' : 'refused', undefined,
        { reason: error.code, ...(error.sessionId ? { id: error.sessionId } : {}), recovery: error.code === 'steer_unavailable'
          ? 'A running response cannot accept this steer now. Use session queue for the next request.' : error.code === 'task_tabs_unavailable'
          ? 'Use beside tabs list --window <ID> and select open HTTP(S) tabs in that same task window.'
          : 'Use session show/stop; choose a live windows list ID for a new exec after scope/runtime loss.' });
      throw new ControlError('outcome_unknown', undefined, error.sessionId ? { id: error.sessionId } : undefined);
    }
  };
}
