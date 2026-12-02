import { stream as responsesStream } from '@earendil-works/pi-ai/api/openai-responses';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { normalizeContext, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { THINKING_LEVELS } from '../panel/thinking-levels.mjs';

export const CHATGPT_PROVIDER = 'beside-chatgpt';
const API = 'https://api.openai.com/v1';
const NAMESPACE = 'beside';
const MAX_FRAME = 2 * 1024 * 1024;
const failure = code => Object.assign(new Error('ChatGPT request could not be completed'), { code });
const isName = value => typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(value);
const publicCodes = new Set(['usage_limited', 'temporarily_unavailable', 'reauth_required', 'permission_required',
  'storage_unavailable', 'refresh_unknown', 'session_changed', 'model_unavailable', 'response_incomplete', 'stream_interrupted',
  'reasoning_unsupported']);
const diagnosticCodes = new Set(['invalid_request_error', 'unsupported_parameter', 'unsupported_value', 'invalid_value',
  'model_not_found', 'permission_denied', 'insufficient_permissions',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_not_eligible', 'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported', 'subscription_sharing_invalid_user',
  'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
  'subscription_sharing_user_unavailable']);
function safeErrorFields(error) {
  const result = {};
  if (diagnosticCodes.has(error?.code)) result.code = error.code;
  if (diagnosticCodes.has(error?.type)) result.type = error.type;
  // Only known schema paths; no arbitrary provider strings or user values.
  const parameter = error?.param;
  if (typeof parameter === 'string' && parameter.length <= 96 &&
      /^(?:model|instructions|store|stream|reasoning(?:\.effort)?|include|max_output_tokens|temperature|previous_response_id|prompt_cache_retention|input(?:\[\d{1,4}\](?:\.(?:role|type|content(?:\[\d{1,4}\](?:\.(?:type|text))?)?))?)?|tools(?:\[\d{1,4}\](?:\.(?:type|name|namespace|parameters|strict))?)?)$/.test(parameter)) result.parameter = parameter;
  return result;
}

// A bounded, non-sensitive diagnostic for rejected requests. Never log upstream
// messages, headers, tokens, IDs, input, or arbitrary error strings.
export async function rejectionDiagnostic(response) {
  const result = { component: 'chatgpt', stage: 'http_rejection', status: response.status };
  const reader = response.body?.getReader();
  if (!reader) return result;
  const chunks = []; let size = 0;
  const timer = setTimeout(() => { reader.cancel().catch(() => {}); }, 1000);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) return result;
      chunks.push(Buffer.from(value));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const error = body?.error;
    result.bodyShape = error && typeof error === 'object' ? 'error' : typeof body?.detail === 'string' ? 'detail' : 'other';
    Object.assign(result, safeErrorFields(error));
  } catch { /* Malformed error bodies do not weaken request failure handling. */ }
  finally { clearTimeout(timer); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return result;
}

// The effort values a catalog entry advertises, in the account catalog's model
// schema (Codex ModelInfo: supported_reasoning_levels: [{ effort, description }]).
// Only known efforts; anything else, or a missing or malformed list, is none.
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const wireEffort = level => level === 'off' ? 'none' : level;
function advertisedEfforts(item) {
  const list = item.supported_reasoning_levels;
  if (!Array.isArray(list) || list.length > 16) return new Set();
  return new Set(list.map(entry => entry && typeof entry === 'object' ? entry.effort : null).filter(effort => EFFORTS.has(effort)));
}

