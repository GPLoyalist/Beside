import { createProvider, envApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';

export const OPENGATEWAY_PROVIDER = 'opengateway';
export const OPENGATEWAY_BASE_URL = 'https://apis.opengateway.ai/v1';

// OpenGateway exposes OpenAI-compatible chat completions with prefixed model
// identifiers. Match the local-compatible connection's conservative wire
// settings: no store/developer role/reasoning effort, and max_tokens.
const compat = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: 'max_tokens',
};

function model(id, name) {
  return {
    id,
    name,
    api: 'openai-completions',
    baseUrl: OPENGATEWAY_BASE_URL,
    provider: OPENGATEWAY_PROVIDER,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
    compat,
  };
}

export const OPENGATEWAY_MODELS = Object.freeze([
  model('deepseek/deepseek-v4.1-flash-eco', 'DeepSeek V4.1 Flash Eco'),
  model('deepseek/deepseek-v4.1-flash-ultrafast', 'DeepSeek V4.1 Flash Ultrafast'),
  model('amazon/ergo-1.0-ultrafast', 'Amazon Ergo 1.0 Ultrafast'),
]);

export function opengatewayProvider() {
  return createProvider({
    id: OPENGATEWAY_PROVIDER,
    name: 'OpenGateway',
    baseUrl: OPENGATEWAY_BASE_URL,
    auth: { apiKey: envApiKeyAuth('OpenGateway API key', ['OPENGATEWAY_API_KEY']) },
    models: OPENGATEWAY_MODELS,
    api: openAICompletionsApi(),
  });
}
