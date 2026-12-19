// Minimal stub env shared by worker/test/*.test.mjs — no network, no CF runtime.
// Mirrors what docs/loop-facts.md calls for: HUB_TOKEN, HUB_KV with get/put/list/delete,
// MACHINES with idFromName/get.

export function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    _store: store,
    async get(key, type) {
      const v = store.has(key) ? store.get(key) : null;
      if (v === null) return null;
      if (type === 'json') { try { return JSON.parse(v); } catch { return null; } }
      return v;
    },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
    async list({ prefix } = {}) {
      const keys = [...store.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys };
    },
  };
}

export function makeEnv(overrides = {}) {
  return {
    HUB_TOKEN: 'real-token-abc123',
    HUB_KV: makeKv(),
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
    MACHINES: {
      idFromName: (name) => ({ name }),
      get: () => ({ fetch: async () => new Response('{}', { status: 200 }) }),
    },
    ...overrides,
  };
}
