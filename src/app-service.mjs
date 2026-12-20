// Private pipe entry point for the packaged browser. No shell or key-file loader.
import { mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConversationServer } from './server.mjs';
import { BrowserBridge } from './browser-bridge.mjs';
import { locationDigest, startControlBroker, profileIdentity } from './control/broker.mjs';
import { LAUNCH_ID } from './control/protocol.mjs';
import { browserControl } from './control/browser.mjs';
import { createAiReadAdapter } from './control/ai-read.mjs';
import { createAiTaskAdapter } from './control/ai-task.mjs';
import { createAiWriteAdapter } from './control/ai-write.mjs';
import { settingsControl } from './control/settings.mjs';
import { packagedBuild } from './control/discovery.mjs';

export async function startService(createRuntime) {
  const directory = process.env.BESIDE_DATA_DIR;
  if (!directory || !isAbsolute(directory)) throw new Error('App data directory is required');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = process.ppid;
  let app, serviceRuntime, closing = false;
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
  const { version, build } = packagedBuild();
  const engineVersion = process.env.BESIDE_APP_VERSION;
  const control = startControlBroker({
    profile: { ...profileIdentity(process.env, directory), location: locationDigest('profile', join(directory, '..', '..')) },
    app: { version: version ?? (/^[\w.+-]{1,64}$/.test(engineVersion || '') ? engineVersion : null), build,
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
      else await serviceRuntime?.close();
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
  startup = (async () => {
    if (process.argv.length > 2) throw new Error('Unknown app entry argument');
    const { runtime, openAuthorizationUrl } = await createRuntime({ directory, browser });
    serviceRuntime = runtime;
    app = createConversationServer({ directory, runtime,
      taskWindow: (window, attachments) => browser.request('control-task-context', null, { window, ...attachments }),
      taskRelease: (owner, tabs) => browser.request('control-task-tabs-release', null, { owner, tabs }),
      openAuthorizationUrl });
    const connection = await app.listen();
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
}
