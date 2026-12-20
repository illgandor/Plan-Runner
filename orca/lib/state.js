'use strict';
// Per-project state on Orca (PLAN-30 §5 "Storage keys"): `ws:<path>:<field>` in the plugin's own
// storage — what VS Code kept per window in workspaceState, kept here per project PATH, plus S17's
// `running` flag. Values are small (H3's 256 KiB cap is never near), so each field is its own key.
const FIELDS = { enabled: false, engine: 'claude', model: '(default)', effort: '(default)', mode: 'auto', running: false };
const key = (p, field) => `ws:${p}:${field}`;

function createState({ storage, log = console.error }) {
  // A state object whose six fields write through on assignment, so every existing `rec.state.x = v`
  // persists with no call-site change. Fire-and-forget: storage is a host call, and a failed write
  // must never stall a step — it costs only the next activate's memory of the pick.
  function wrap(p, values) {
    const raw = { ...FIELDS, ...values }, obj = {};
    for (const f of Object.keys(FIELDS)) {
      Object.defineProperty(obj, f, {
        enumerable: true,
        get: () => raw[f],
        set: (v) => {
          if (Object.is(raw[f], v)) return;
          raw[f] = v;
          Promise.resolve().then(() => storage.set(key(p, f), v))
            .catch((e) => log(`[plan-runner] storage.set ${f} failed:`, e));
        },
      });
    }
    return obj;
  }

  // The stored fields for `p` (unset → the default), as a write-through object.
  async function load(p) {
    const values = {};
    for (const f of Object.keys(FIELDS)) {
      const v = await storage.get(key(p, f));
      if (v != null) values[f] = v;
    }
    return wrap(p, values);
  }

  return { load, wrap };
}

module.exports = { createState, FIELDS, key };