// Catalog capabilities are deliberately conservative until the account advertises
// a supported capability contract. Slugs and labels always come from the account.
// Reasoning levels are the ones the account lists for the model; every other
// level is marked unsupported (null), so pi's level list is exactly that set.
export function catalogModels(data) {
  if (!Array.isArray(data?.models) || data.models.length > 1000) throw failure('invalid_catalog');
  const seen = new Set();
  return data.models.filter(item => item.visibility === 'list').map(item => {
    if (typeof item.slug !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(item.slug) ||
        typeof item.display_name !== 'string' || !item.display_name.trim() || item.display_name.length > 200 ||
        /[\x00-\x1f\x7f]/.test(item.display_name) || seen.has(item.slug)) {
      throw failure('invalid_catalog');
    }
    seen.add(item.slug);
    // Image input only when the account's catalog advertises it for this model.
    const images = Array.isArray(item.input_modalities) && item.input_modalities.includes('image');
    const efforts = advertisedEfforts(item), reasoning = [...efforts].some(effort => effort !== 'none');
    // The context window only as the account lists it (Codex ModelInfo context_window).
    const listed = Number.isSafeInteger(item.context_window) && item.context_window > 0 && item.context_window <= 100000000 ? item.context_window : null;
    return { id: item.slug, name: item.display_name, provider: CHATGPT_PROVIDER,
      api: 'openai-responses', baseUrl: API, reasoning, input: images ? ['text', 'image'] : ['text'],
      ...(reasoning ? { thinkingLevelMap: Object.fromEntries(THINKING_LEVELS.map(level => [level, efforts.has(wireEffort(level)) ? wireEffort(level) : null])) } : {}),
      // Local conversion limits, not claims about this model's advertised limits.
      contextWindow: 32768, maxTokens: 4096, ...(listed ? { listedContextWindow: listed } : {}),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsMaxOutputTokens: false, supportsLongCacheRetention: false } };
  });
}

export function chatgptPayload(params, model, declaredNames) {
  if (!Array.isArray(params.input)) throw failure('invalid_input');
  const input = params.input.map(item => {
    if (item.role === 'system') return { ...item, role: 'developer' };
    if (item.type === 'function_call') {
      if (!declaredNames.has(item.name) || (item.namespace && item.namespace !== NAMESPACE)) throw failure('invalid_tool');
      return { ...item, namespace: NAMESPACE };
    }
    if (['custom_tool_call', 'additional_tools', 'tool_search_call'].includes(item.type)) throw failure('invalid_tool');
    return item;
  });
  const payload = { model: model.id, input, store: false, stream: true };
  if (params.tools?.length) {
    const functions = params.tools.map(tool => {
      if (tool.type !== 'function' || !isName(tool.name) || !declaredNames.has(tool.name)) throw failure('invalid_tool');
      return { type: 'function', name: tool.name, description: tool.description,
        parameters: tool.parameters, strict: false };
    });
    payload.tools = [{ type: 'namespace', name: NAMESPACE, description: 'Beside local tools', tools: functions }];
  }
  // Only an effort the account lists for this model. No reasoning summary is
  // asked for; store:false needs the encrypted reasoning item to send it back.
  const effort = params.reasoning?.effort;
  if (effort !== undefined) {
    if (typeof effort !== 'string' || !Object.values(model.thinkingLevelMap || {}).includes(effort)) throw failure('reasoning_unsupported');
    payload.reasoning = { effort };
    if (effort !== 'none') payload.include = ['reasoning.encrypted_content'];
  }
  // Deliberately no arbitrary spread: samplingParams and SDK defaults cannot
  // reintroduce forbidden fields, persistence, hosted tools or a different model.
  return payload;
}

