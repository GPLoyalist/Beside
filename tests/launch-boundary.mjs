// Loaded with `node --import` into every real CLI a synthetic test runs. The
// CLI reaches LaunchServices only through child_process.spawn('/usr/bin/open')
// (launch.mjs osLauncher); here that boundary is replaced before the CLI is
// loaded, so even a CLI whose own app/profile checks are broken (a regression,
// a mutant) cannot launch an app. This is test code only: nothing in the
// product reads it, and the product's launcher runs unchanged up to spawn().
//
// BESIDE_TEST_OPEN: absolute path of a stub program run instead of
// /usr/bin/open, with the same arguments. Without it the launch fails like a
// missing program. Any other child process is refused.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const LAUNCHER = '/usr/bin/open';
const MISSING = '/var/empty/beside-test-no-launcher';
const stub = process.env.BESIDE_TEST_OPEN;
const spawn = childProcess.spawn;

childProcess.spawn = (file, ...rest) => {
  if (file !== LAUNCHER) throw new Error(`synthetic test: no child process but the launcher (${String(file).slice(0, 80)})`);
  return spawn(typeof stub === 'string' && stub.startsWith('/') && stub !== LAUNCHER ? stub : MISSING, ...rest);
};
for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawnSync']) {
  childProcess[name] = () => { throw new Error(`synthetic test: child_process.${name} is not used by the CLI`); };
}
syncBuiltinESMExports();
