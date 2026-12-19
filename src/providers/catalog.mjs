import { createProvider, envApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { THINKING_LEVELS } from '../panel/thinking-levels.mjs';
import catalog from './catalog.json' with { type: 'json' };

// pi requires numeric rates even when the provider publishes no token price.
// Keep missing prices absent in the source catalog. Estimates use USD per million.
export function rates(cost = {}) {
  const { tiers, ...base } = cost;
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...base,
    ...(tiers ? { tiers: tiers.map(tier => rates({ ...base, ...tier })) } : {}) };
}

export function thinkingLevels(effort) {
  return Object.fromEntries(THINKING_LEVELS.map(level => {
    const value = level === 'off' ? 'none' : level;
    return [level, effort.includes(value) ? value : null];
  }));
}

function compatibleOptions(provider, item) {
  if (provider === 'perplexity-agent') return { supportsStrictMode: false };
  const compat = {
    supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false,
    supportsReasoningEffort: Boolean(item.effort), maxTokensField: item.maxTokensField ?? 'max_tokens',
  };
  if (item.returnReasoning) compat.requiresReasoningContentOnAssistantMessages = true;
  if (item.effort && provider === 'zai-api') compat.thinkingFormat = 'zai';
  if (item.effort && ['alibaba', 'alibaba-cn'].includes(provider)) compat.thinkingFormat = 'qwen';
  return compat;
}

function modelFor(provider, route, item, current) {
  const { id, name, input, contextWindow, maxTokens, maxInputTokens, effort } = item;
  const model = {
    provider, api: route.api, baseUrl: route.baseUrl, id, name, input, contextWindow,
    ...(maxInputTokens ? { maxInputTokens } : {}),
    // An unreported output limit is bounded by the window internally. Leave
    // the actual default to the service when forming the request below.
    maxTokens: maxTokens ?? contextWindow, useServerOutputDefault: maxTokens === null,
    cost: rates(item.cost), priceKnown: item.cost?.input != null && item.cost?.output != null,
    ...(typeof item.tools === 'boolean' ? { supportsTools: item.tools } : {}),
  };
  // Preserve exact per-model transport quirks when refreshing existing gateway rows.
  if (current && !effort) return { ...current, ...model };
  const compat = { ...route.compat };
  if (effort && route.api === 'anthropic-messages') compat.forceAdaptiveThinking = true;
  // pi uses reasoning to alter the wire request. A provider may reason
  // automatically without accepting any client-selectable effort.
  return { ...model, compat, reasoning: Boolean(effort), supportsReasoning: Boolean(item.reasoning),
    ...(effort ? { thinkingLevelMap: thinkingLevels(effort) } : {}),
    ...(route.inputLimits ? { inputLimits: route.inputLimits } : {}),
    ...(route.promptCache ? { promptCache: route.promptCache } : {}) };
}

// Only a same-provider template can supply an existing key's destination.
// The catalog never replaces an existing provider with a new URL.
export function registerCatalog(models) {
  for (const [id, group] of Object.entries(catalog.providers)) {
    const provider = models.getProvider(id);
    if (group.template) {
      const rows = new Map(models.getModels(id).map(model => [model.id, model]));
      const template = rows.get(group.template);
      if (!template || template.provider !== id) throw new Error('Missing provider template: ' + id);
      for (const item of group.models) {
        const current = rows.get(item.id);
        const route = current ?? (item.template ? rows.get(item.template) : template);
        if (!route || route.provider !== id) throw new Error('Missing model template: ' + item.id);
        rows.set(item.id, modelFor(id, route, item, current));
      }
      models.setProvider({ ...provider, getModels: () => [...rows.values()] });
      continue;
    }
    if (provider || !group.baseUrl.startsWith('https://') || !['openai-completions', 'openai-responses'].includes(group.api)) {
      throw new Error('Invalid provider route: ' + id);
    }
    const { api, baseUrl, name } = group;
    models.setProvider(createProvider({
      id, name, baseUrl, auth: { apiKey: envApiKeyAuth(name + ' API key', []) },
      models: group.models.map(item => modelFor(id, { api, baseUrl, compat: compatibleOptions(id, item) }, item)),
      api: api === 'openai-responses' ? openAIResponsesApi() : openAICompletionsApi(),
    }));
  }
}

// pi 0.87.1 sends token budgets for unrecognized Gemini IDs. Gemini 4
// accepts discrete levels. Keep an explicit caller output limit intact.
export function catalogOptions(model, options) {
  const gemini = model.provider === 'google' && model.id.startsWith('gemini-4-');
  const serverDefault = model.useServerOutputDefault && options.maxTokens == null;
  if (!gemini && !serverDefault) return options;
  return { ...options, async onPayload(payload, selected) {
    if (gemini) {
      if (options.reasoning) payload.config.thinkingConfig = { includeThoughts: true, thinkingLevel: options.reasoning.toUpperCase() };
      else delete payload.config.thinkingConfig;
    }
    if (serverDefault) {
      delete payload.max_tokens;
      delete payload.max_completion_tokens;
    }
    return (await options.onPayload?.(payload, selected)) ?? payload;
  } };
}
