import { randomUUID } from 'node:crypto';
import { THINKING_LEVELS, menuLevels } from './panel/thinking-levels.mjs';

export const LOCAL_PROVIDER = 'beside-local';
const invalid = message => Object.assign(new Error(message), { code: "connection_invalid" });
const unavailable = () => Object.assign(new Error('Secure connection storage unavailable'), { code: 'storage_unavailable' });
export function validateEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f\\]/u.test(value)) throw invalid('Invalid endpoint');
  let url; try { url = new URL(value); } catch { throw invalid('Invalid endpoint'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid('Invalid endpoint');
  return url.href.replace(/\/$/, '');
}
function validKey(key) { return typeof key === 'string' && key.length <= 8192 && !/[\r\n\u0000]/.test(key); }
// Optional capabilities belong to the individual endpoint and model. Legacy
// records without options stay valid. Missing limits are not provider claims.
function localOptions(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['contextWindow', 'maxTokens', 'images', 'tools', 'effort', 'cost'].includes(key))) {
    throw invalid('Invalid model options');
  }
  const { contextWindow, maxTokens, images, tools, effort, cost } = value;
  for (const limit of [contextWindow, maxTokens]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000000)) throw invalid('Invalid token limit');
  }
  if (maxTokens > contextWindow) throw invalid('Output exceeds context');
  for (const flag of [images, tools]) if (flag !== undefined && typeof flag !== 'boolean') throw invalid('Invalid capability');
  if (effort !== undefined && (!Array.isArray(effort) || effort.length > THINKING_LEVELS.length ||
      new Set(effort).size !== effort.length || effort.some(level => !menuLevels(THINKING_LEVELS).includes(level)))) throw invalid('Invalid reasoning levels');
  if (cost !== undefined && (!cost || typeof cost !== 'object' || Object.keys(cost).length !== 2 ||
      ![cost.input, cost.output].every(rate => Number.isFinite(rate) && rate >= 0 && rate <= 100000000))) throw invalid('Invalid token price');
  return structuredClone(value);
}

function validateLocal(input) {
  if (!input || typeof input.modelId !== 'string' || !input.modelId.trim() || input.modelId.length > 256 || /[\u0000-\u001f\u007f]/.test(input.modelId) || !validKey(input.key ?? '')) throw invalid('Invalid local model');
  return { baseUrl: validateEndpoint(input.baseUrl), modelId: input.modelId.trim(), key: (input.key ?? '').trim(),
    ...(input.options !== undefined ? { options: localOptions(input.options) } : {}) };
}

// An independent root-bound Keychain record, never the ChatGPT OAuth record.
// Without secure storage there is no writable connection state.
export class Connections {
  constructor(vault = null) {
    this.vault = vault; this.state = { version: 1, keys: {}, local: [] }; this.available = Boolean(vault); this.queue = Promise.resolve();
    this.unsubscribe = vault?.subscribe(() => { this.available = false; this.state = { version: 1, keys: {}, local: [] }; });
  }
  async init() {
    if (!this.vault) return;
    try {
      const saved = await this.vault.load();
      if (saved !== null) {
        if (saved?.version !== 1 || !saved.keys || typeof saved.keys !== 'object' || Array.isArray(saved.keys) || !Array.isArray(saved.local) || saved.local.length > 64 || Object.keys(saved.keys).length > 100 ||
          Object.entries(saved.keys).some(([provider, key]) => !/^[\w-]{1,100}$/.test(provider) || !validKey(key)) ||
          saved.local.some(item => !/^[0-9a-f-]{36}$/.test(item.id) || !validateLocal(item)) || new Set(saved.local.map(item => item.id)).size !== saved.local.length) throw unavailable();
        this.state = structuredClone(saved);
      }
    } catch { this.available = false; this.state = { version: 1, keys: {}, local: [] }; }
  }
  change(update, { deadline = Infinity } = {}) {
    const operation = this.queue.then(async () => {
      if (Date.now() >= deadline) throw Object.assign(new Error('Connection deadline'), { code: 'connection_deadline' });
      if (!this.available) throw Object.assign(unavailable(), { beforeWrite: true });
      const next = structuredClone(this.state), result = update(next);
      try { await this.vault.replace(next); } catch { this.available = false; this.state = { version: 1, keys: {}, local: [] }; throw unavailable(); }
      if (!this.available) throw unavailable();
      this.state = next; return result;
    });
    this.queue = operation.catch(() => {}); return operation;
  }
  setKey(provider, key, options) {
    if (!/^[\w-]{1,100}$/.test(provider) || ['__proto__', 'constructor', 'prototype'].includes(provider) || !validKey(key)) throw invalid('Invalid API key');
    return this.change(next => { if (key.trim()) next.keys[provider] = key.trim(); else delete next.keys[provider]; }, options);
  }
  addLocal(input, options) {
    const local = { id: randomUUID(), ...validateLocal(input) };
    return this.change(next => { if (next.local.length >= 64) throw Object.assign(new Error('Too many local models'), { code: 'connection_limit' }); next.local.push(local); return local.id; }, options);
  }
  configureLocal(id, input) {
    const options = localOptions(input);
    return this.change(next => {
      const item = next.local.find(row => row.id === id);
      if (!item) throw invalid('Unknown connection');
      // Existing conversations keep their identity, URL, model and secret.
      item.options = options;
    });
  }
  removeLocal(id, options) { return this.change(next => { next.local = next.local.filter(item => item.id !== id); }, options); }
  snapshot() {
    return { available: this.available, persistent: Boolean(this.vault) && this.vault.persistent !== false,
      local: this.state.local.map(({ key, ...item }) => ({ ...item, keyEntered: Boolean(key) })) };
  }
  async close() { await this.queue; this.unsubscribe?.(); await this.vault?.close(); this.state = { version: 1, keys: {}, local: [] }; }
}
