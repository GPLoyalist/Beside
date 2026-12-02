// A synthetic Beside instance in its own process, for tests/control-lifecycle.test.mjs:
// the real control broker, with a scripted browser parent whose quit behaves
// like one scenario of BesideControl.runQuit. A granted quit ends this
// process, so its service and "browser" pid (both this process) really go.
//
// argv[2]: JSON { directory, profile, scenario, launchId?, installation?, location? }
// stdin lines: yes / no (a person's answer to the open prompt), start (begin a held quit),
// started (the browser began it without reporting yet), report (it reports and runs).
// Scenarios: grant, prompt, refuse, crash (killed while asking), lost (the
// request reached the pipe, no answer), hold (accepted, started only on `start`).
// stdout: one line { instanceId } once the broker listens.
import { createInterface } from 'node:readline';
import { startControlBroker } from '../src/control/broker.mjs';
import { ControlError } from '../src/control/protocol.mjs';

const config = JSON.parse(process.argv[2]);
let listener = () => {}, broker = null, pending = null, started = new Set();
const step = (operation, name) => listener({ progress: { operation, step: name } });
const later = fn => setTimeout(fn, 20);

async function grant(operation) {
  step(operation, 'closing');
  step(operation, 'quitting');
  // The browser's shutdown: the broker stops, then this process ends.
  await new Promise(resolve => setTimeout(resolve, 50));
  broker.stop();
  await broker.close();
  process.exit(0);
}
function run(operation) {
  started.add(operation);
  step(operation, 'asking');
  const scenario = config.scenario;
  if (scenario === 'grant') later(() => grant(operation));
  // hold: once started (stdin `start`), it waits at a prompt like `prompt`.
  else if (scenario === 'prompt' || scenario === 'hold') { step(operation, 'prompt'); pending = operation; }
  else if (scenario === 'refuse') later(() => step(operation, 'refused'));
  else if (scenario === 'crash') later(() => process.kill(process.pid, 'SIGKILL'));
}

const browser = {
  state: () => 'ready',
  async identity() { return { profileName: 'fixture', version: '157.0.1' }; },
  async windows(_signal, received) { received?.(); return []; },
  async watch() {},
  onEvent(fn) { listener = fn; },
  async quit(operation) {
    // Written to the pipe, then the parent went away before answering.
    if (config.scenario === 'lost') throw Object.assign(new ControlError('browser_unavailable'), { sent: true });
    if (config.scenario === 'hold') { pending = operation; return { accepted: true }; }
    setImmediate(() => run(operation));
    return { accepted: true };
  },
  async cancelQuit(operation) {
    if (started.has(operation) || pending !== operation) return false;
    pending = null;
    return true;
  },
};

broker = await startControlBroker({ directory: config.directory, profile: { id: config.profile, idSource: 'profile', location: config.location ?? null },
  app: { version: '157.0.1', build: null, installation: config.installation ?? null },
  instance: { browserPid: process.pid, launchId: config.launchId ?? null }, browser });
broker.changed();
createInterface({ input: process.stdin }).on('line', line => {
  const operation = pending;
  if (line === 'start' && operation && !started.has(operation)) { pending = null; run(operation); }
  // The browser has begun a held quit but not reported it yet (`report` then runs it).
  if (line === 'started' && operation) started.add(operation);
  if (line === 'report' && operation && started.has(operation)) { pending = null; run(operation); }
  if (line === 'yes' && operation) { pending = null; grant(operation); }
  if (line === 'no' && operation) { pending = null; step(operation, 'declined'); }
});
process.stdout.write(JSON.stringify({ instanceId: broker.instanceId }) + '\n');
