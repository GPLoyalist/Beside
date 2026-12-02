// Private pipe entry point for the packaged browser. No shell or key-file loader.
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConversationServer } from './server.mjs';
import { createNativeAuthentication } from './auth/native.mjs';
import { AuthManager } from './auth/manager.mjs';
import { randomUUID } from 'node:crypto';
import { ModelRuntime } from './runtime.mjs';
import { BrowserBridge } from './browser-bridge.mjs';
import { locationDigest, startControlBroker, profileIdentity } from './control/broker.mjs';
import { LAUNCH_ID } from './control/protocol.mjs';
import { browserControl } from './control/browser.mjs';
import { createAiReadAdapter } from './control/ai-read.mjs';
import { createAiTaskAdapter } from './control/ai-task.mjs';
import { createAiWriteAdapter } from './control/ai-write.mjs';
import { settingsControl } from './control/settings.mjs';
import { buildFingerprint } from './control/discovery.mjs';

const directory = process.env.BESIDE_DATA_DIR;
if (!directory || !isAbsolute(directory)) throw new Error('App data directory is required');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const parent = process.ppid;
let app, authentication, closing = false;
let startup;
const notify = value => process.stdout.write(JSON.stringify(value) + '\n');
const browser = new BrowserBridge(process.stdin, notify);
// External control (src/control/) starts beside the conversation service, not
// after it: a model, Keychain or account problem must not take away browser
// control, and control never needs a login or key. The parent reads pipe
// requests only after this service's first line, so control requests to the
// browser wait for it.
let pipeOpen = false;
const conversation = { state: 'starting' };
// The profile folder is the data directory's grandparent (<profile>/beside/sessions,
// Beside.sys.mjs); the installation is this payload. Both only as digests.
const control = startControlBroker({
  profile: { ...profileIdentity(process.env, directory), location: locationDigest('profile', join(directory, '..', '..')) },
  app: { version: /^[\w.+-]{1,64}$/.test(process.env.BESIDE_APP_VERSION || '') ? process.env.BESIDE_APP_VERSION : null,
    build: buildFingerprint(new URL('../build-info.json', import.meta.url)),
    installation: locationDigest('installation', fileURLToPath(new URL('..', import.meta.url))) },
  // The browser parent started this process; an `app start` launch passed its id through it.
  instance: { browserPid: parent > 1 ? parent : null, launchId: LAUNCH_ID.test(process.env.BESIDE_LAUNCH_ID || '') ? process.env.BESIDE_LAUNCH_ID : null },
  browser: { ...browserControl(browser, () => pipeOpen), settings: settingsControl(browser, () => pipeOpen) },
  aiRead: createAiReadAdapter(() => ({ state: closing ? 'stopping' : conversation.state, read: app?.read })),
  aiTask: createAiTaskAdapter(() => ({ state: closing ? 'stopping' : conversation.state, task: app?.task })),
  aiWrite: createAiWriteAdapter(() => ({ state: closing ? 'stopping' : conversation.state, write: app?.write })),
  health: () => conversation,
}).catch(() => null); // No usable control directory: the app runs without external control.
// The pipe is open (after the first line) or the conversation state changed:
// the broker publishes the app state and, once, asks the browser for window events.
const controlChanged = () => { void control.then(broker => broker?.changed()); };
async function close() {
  if (closing) return;
  closing = true;
  const broker = await control;
  broker?.stop();
  browser.close();
  clearInterval(parentWatch);
  // A browser quit while Keychain is initializing must also close the new service.
  await startup?.catch(() => {});
  try {
    if (app) await app.close();
    else { await authentication?.auth?.close(); await authentication?.connectionVault?.close(); }
  } catch { process.exitCode = 1; }
  await broker?.close().catch(() => {});
  process.stdin.destroy();
}
process.stdin.resume();
process.stdin.on('end', close);
process.stdin.on('error', close);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, close);
const parentWatch = setInterval(() => { if (process.ppid !== parent) void close(); }, 500);
parentWatch.unref();
// --verify-app only: the verifier's new profile can name a loopback test model
// with a small known context window (written by build/seed-panel-fixture.mjs),
// so the packaged panel's automatic compaction is checked without an account
// or a large paid request. Like any API model it needs a key entered in
// Settings. A normal launch never reads it.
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
    // Same disposable --verify-app loopback origin, never registered normally.
    // Keep the small/text-only model as the unsupported-image control.
    { ...models[0], id: 'beside-verify-image', name: 'beside-verify-image', api: 'openai-completions',
      reasoning: false, input: ['text', 'image'], baseUrl: fixture.baseUrl, contextWindow: 64000, maxTokens: 1000 },
    ...['beside-verify-m3-a', 'beside-verify-m3-b'].map(id => ({ ...models[0], id, name: id, api: 'openai-completions',
      reasoning: true, input: ['text'], baseUrl: fixture.baseUrl, contextWindow: 64000, maxTokens: 1000 }))] });
}
// Only called with --verify-app. Explicit memory vault + synthetic OAuth: never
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
startup = (async () => {
  const verification = process.argv.length === 3 && process.argv[2] === '--verify-app';
  if (process.argv.length > 2 && !verification) throw new Error('Unknown app entry argument');
  authentication = verification ? await verificationAuthentication()
    : await createNativeAuthentication({ directory,
      helperPath: fileURLToPath(new URL('../runtime/beside-credential-vault', import.meta.url)) });
  const runtime = new ModelRuntime({ auth: authentication.auth, connectionVault: authentication.connectionVault, browser,
    ...(verification && authentication.chatgptFetch ? { chatgptFetch: authentication.chatgptFetch } : {}) });
  if (verification) verificationModel(runtime);
  app = createConversationServer({ directory, runtime,
    taskWindow: (window, attachments) => browser.request('control-task-context', null, { window, ...attachments }),
    taskRelease: (owner, tabs) => browser.request('control-task-tabs-release', null, { owner, tabs }),
    openAuthorizationUrl: authentication.openAuthorizationUrl });
  const connection = await app.listen(0, '127.0.0.1');
  // This pipe belongs exclusively to the privileged browser parent. Do not log it.
  if (!closing) { notify({ type: 'ready', ...connection }); pipeOpen = true; conversation.state = 'ready'; controlChanged(); }
})();
try { await startup; }
catch {
  conversation.state = 'failed'; conversation.code = 'startup_failed';
  process.exitCode = 1;
  // With control up, the process stays for it until the browser closes the pipe.
  const broker = await control;
  if (broker && !closing) { notify({ type: 'failed', code: 'startup_failed', control: true }); pipeOpen = true; controlChanged(); }
  else { notify({ type: 'failed', code: 'startup_failed' }); void close(); }
}
