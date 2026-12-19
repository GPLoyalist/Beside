import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { KeychainVault } from '../src/auth/vault.mjs';

// Only for records created by opted-in tests inside their own mkdtemp roots.
export async function cleanupNativeRecord(lock, account) {
  const path = realpathSync(lock), root = dirname(path);
  if (process.env.BESIDE_NATIVE_VAULT_TEST !== '1' || dirname(root) !== realpathSync(tmpdir()) ||
      !/^[0-9a-f-]{36}$/.test(account)) throw new Error('Invalid native test record');
  const test = /^beside-(vault|connections)-test-[a-zA-Z0-9]{6}$/.exec(basename(root))?.[1];
  if (process.platform !== 'darwin' || !test ||
      basename(path) !== (test === 'vault' ? 'manager.lock' : 'connections.lock')) throw new Error('Invalid test record path');
  // Keep the native lock while checking the account, synthetic payload and removal.
  const helperPath = fileURLToPath(new URL('../.local/runtime/beside-credential-vault', import.meta.url));
  const vault = new KeychainVault({ helperPath, lockPath: path });
  try {
    if (await vault.init() !== account) throw new Error('Test account mismatch');
    const record = await vault.load();
    const owned = test === 'vault'
      ? ['synthetic-native-one', 'synthetic-native-two'].includes(record?.token)
      : record?.keys?.openai === 'SYNTHETIC_TEST_KEY' && Object.keys(record.keys).length === 1;
    if (!owned) throw new Error('Unexpected test record');
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', 'dev.beside.auth.v1',
      '-a', account, '-l', 'Beside authentication'], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 10000 });
    if (await vault.load() !== null) throw new Error('Test record still present');
  } finally { await vault.close(); }
}