function checkedEvent(event, names, state, onDiagnostic) {
  if (state.completed) throw failure('event_after_completion');
  if (event.type === 'error' || event.type === 'response.failed') {
    const code = event.response?.error?.code || event.code;
    onDiagnostic({ component: 'chatgpt', stage: 'stream_rejection',
      ...safeErrorFields(event.response?.error || event) });
    throw failure(code === 'subscription_sharing_usage_limit_exceeded' ? 'usage_limited' :
      code === 'subscription_sharing_usage_unavailable' ? 'temporarily_unavailable' : 'response_failed');
  }
  if (event.type === 'response.incomplete') throw failure('response_incomplete');
  const invalidTool = (reason, fields = {}) => {
    onDiagnostic({ component: 'chatgpt', stage: 'tool_validation', code: 'invalid_tool',
      event: event.type, reason, ...fields });
    throw failure('invalid_tool');
  };
  const checkArguments = raw => {
    let args;
    const shape = { argumentType: typeof raw, argumentLength: typeof raw === 'string' ? raw.length : 0 };
    try { args = JSON.parse(raw); } catch { invalidTool('arguments_json', shape); }
    if (typeof raw !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) invalidTool('arguments_object', shape);
  };
  const checkItem = (item, final = false) => {
    if (!item || typeof item !== 'object') throw failure('unsupported_output');
    if (item.type === 'function_call') {
      if (item.namespace !== NAMESPACE || !names.has(item.name) || typeof item.id !== 'string' ||
          !item.id || typeof item.call_id !== 'string' || !item.call_id) invalidTool('identity', {
            namespace: item.namespace === NAMESPACE ? 'beside' : item.namespace == null ? 'missing' : 'other',
            nameDeclared: names.has(item.name), hasId: typeof item.id === 'string' && Boolean(item.id),
            hasCallId: typeof item.call_id === 'string' && Boolean(item.call_id),
          });
      if (final) checkArguments(item.arguments);
    } else if (!['message', 'reasoning'].includes(item.type)) throw failure('unsupported_output');
  };
  const signature = item => JSON.stringify([item.id, item.call_id, item.name, item.namespace, item.arguments]);
  if (event.type === 'response.function_call_arguments.done') checkArguments(event.arguments);
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    const final = event.type === 'response.output_item.done';
    checkItem(event.item, final);
    if (event.item.type === 'function_call') {
      const prior = state.tools.get(event.output_index);
      const changed = prior ? ['id', 'call_id', 'name', 'namespace'].filter(key => prior.item[key] !== event.item[key]) : [];
      if (state.tools.size >= 1000 || prior?.done || (prior &&
          changed.length)) invalidTool('stream_identity', { changed, duplicate: Boolean(prior?.done), tooMany: state.tools.size >= 1000 });
      state.tools.set(event.output_index, { item: event.item, done: final });
    }
  }
  if (event.type === 'response.completed') {
    if (event.response?.status !== 'completed' || !Array.isArray(event.response.output)) throw failure('invalid_completion');
    const finalTools = [];
    for (const item of event.response.output) {
      checkItem(item, true);
      if (item.type === 'function_call') finalTools.push(signature(item));
    }
    const streamedTools = [...state.tools.values()];
    // The live subscription route can send output:[] at response.completed.
    // output_item.done already carries the fully validated call. Still require
    // terminal success, every streamed item done, and unique call identities.
    // A nonempty terminal output must match; never repair conflicting calls.
    const terminalOmittedItems = event.response.output.length === 0;
    const duplicateStream = ['id', 'call_id'].some(key => new Set(streamedTools.map(tool => tool.item[key])).size !== streamedTools.length);
    if (streamedTools.some(tool => !tool.done) || duplicateStream || (!terminalOmittedItems && (
        finalTools.length !== streamedTools.length || new Set(finalTools).size !== finalTools.length ||
        streamedTools.some(tool => !finalTools.includes(signature(tool.item)))))) invalidTool('completion_mismatch', {
          unfinished: streamedTools.some(tool => !tool.done), countMatches: finalTools.length === streamedTools.length,
          duplicate: duplicateStream || new Set(finalTools).size !== finalTools.length,
          terminalItems: event.response.output.length, streamedCalls: streamedTools.length, terminalCalls: finalTools.length,
          changed: ['id', 'call_id', 'name', 'namespace', 'arguments'].filter(key => streamedTools.some(tool =>
            !event.response.output.some(item => item.type === 'function_call' && item[key] === tool.item[key]))),
        });
    state.completed = true;
  }
}

