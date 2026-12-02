// Another process around a launch record, for tests/control-lifecycle.test.mjs.
// It never launches anything: startApp is given a launcher that only writes
// the launch id it was asked with to `log`.
//
// argv[2]: JSON { mode, path?, directory?, app?, log?, timeoutMs? }
// - hold: creates `path` exclusively (0600) and keeps it open without writing,
//   like a writer between creating and writing its record. stdin `write <text>`
//   writes text to it. stdout: `held` once created.
// - start: startApp of `app` (default profile) in `directory` once stdin says
//   `go`. stdout: `ready`, then one JSON line with its result or error code.
import { appendFileSync, constants, openSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { startApp } from '../src/control/launch.mjs';

const config = JSON.parse(process.argv[2]);
const lines = createInterface({ input: process.stdin });

if (config.mode === 'hold') {
  const fd = openSync(config.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  process.stdout.write('held\n');
  lines.on('line', line => { if (line.startsWith('write ')) { writeSync(fd, line.slice(6)); process.stdout.write('written\n'); } });
} else if (config.mode === 'start') {
  lines.once('line', async () => {
    const signal = AbortSignal.timeout(config.timeoutMs ?? 20000);
    const open = async args => { appendFileSync(config.log, args[args.indexOf('--env') + 1].split('=')[1] + '\n'); };
    try {
      const result = await startApp({ app: config.app, profile: { kind: 'default' }, directory: config.directory, open, signal });
      process.stdout.write(JSON.stringify({ outcome: result.outcome, startedBy: result.startedBy, launchId: result.launchId, instanceId: result.instances[0].instance.id }) + '\n');
    } catch (error) { process.stdout.write(JSON.stringify({ error: error?.code ?? error?.name ?? 'error' }) + '\n'); }
    process.exit(0);
  });
  process.stdout.write('ready\n');
}
