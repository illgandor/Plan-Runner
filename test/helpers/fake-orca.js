'use strict';
// A worker-side `orca` with in-memory storage, secrets and settings (P30-S15 tests). Shapes match
// Orca's worker helpers (plugin-worker-orca-api.ts): storage.get → value|null, settings.get() →
// the whole map, settings.onDidChange gets `{ key }` only and fires for the worker's own set too.
function fakeOrca({ protection = 'os-keyring', settings = {} } = {}) {
  const store = new Map(), secretStore = new Map(), values = { ...settings };
  const listeners = [], settingWrites = [], storageWrites = [];
  return {
    store, secretStore, values, settingWrites, storageWrites,
    // An edit from Orca's Settings UI: the value changes, then the event names the key.
    external(key, value) { values[key] = value; for (const fn of listeners) fn({ key }); },
    host: { call: async (m) => (m === 'secrets.protection' ? { status: protection } : { ok: true }) },
    storage: {
      get: async (k) => (store.has(k) ? store.get(k) : null),
      set: async (k, v) => { storageWrites.push([k, v]); store.set(k, v); },
    },
    secrets: {
      get: async (k) => (secretStore.has(k) ? secretStore.get(k) : null),
      set: async (k, v) => { if (protection !== 'os-keyring') throw new Error('secrets unavailable'); secretStore.set(k, v); },
      delete: async (k) => { secretStore.delete(k); },
    },
    settings: {
      get: async (k) => (k === undefined ? { ...values } : values[k]),
      set: async (k, v) => { settingWrites.push([k, v]); values[k] = v; for (const fn of listeners) fn({ key: k }); },
      onDidChange: (fn) => { listeners.push(fn); return { dispose() {} }; },
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

module.exports = { fakeOrca, tick };
