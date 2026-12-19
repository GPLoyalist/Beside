// Standalone service for scripts/dev.py and its isolated Firefox profile.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConversationServer } from '../src/server.mjs';
import { ModelRuntime } from '../src/runtime.mjs';

const directory = resolve(process.env.BESIDE_DATA_DIR || '.data');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const authentication = process.env.BESIDE_AUTH_MODE === 'disabled'
  ? { auth: null, openAuthorizationUrl: null }
  : await (await import('../src/auth/native.mjs')).createNativeAuthentication({ directory,
    helperPath: fileURLToPath(new URL('../.local/runtime/beside-credential-vault', import.meta.url)) });
const app = createConversationServer({ directory,
  runtime: new ModelRuntime({ auth: authentication.auth, connectionVault: authentication.connectionVault }), openAuthorizationUrl: authentication.openAuthorizationUrl });
const port = Number(process.env.BESIDE_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
const { origin, token } = await app.listen(port);
writeFileSync(process.env.BESIDE_CONNECTION_FILE || join(directory, 'connection.json'), JSON.stringify({ origin, token }), { mode: 0o600 });
console.log(`Beside conversation service listening at ${origin}`);
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (closing) return;
  closing = true;
  await app.close();
});
