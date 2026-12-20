'use strict';
// Live settings on Orca (PLAN-30 S15; research 20 §4, 22 H1/H4, 25 Q5). `settings.get` is a host
// call, so the worker caches every setting at activate and refreshes one key per
// `settings.onDidChange`. That event carries only `{ key }` and ALSO fires for the worker's own
// `settings.set` (25 Q5): set() applies its change locally, and an event whose value equals the
// cache is that echo, never a second user edit.
// presenceToken is not a setting: it lives in `secrets` when Orca has the OS keyring, else in
// memory for this worker's life only — never in plain `storage` (D-142).
const { guard } = require('./guard');
const { SETTING_SPEC } = require('../../src/settings-spec');

const TOKEN = 'presenceToken';
const DEFAULTS = {
  ...Object.fromEntries(Object.entries(SETTING_SPEC).map(([k, s]) => [k, s.def])),
  presenceUrl: '', presenceName: '', updateMode: 'auto',
};

function createSettings({ orca, log = console.error }) {
  let cache = {}, token = '', keyring = false;
  const listeners = [];
  const emit = (key) => { for (const fn of listeners) guard(fn, 'settings.change', log)(key); };

  async function changed(e) {
    const key = e && e.key;
    if (!key) return;
    const v = await orca.settings.get(key);
    if (Object.is(v, cache[key])) return; // our own set() echoing back, or no real change
    cache[key] = v;
    emit(key);
  }

  async function load() {
    cache = (await orca.settings.get()) || {};
    orca.settings.onDidChange(guard(changed, 'settings.onDidChange', log));
    const prot = await orca.host.call('secrets.protection', {}).catch(() => null);
    keyring = !!prot && prot.status === 'os-keyring';
    token = keyring ? (await orca.secrets.get(TOKEN).catch(() => null)) || '' : '';
  }

  const get = (key) => cache[key] ?? DEFAULTS[key];

  async function set(key, value) {
    cache[key] = value;
    await orca.settings.set(key, value);
    emit(key);
  }

  // Memory first, so a keyring write that fails still leaves presence working until a restart.
  async function setToken(value) {
    token = String(value || '');
    emit(TOKEN);
    if (keyring) await (token ? orca.secrets.set(TOKEN, token) : orca.secrets.delete(TOKEN));
  }

  const needsToken = () => !!get('presenceUrl') && !token;
  const tokenWhy = () => (keyring
    ? 'Presence needs its token. Enter it once — Orca keeps it in your OS keyring.'
    : 'Presence needs its token. Orca has no OS keyring on this machine, so Plan Runner keeps the ' +
      'token in memory only and asks again after Orca restarts — it is never written to plain storage.');

  return {
    load, get, set, setToken, needsToken, tokenWhy,
    token: () => token, keyring: () => keyring, onChange: (fn) => { listeners.push(fn); },
  };
}

module.exports = { createSettings, DEFAULTS, TOKEN };
