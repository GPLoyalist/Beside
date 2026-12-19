// Test entry for the isolated headless copy and pipe integration tests only.
// Relative paths also resolve from the copy's src/app-entry.mjs.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startService } from '../src/app-service.mjs';
import { ModelRuntime } from '../src/runtime.mjs';
import { AuthManager } from '../src/auth/manager.mjs';

const directory = process.env.BESIDE_DATA_DIR;
const VERIFY_MODEL = 'beside-verify-small';
function verificationFixture() {
  let fixture;
  try { fixture = JSON.parse(readFileSync(join(directory, 'verify-model.json'), 'utf8')); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  const url = new URL(fixture?.baseUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.search || url.hash || url.href !== fixture.baseUrl ||
      !Number.isSafeInteger(fixture.contextWindow) || fixture.contextWindow < 8000 || fixture.contextWindow > 64000) throw new Error('Invalid verification model');
  return fixture;
}
function verificationModel(runtime) {
  const fixture = verificationFixture();
  if (!fixture) return;
  const provider = runtime.models.getProvider('groq'), models = provider.getModels();
  runtime.models.setProvider({ ...provider, getModels: () => [...models, { ...models[0], id: VERIFY_MODEL, name: VERIFY_MODEL, api: 'openai-completions',
    reasoning: false, input: ['text'], baseUrl: fixture.baseUrl, contextWindow: fixture.contextWindow, maxTokens: 1000 },
    // Same disposable verifier loopback origin, never registered normally.
    // Keep the small/text-only model as the unsupported-image control.
    { ...models[0], id: 'beside-verify-image', name: 'beside-verify-image', api: 'openai-completions',
      reasoning: false, input: ['text', 'image'], baseUrl: fixture.baseUrl, contextWindow: 64000, maxTokens: 1000 },
    ...['beside-verify-m3-a', 'beside-verify-m3-b'].map(id => ({ ...models[0], id, name: id, api: 'openai-completions',
      reasoning: true, input: ['text'], baseUrl: fixture.baseUrl, contextWindow: 64000, maxTokens: 1000 }))] });
}
// Only the verifier imports this module. Explicit memory vault + synthetic OAuth: never
// fall through to OAuthClient, native credentials, an OS opener or remote fetch.
async function verificationAuthentication() {
  const fixture = verificationFixture();
  if (fixture?.auth !== true) return { auth: null, openAuthorizationUrl: null };
  const request = async (operation, signal) => {
    if (!/^(?:start|open|catalog|revoke|result\/[1-9][0-9]{0,2})$/.test(operation)) throw new Error('Invalid verification operation');
    const response = await fetch(new URL('/verify-auth/' + operation, fixture.baseUrl), {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(3000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error('Verification authentication unavailable');
    return response.json();
  };
  let saved = null;
  const vault = { async init() {}, async load() { return saved; },
    async replace(value) { saved = structuredClone(value); }, subscribe() { return () => {}; },
    async close() { saved = null; } };
  const oauth = {
    async startLogin({ hostId, profile, signal, onRegistration }) {
      const { sequence } = await request('start', signal);
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 999) throw new Error('Invalid verification sequence');
      const clientId = profile?.clientId ?? 'verify-client-' + sequence;
      await onRegistration({ clientId });
      const controller = new AbortController(), combined = AbortSignal.any([signal, controller.signal]);
      const result = (async () => {
        for (let attempt = 0; attempt < 600; attempt++) {
          const answer = await request('result/' + sequence, combined);
          if (answer.complete === true) return {
            issuer: 'https://auth.openai.com', subject: profile?.subject ?? 'verify-subject-' + sequence,
            clientId, hostId, displayName: 'Verifier account ' + sequence,
            idToken: randomUUID(), accessToken: randomUUID(), refreshToken: randomUUID(),
            expiresAt: Date.now() + 3600000, scopes: ['chatgpt.tokens.use.direct'],
          };
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Verification authentication not completed');
      })();
      result.catch(() => {});
      return { authorizationUrl: 'https://auth.openai.com/api/accounts/authorize', result, cancel() { controller.abort(); } };
    },
    async revoke(_record, { signal }) { await request('revoke', signal); /* undefined: unconfirmed, like OAuthClient */ },
    async refresh() { throw new Error('Verification token refresh is outside this fixture'); },
  };
  const auth = new AuthManager({ vault, oauth });
  await auth.init();
  return { auth, openAuthorizationUrl: async url => {
    if (url !== 'https://auth.openai.com/api/accounts/authorize') throw new Error('Invalid verification authorization URL');
    await request('open'); // Count only; never pass the URL or tokens to the fixture.
  }, chatgptFetch: async (url, init) => {
    if (url !== 'https://api.openai.com/v1/models' || init?.method !== 'GET') throw new Error('Verification inference is disabled');
    await request('catalog', init.signal); // Do not forward the Authorization header.
    return Response.json({ models: [{ slug: 'verify-account-model', display_name: 'Verifier account model',
      visibility: 'list', input_modalities: ['text'], supported_reasoning_levels: [{ effort: 'none' }] }] });
  } };
}

await startService(async ({ browser }) => {
  const { auth, openAuthorizationUrl, chatgptFetch } = await verificationAuthentication();
  const connectionVault = { persistent: false, subscribe: () => () => {}, load: () => null, replace() {}, close() {} };
  const runtime = new ModelRuntime({ browser, connectionVault, auth, chatgptFetch });
  verificationModel(runtime);
  return { runtime, openAuthorizationUrl };
});
