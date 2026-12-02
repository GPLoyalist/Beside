import test from "node:test";
import assert from "node:assert/strict";
import { Connections } from "../src/connections.mjs";
import { createWriteFixture, cli } from "./control-ai-write-fixture.mjs";
import { createAiReadAdapter } from "../src/control/ai-read.mjs";
import { schema, validate } from "../src/control/registry.mjs";

test("GUI connections map to fresh CLI JSON/text and model UUIDs without secrets or vault reads", async t => {
  const f = await createWriteFixture(t);
  const calls = { load: 0, replace: 0 };
  const connections = new Connections({ subscribe() { return () => {}; }, load() { calls.load++; }, async replace() { calls.replace++; } });
  f.runtime.connections = connections;
  const catalog = f.runtime.catalog;
  f.runtime.catalog = () => [...catalog(), ...connections.snapshot().local.map(x => ({
    provider: "beside-local", id: x.id, name: x.modelId, thinkingLevels: [], images: false
  }))];
  const query = async (json = true) => {
    const row = await cli(["connections", "list"], { directory: f.directory, json });
    assert.equal(row.code, 0, row.stdout + row.stderr);
    if (json) assert.equal(validate(schema("connections.list").cli.stdout, row.json), null);
    return row;
  };
  assert.deepEqual((await query()).json.result.local, []);
  const endpoint = "http://127.0.0.1/" + "한".repeat(300);
  for (const [baseUrl, modelId, key] of [[endpoint, "long", "SYNTHETIC_CONNECTION_SECRET"], ["http://localhost/v1", "keyless", ""]]) {
    const saved = await f.gui("/api/connections", { method: "POST", body: JSON.stringify({ baseUrl, modelId, key }) });
    assert.equal(saved.status, 200);
  }
  const before = { ...calls };
  const snapshot = await (await f.gui("/api/connections")).json();
  const result = (await query()).json.result;
  assert.deepEqual(result.local, snapshot.local);
  assert.ok(result.local[0].baseUrl.length > 2048);
  assert.equal(result.local[0].baseUrl, new URL(endpoint).href);
  assert.deepEqual(result.local.map(x => x.keyEntered), [true, false]);
  const text = (await query(false)).stdout;
  assert.ok(text.includes(result.local[0].baseUrl));
  assert.ok(!JSON.stringify(result).includes("SYNTHETIC_CONNECTION_SECRET"));
  assert.ok(!text.includes("SYNTHETIC_CONNECTION_SECRET"));
  const models = await cli(["models", "list"], { directory: f.directory });
  assert.deepEqual(models.json.result.items.filter(x => x.provider === "beside-local").map(x => x.id), result.local.map(x => x.id));
  assert.deepEqual(calls, before);
  await f.gui("/api/connections", { method: "POST", body: JSON.stringify({ remove: result.local[0].id }) });
  assert.deepEqual((await query()).json.result.local, [result.local[1]]);
  connections.available = false; connections.state.local = [];
  assert.equal((await query()).json.result.available, false);
  assert.match((await query(false)).stdout, /사용 불가/);
  assert.equal(calls.load, 0);
  assert.equal(f.calls.create, 0);
});

test("empty, unavailable and nonpersistent snapshots remain distinct; projection and response cap are strict", async () => {
  let snapshot = { available: true, persistent: false, local: [], secret: "DO_NOT_COPY" };
  const dispatch = createAiReadAdapter(() => ({ state: "ready", read: { state: () => "ready", connections: () => snapshot } }));
  assert.deepEqual(await dispatch("connections.list"), { source: "memory", freshness: "unverified", available: true, persistent: false, local: [] });
  snapshot = { available: false, persistent: true, local: [] };
  assert.equal((await dispatch("connections.list")).available, false);
  snapshot = { available: true, persistent: true, local: Array.from({ length: 64 }, (_, i) => ({
    id: "11111111-1111-4111-8111-111111111111", baseUrl: "https://localhost/" + "a".repeat(7000), modelId: "m", keyEntered: false, key: "DO_NOT_COPY"
  })) };
  await assert.rejects(dispatch("connections.list"), e => e.details?.reason === "read_limit");
  await assert.rejects(dispatch("connections.list", { extra: true }), { code: "invalid_params" });
});
