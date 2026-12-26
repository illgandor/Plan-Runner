// P30-S15: orca/lib/settings.js (live settings, the token) and orca/lib/state.js (ws:<path>:<field>).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createSettings } = require('../orca/lib/settings.js');
const { createState, key } = require('../orca/lib/state.js');
const { createProjects } = require('../orca/lib/projects.js');
const { fakeOrca, tick } = require('./helpers/fake-orca.js');

async function loaded(opts) {
  const orca = fakeOrca(opts);
  const settings = createSettings({ orca, log: () => {} });
  await settings.load();
  const changes = [];
  settings.onChange((k) => changes.push(k));
  return { orca, settings, changes };
}

test('settings are cached at load and fall back to the declared defaults', async () => {
  const { settings } = await loaded({ settings: { maxTurns: 7 } });
  assert.strictEqual(settings.get('maxTurns'), 7);
  assert.strictEqual(settings.get('pauseThresholdPct'), 90);
  assert.strictEqual(settings.get('presenceUrl'), '');
});

test('our own settings.set applies once; its onDidChange echo is ignored', async () => {
  const { orca, settings, changes } = await loaded();
  await settings.set('maxTurns', 12);
  await tick();
  assert.deepStrictEqual(changes, ['maxTurns']);
  assert.deepStrictEqual(orca.settingWrites, [['maxTurns', 12]]);
});

test('an edit from Orca\'s Settings refreshes the cache and applies once', async () => {
  const { orca, settings, changes } = await loaded();
  orca.external('stallNotifySeconds', 300);
  await tick();
  assert.strictEqual(settings.get('stallNotifySeconds'), 300);
  assert.deepStrictEqual(changes, ['stallNotifySeconds']);
});

test('the token goes to secrets with a keyring, and to memory only without one', async () => {
  const k = await loaded({ protection: 'os-keyring' });
  await k.settings.setToken('abc');
  assert.strictEqual(k.orca.secretStore.get('presenceToken'), 'abc');

  const u = await loaded({ protection: 'unavailable', settings: { presenceUrl: 'http://pi:8787' } });
  assert.strictEqual(u.settings.needsToken(), true);
  await u.settings.setToken('abc');
  assert.strictEqual(u.settings.token(), 'abc');
  assert.strictEqual(u.settings.needsToken(), false);
  assert.strictEqual(u.orca.secretStore.size, 0);
  assert.deepStrictEqual(u.orca.storageWrites, []); // never plain storage (D-142)
  assert.deepStrictEqual(u.changes, ['presenceToken']);
});

test('state fields write through as ws:<path>:<field> and load back', async () => {
  const orca = fakeOrca();
  const state = createState({ storage: orca.storage, log: () => {} });
  const s = await state.load('C:\\work\\a');
  assert.deepStrictEqual({ ...s }, { enabled: false, engine: 'claude', model: '(default)', effort: '(default)',
    mode: 'auto', running: false });
  s.engine = 'codex'; s.enabled = true; s.mode = 'auto'; // the last is unchanged → no write
  await tick();
  assert.deepStrictEqual(orca.storageWrites, [[key('C:\\work\\a', 'engine'), 'codex'], [key('C:\\work\\a', 'enabled'), true]]);
  assert.strictEqual(key('C:\\work\\a', 'engine'), 'ws:C:\\work\\a:engine');
  const again = await createState({ storage: orca.storage }).load('C:\\work\\a');
  assert.strictEqual(again.engine, 'codex');
  assert.strictEqual(again.enabled, true);
});

test('projects hydrate stored state, read settings into the run, and restart presence on a presence edit', async () => {
  const A = 'C:\\work\\alpha';
  const orca = fakeOrca({ settings: { maxTurns: 9, finalizeQuietSeconds: 5 } });
  orca.store.set(key(A, 'enabled'), true);
  orca.store.set(key(A, 'engine'), 'codex');
  orca.host.call = async (m) => (m === 'workspace.list' ? { workspaces: [{ id: 'w-a', path: A }] } : { ok: true });
  orca.events = { on() {} };
  const settings = createSettings({ orca, log: () => {} });
  await settings.load();
  const loops = [];
  const projects = createProjects({ orca, post() {}, settings, state: createState({ storage: orca.storage }),
    isMasterPlan: () => true, readPointer: () => '', pendingFor: () => [],
    usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({}) }),
    makeRunner: (project) => Object.assign(new EventEmitter(), { project }),
    makePresence: () => { const l = { stopped: false, setUsage() {}, setRefused() {}, update() {}, stop() { l.stopped = true; } }; loops.push(l); return l; },
    log: () => {} });
  await projects.attach();
  const rec = projects.record(A);
  assert.strictEqual(rec.state.engine, 'codex');
  assert.strictEqual(loops.length, 1); // enabled came back → its presence loop did too
  const r = projects.runnerFor(A);
  assert.strictEqual(r.project.maxTurns, 9);
  assert.strictEqual(r.finalizeMs, 5000);
  await settings.set('finalizeQuietSeconds', 0);
  projects.applySetting('finalizeQuietSeconds');
  assert.strictEqual(r.finalizeMs, 0);
  projects.applySetting('presenceUrl');
  assert.strictEqual(loops[0].stopped, true);
  assert.strictEqual(loops.length, 2);
});
