import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { OAuthClient } from './oauth.mjs';
import { AuthManager } from './manager.mjs';
import { KeychainVault } from './vault.mjs';

// Development defaults to the prepared helper. The app entry supplies its
// signed bundle resource; no external credentials or helper PATH lookup.
export async function createNativeAuthentication({ directory,
  helperPath = fileURLToPath(new URL('../../.local/runtime/beside-credential-vault', import.meta.url)) }) {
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
