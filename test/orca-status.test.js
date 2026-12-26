// P30-S17: orca/lib/status.js + notify.js, and projects.js's `running` marker (D-141).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { statusItem, createStatus } = require('../orca/lib/status.js');
const { createNotify } = require('../orca/lib/notify.js');
const { createProjects } = require('../orca/lib/projects.js');
const { createState, key } = require('../orca/lib/state.js');

const A = 'C:\\work\\alpha', B = 'C:\\work\\beta';
const tick = () => new Promise((r) => setImmediate(r));

function rig(stored = {}) {
  const store = new Map(Object.entries(stored));
  const storage = { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); } };
  const handlers = {};
  const orca = {
    storage,
    host: { call: async () => ({ workspaces: [{ id: 'w-a', path: A }, { id: 'w-b', path: B }] }) },
    events: { on: (ev, fn) => { handlers[ev] = fn; } },
  };
  const posts = [], shown = [], bars = [], runners = [];
  const notify = createNotify({ show: (n) => shown.push(n) });
  const bar = createStatus({ update: (item) => bars.push(item) });
  const projects = createProjects({
    orca, notify, post: (item) => posts.push(item),
    state: createState({ storage, log: () => {} }),
    onStatus: (rec, others) => bar.show(rec, others),
    isMasterPlan: () => true,
    usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({}) }),
    makeRunner: (project) => { const r = Object.assign(new EventEmitter(), { project, abort() {} }); runners.push(r); return r; },
    makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }),
    pendingFor: () => [],
    log: () => {},
  });
  const focus = (id) => handlers['workspace.changed']({ context: { workspaceId: id } });
  return { projects, store, posts, shown, bars, runners, focus };
}

test('status item: off, on, running with +N, needs-you — always id `status`, within the limits', () => {
  const rec = (enabled, extra = {}) => ({ state: { enabled }, step: null, status: null, ...extra });
  assert.deepStrictEqual(statusItem(null), { id: 'status', text: 'Plan Runner', icon: 'rocket', tone: 'neutral',
    tooltip: 'Open a master-plan project folder' });
  assert.strictEqual(statusItem(rec(false)).text, 'Plan Runner: Off');
  assert.strictEqual(statusItem(rec(true)).tone, 'accent');
  const run = statusItem(rec(true, { step: 'P01-S02', status: { state: 'running', detail: 'Running P01-S02' } }), 2);
  assert.deepStrictEqual([run.text, run.icon, run.tone, run.tooltip], ['Plan Runner: On — P01-S02 +2', 'activity', 'success', 'Running P01-S02']);
  const ny = statusItem(rec(true, { step: 'P01-S02', status: { state: 'needs-you', step: 'P01-S02' } }));
  assert.deepStrictEqual([ny.icon, ny.tone], ['warning', 'warning']);
  assert.ok(statusItem(rec(true, { step: 'x'.repeat(200) }), 9).text.length <= 64);
});

test('notifications: titled per project, deduped per transition, re-armed by running', () => {
  const shown = [];
  const n = createNotify({ show: (x) => shown.push(x) });
  const r = new EventEmitter();
  const rec = { path: A, name: 'alpha' };
  n.wire(rec, r, (ev, fn) => r.on(ev, fn));
  r.emit('status', { state: 'needs-you', step: 'S1', detail: 'S1: waiting on you' });
  r.emit('status', { state: 'needs-you', step: 'S1', detail: 'S1: waiting on you' });
  assert.deepStrictEqual(shown, [{ title: 'Plan Runner — alpha', body: 'Plan Runner: S1: waiting on you' }]);
  r.emit('status', { state: 'running', step: 'S1' });
  r.emit('status', { state: 'needs-you', step: 'S1' });
  r.emit('done', { state: 'done', detail: 'PLAN COMPLETE' });
  assert.deepStrictEqual(shown.slice(1).map((x) => x.body), ['Plan Runner: S1 needs you', 'Plan Runner: PLAN COMPLETE']);
});

test('`running` brackets a step; an unfocused run counts as +N; freeze keeps the marker for the next activate', async () => {
  const r = rig();
  await r.projects.attach();
  await r.focus('w-a');
  r.projects.setEnabled(B, true);
  const run = r.projects.runnerFor(B);
  run.emit('status', { state: 'running', step: 'P01-S02' });
  run.emit('step-started', { step: 'P01-S02' });
  await tick();
  assert.strictEqual(r.store.get(key(B, 'running')), 'P01-S02');
  assert.match(r.bars.at(-1).text, / \+1$/);
  run.emit('step-done', { from: 'P01-S02', to: 'P01-S03' });
  await tick();
  assert.strictEqual(r.store.get(key(B, 'running')), false);
  run.emit('step-started', { step: 'P01-S03' });
  r.projects.freeze();                            // deactivate: the dying turn must not clear it
  run.emit('done', { state: 'error', detail: 'killed' });
  await tick();
  assert.strictEqual(r.store.get(key(B, 'running')), 'P01-S03');
  assert.strictEqual(r.shown.length, 0);           // and no "run errored" from the kill
});

test('D-141: a marker with no update:resume note → needs-you "restarted mid-step", never a silent retry', async () => {
  const r = rig({ [key(A, 'enabled')]: true, [key(A, 'running')]: 'P01-S02' });
  await r.projects.attach();
  await r.focus('w-a');
  await tick();
  const st = r.projects.record(A).status;
  assert.strictEqual(st.state, 'needs-you');
  assert.match(st.detail, /^P01-S02: the worker restarted mid-step/);
  // Hydrated before anything had focus → it waits in the replay buffer for the panel's `ready`.
  const items = r.projects.record(A).replay.items();
  assert.ok(items.some((p) => p.kind === 'status' && p.state === 'needs-you' && p.step === 'P01-S02'));
  assert.deepStrictEqual(r.shown.map((n) => n.title), ['Plan Runner — alpha']);
  assert.strictEqual(r.runners.length, 0);         // no runner made → nothing restarted the step
  assert.strictEqual(r.store.get(key(A, 'running')), false); // said once, not on every restart
  assert.deepStrictEqual([r.bars.at(-1).icon, r.bars.at(-1).tone], ['warning', 'warning']);
});

test('a marker the update note lists is left for S21 to resume — no needs-you', async () => {
  const r = rig({ [key(A, 'running')]: 'P01-S02',
    'update:resume': { v: 1, from: '0.7.0', to: '0.7.1', at: 1, resume: [{ path: A, engine: 'claude' }] } });
  await r.projects.attach();
  assert.strictEqual(r.projects.record(A).status, null);
  assert.strictEqual(r.shown.length, 0);
  assert.strictEqual(r.store.get(key(A, 'running')), 'P01-S02');
});
