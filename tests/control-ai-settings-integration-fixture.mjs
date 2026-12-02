import { chmodSync, mkdtempSync, realpathSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { createConversationServer } from '../src/server.mjs';
import { createAiReadAdapter } from '../src/control/ai-read.mjs';
import { SessionStore } from '../src/store.mjs';
import { prefsFixture, settingsPipe } from './control-settings-fixture.mjs';
import { seedAiReadStore, mockRuntime } from './control-ai-read-fixture.mjs';
import { prepareDirectory, socketPath, writeRecord } from '../src/control/discovery.mjs';
import { FrameReader } from '../src/control/protocol.mjs';

export const workspace = () => mkdtempSync(join(realpathSync('/tmp'), 'worker-cli-c2-'));

// A second Unix socket forwards the real broker handshake and requests. Tests
// can lose only the CLI connection while leaving the broker/effect alive.
export async function cliTransport(t, record, directory) {
  prepareDirectory(directory);
  const peers = new Set(), fixture = { directory, requests: [], accepted: 0, holdHandshake: false };
  const server = createServer(client => {
    fixture.accepted++;
    const upstream = createConnection(record.socket), reader = new FrameReader();
    const pair = { client, upstream }; peers.add(pair);
    const close = () => { peers.delete(pair); client.destroy(); upstream.destroy(); };
    client.on('error', close); upstream.on('error', close);
    client.on('close', close); upstream.on('close', close);
    client.on('data', chunk => {
      for (const frame of reader.push(chunk.toString())) if (frame.type === 'request') fixture.requests.push(frame);
      upstream.write(chunk);
    });
    upstream.on('data', chunk => { if (!fixture.holdHandshake) client.write(chunk); });
  });
  const socket = socketPath(directory, record.instanceId);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  chmodSync(socket, 0o600);
  writeRecord(directory, { ...record, socket });
  fixture.drop = () => { for (const pair of peers) pair.client.destroy(new Error('SYNTHETIC_RAW_TRANSPORT_SECRET\n\x1b[2J')); };
  fixture.close = async () => {
    fixture.drop();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  t.after(() => fixture.close());
  return fixture;
}

// The production readers over a synthetic store/runtime and parent pref service.
export async function integrationFixture(t, { oversize = false } = {}) {
  const directory = workspace(), mock = mockRuntime(), rows = seedAiReadStore(join(directory, 'sessions'));
  if (oversize) {
    const store = new SessionStore(join(directory, 'sessions'));
    try {
      rows.oversize = store.create({ provider: 'openai', id: 'synthetic' }, '한도 검사');
      store.append(rows.oversize.id, { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }] });
    } finally { store.close(); }
  }
  const app = createConversationServer({ directory: join(directory, 'sessions'), runtime: mock.runtime });
  const prefs = prefsFixture(), pipe = settingsPipe(prefs);
  t.after(async () => { pipe.close(); mock.finish(); await app.close(); });
  const connection = await app.listen(0, '127.0.0.1');
  const state = { value: 'ready' };
  const aiRead = createAiReadAdapter(() => ({ state: state.value, read: app.read }));
  return { directory, mock, rows, app, connection, state, aiRead, prefs, pipe };
}