// Validate each SSE frame before pi sees it. Network EOF, [DONE] and incomplete
// are never substitutes for a valid response.completed event.
async function checkedSSE(response, names, onFailure, onDiagnostic) {
  const media = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  // The direct route can omit Content-Type. Its bytes must still pass the same
  // bounded SSE parser and terminal response.completed validation below.
  if (!response.body || (media && media !== 'text/event-stream')) {
    const contentType = ['application/json', 'text/html', 'text/plain', 'text/event-stream'].includes(media)
      ? media : media ? 'other' : 'missing';
    onDiagnostic({ ...await rejectionDiagnostic(response), stage: 'stream_format', contentType,
      hasBody: Boolean(response.body) });
    onFailure('invalid_stream');
    throw failure('invalid_stream');
  }
  const reader = response.body.getReader(), decoder = new TextDecoder(), encoder = new TextEncoder();
  let pending = '', data = [], frameSize = 0, finished = false;
  const state = { completed: false, tools: new Map() };
  const frame = controller => {
    if (!data.length) { frameSize = 0; return; }
    const text = data.join('\n'); data = []; frameSize = 0;
    if (text === '[DONE]') {
      if (!state.completed) throw failure('stream_interrupted');
      return;
    }
    let event;
    try { event = JSON.parse(text); } catch { throw failure('invalid_stream'); }
    checkedEvent(event, names, state, onDiagnostic);
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    return true;
  };
  const body = new ReadableStream({
    async pull(controller) {
      if (finished) return;
      try {
        // A pull must satisfy the pending consumer read. Returning after only
        // a comment or partial frame can leave it pending forever: no enqueue
        // occurred to schedule another pull. Network chunks are not SSE frames.
        while (!finished) {
          const { done, value } = await reader.read();
          pending += decoder.decode(value, { stream: !done });
          if (pending.length > MAX_FRAME) throw failure('stream_too_large');
          let end, produced = false;
          while ((end = pending.indexOf('\n')) !== -1) {
            const line = pending.slice(0, end).replace(/\r$/, ''); pending = pending.slice(end + 1);
            frameSize += line.length;
            if (frameSize > MAX_FRAME) throw failure('stream_too_large');
            if (!line) produced = frame(controller) || produced;
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (state.completed) {
            // Completion is an application event, not transport EOF. Do not wait
            // for the peer to close HTTP after the validated terminal event.
            finished = true;
            controller.close();
            void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
            return;
          }
          if (done) {
            // A partially framed event is not a valid terminal event.
            if (pending.trim() || data.length || !state.completed) throw failure('stream_interrupted');
            finished = true; controller.close(); reader.releaseLock();
          }
          if (produced || done) return;
        }
      } catch (error) {
        finished = true;
        onFailure(error?.code);
        // Report a parsing/provider failure before transport cleanup. Some
        // peers never settle cancel(), just as they may never send HTTP EOF.
        controller.error(failure(error?.code || 'stream_interrupted'));
        void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
      }
    },
    cancel() {
      finished = true;
      void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

export class ChatGPTProvider {
  constructor({ auth, fetchImpl = fetch }) {
    this.auth = auth;
    this.fetchImpl = fetchImpl;
    this.catalogs = new Map();
  }

  invalidate() { this.catalogs.clear(); }

  async loadCatalog(profileId, { signal } = {}) {
    const credential = await this.auth.getRequestAuth(profileId, { signal });
    const response = await this.fetchImpl(`${API}/models`, { method: 'GET',
      headers: { Authorization: `Bearer ${credential.accessToken}` }, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]) });
    if (!response.ok) { await response.body?.cancel(); throw failure('catalog_unavailable'); }
    if (!response.body) throw failure('invalid_catalog');
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_FRAME) { await reader.cancel(); throw failure('invalid_catalog'); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString('utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw failure('invalid_catalog'); }
    // A sign-out/re-login while catalog retrieval is pending invalidates it.
    if (this.auth.getProfileEpoch && this.auth.getProfileEpoch(profileId) !== credential.epoch) throw failure('session_changed');
    const models = catalogModels(parsed);
    this.catalogs.set(profileId, { epoch: credential.epoch, models });
    return models;
  }

  models(profileId) { return this.catalogs.get(profileId)?.models || []; }

  stream(model, context, options = {}, profileId) {
    context = normalizeContext(context);
    const output = new AssistantMessageEventStream();
    const emptyError = () => ({ role: 'assistant', content: [], api: model.api, provider: CHATGPT_PROVIDER,
      model: model.id, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    (async () => {
      let partial;
      let unsubscribe;
      let failureCode;
      let failureInfo;
      const recordFailure = info => {
        failureInfo = info;
        console.warn(JSON.stringify(info));
      };
      let phase = 'credentials';
      try {
        const credential = await this.auth.getRequestAuth(profileId, { signal: options.signal });
        const revoked = new AbortController();
        const signal = AbortSignal.any([revoked.signal, AbortSignal.timeout(10 * 60 * 1000), ...(options.signal ? [options.signal] : [])]);
        unsubscribe = this.auth.subscribe?.(() => {
          if (this.auth.getProfileEpoch(profileId) !== credential.epoch) revoked.abort();
        });
        const catalog = this.catalogs.get(profileId);
        phase = 'catalog';
        if (!catalog || catalog.epoch !== credential.epoch || !catalog.models.some(item => item.id === model.id)) throw failure('model_unavailable');
        // The conversation's level, checked against this catalog; 'off' sends no option.
        if (options.reasoning !== undefined && !getSupportedThinkingLevels(model).includes(options.reasoning)) throw failure('reasoning_unsupported');
        if (options.signal?.aborted) throw failure('aborted');
        const names = new Set(getCurrentTools(context.messages).map(tool => tool.name));
        if ([...names].some(name => !isName(name))) throw failure('invalid_tool');
        const guardedFetch = async (url, init) => {
          if (String(url) !== `${API}/responses` || init?.method !== 'POST') throw failure('invalid_endpoint');
          if (this.auth.getProfileEpoch && this.auth.getProfileEpoch(profileId) !== credential.epoch) throw failure('session_changed');
          phase = 'transport';
          const response = await this.fetchImpl(`${API}/responses`, { method: 'POST', body: init.body,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential.accessToken}` },
            signal: init.signal, redirect: 'error' });
          if (!response.ok) {
            phase = 'http_rejection';
            recordFailure(await rejectionDiagnostic(response));
            failureCode = response.status === 429 ? 'usage_limited' : response.status === 401 ? 'reauth_required' : 'request_failed';
            throw failure(failureCode);
          }
          phase = 'stream';
          return checkedSSE(response, names, code => { failureCode = code; }, recordFailure);
        };
        phase = 'serialization';
        const inner = responsesStream({ ...model, baseUrl: API, headers: undefined }, context, {
          apiKey: credential.accessToken, signal, maxRetries: 0, reasoningEffort: options.reasoning,
          cacheRetention: 'none', env: () => undefined, fetch: guardedFetch,
          onPayload: params => chatgptPayload(params, model, names),
        });
        for await (const event of inner) {
          if (revoked.signal.aborted || (this.auth.getProfileEpoch && this.auth.getProfileEpoch(profileId) !== credential.epoch)) throw failure('session_changed');
          if (event.type === 'error') throw failure(options.signal?.aborted ? 'aborted' : 'request_failed');
          partial = event.partial || event.message || partial;
          output.push(event);
        }
        output.end();
      } catch (error) {
        const code = publicCodes.has(failureCode || error?.code) ? (failureCode || error.code) : 'request_failed';
        const internalCodes = new Set([...publicCodes, 'invalid_input', 'invalid_tool', 'invalid_endpoint',
          'unsupported_output', 'invalid_completion', 'invalid_stream', 'stream_too_large', 'response_failed', 'event_after_completion']);
        const internalCode = failureCode || error?.code;
        if (!failureInfo) recordFailure({ component: 'chatgpt', stage: phase,
          code: internalCodes.has(internalCode) ? internalCode : 'request_failed' });
        const message = { ...(partial || emptyError()), stopReason: options.signal?.aborted ? 'aborted' : 'error',
          // Only locally constructed, allowlisted fields; never raw SDK diagnostics.
          failureInfo,
          errorCode: code, errorMessage: options.signal?.aborted ? '응답이 중단됐어요.' : 'ChatGPT 연결 또는 응답을 확인해 주세요.' };
        delete message.diagnostics;
        output.push({ type: 'error', reason: message.stopReason, error: message }); output.end();
      } finally { unsubscribe?.(); }
    })();
    return output;
  }
}
