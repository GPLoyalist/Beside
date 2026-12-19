// An isolated, explicit store for tests. A missing production vault rejects writes.
export function temporaryVault() {
  let saved = null;
  return { persistent: false, subscribe() { return () => {}; }, async load() { return structuredClone(saved); },
    async replace(value) { saved = structuredClone(value); }, async close() { saved = null; } };
}
