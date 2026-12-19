// The packaged browser always uses its own signed Keychain helper.
import { fileURLToPath } from 'node:url';
import { startService } from './app-service.mjs';
import { createNativeAuthentication } from './auth/native.mjs';
import { ModelRuntime } from './runtime.mjs';

await startService(async ({ directory, browser }) => {
  const { auth, connectionVault, openAuthorizationUrl } = await createNativeAuthentication({ directory,
    helperPath: fileURLToPath(new URL('../runtime/beside-credential-vault', import.meta.url)) });
  try {
    return { runtime: new ModelRuntime({ auth, connectionVault, browser }), openAuthorizationUrl };
  } catch (error) {
    await Promise.allSettled([auth?.close(), connectionVault.close()]);
    throw error;
  }
});
