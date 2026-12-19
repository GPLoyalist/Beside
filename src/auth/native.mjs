import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { OAuthClient } from './oauth.mjs';
import { AuthManager } from './manager.mjs';
import { KeychainVault } from './vault.mjs';

export async function createNativeAuthentication({ directory, helperPath }) {
  const root = join(directory, 'auth');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const vault = new KeychainVault({
    helperPath,
    lockPath: join(root, 'vault.lock'),
  });
  const connectionVault = new KeychainVault({ helperPath, lockPath: join(root, 'connections.lock') });
  const auth = new AuthManager({ vault, oauth: new OAuthClient() });
  try {
    await auth.init();
    return { auth, connectionVault, openAuthorizationUrl: url => vault.openAuthorizationUrl(url) };
  } catch {
    await auth.close().catch(() => {});
    // The API-key conversation runtime remains usable; OAuth stays unavailable.
    // Never replace a denied/unavailable Keychain with memory or a plaintext file.
    return { auth: null, connectionVault, openAuthorizationUrl: null };
  }
}
