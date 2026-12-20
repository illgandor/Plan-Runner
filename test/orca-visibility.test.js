// P30-S14: orca/lib/visibility.js — the panel heartbeat — and presence's cadence following it.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createVisibility, HIDE_MS } = require('../orca/lib/visibility.js');
const { createProjects } = require('../orca/lib/projects.js');
const { startPresence } = require('../src/presence.js');

// A fake clock: setTimer/clearTimer over a list, advance(ms) fires what came due.
function clock() {
  let now = 0;
  const timers = [];
  return {
    setTimer: (fn, ms) => { const t = { fn, at: now + ms, ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; },
    advance(ms) {
      now += ms;
      for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.fn(); }
    },
    live: () => timers.filter((t) => t.live),
  };
}

test('visible on a ping, hidden after 45 s of silence, back on the next ping', () => {
  const c = clock(), changes = [];
  const v = createVisibility({ onChange: (x) => changes.push(x), setTimer: c.setTimer, clearTimer: c.clearTimer });
  assert.strictEqual(HIDE_MS, 45000);
  assert.strictEqual(v.visible(), false, 'no page has pinged yet');
  v.ping();
  assert.strictEqual(v.visible(), true);
  for (let i = 0; i < 5; i++) { c.advance(20000); v.ping(); } // the shim's 20 s beat keeps it up
  assert.deepStrictEqual(changes, [true], 'a repeat ping is not a change');
  assert.strictEqual(c.live().length, 1, 'each ping re-arms the one hide timer');
  c.advance(44999);
  assert.strictEqual(v.visible(), true, 'still visible 1 ms short of 45 s');
  c.advance(1);
  assert.strictEqual(v.visible(), false);
  assert.deepStrictEqual(changes, [true, false]);
  v.ping();
  assert.deepStrictEqual(changes, [true, false, true]);
});

test("presence's cadence switches with the heartbeat, for every enabled project", async () => {
  const c = clock(), timers = clock(), beats = [];
  const A = 'C:\\work\\alpha', B = 'C:\\work\\beta';
  const runners = {};
  const projects = createProjects({
    orca: { host: { call: async () => ({ workspaces: [] }) }, events: { on() {} } },
    post: () => {},
    isMasterPlan: () => true,
    readPointer: () => '',
    usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => null }),
    makeRunner: (project) => (runners[project.path] = Object.assign(new EventEmitter(), { project, onUsageUpdate() {} })),
    // The REAL cadence loop, configured, on a fake interval and a recording client.
    makePresence: (rec) => startPresence({
      cwd: rec.path, ctx: { cfg: {}, project: rec.name, user: 'Tyler' },
      client: { heartbeat: (b) => { beats.push({ path: rec.path, ...b }); return Promise.resolve(true); },
        peers: () => Promise.resolve([]), reportUsage: () => Promise.resolve(true) },
      setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    }),
    log: () => {},
  });
  const v = createVisibility({ onChange: projects.setVisible, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const cadence = () => timers.live().map((t) => t.ms).sort();

  projects.setEnabled(A, true);
  projects.setEnabled(B, true);
  assert.deepStrictEqual(cadence(), [], 'no ping yet → hidden → no timer and no request (D-043)');
  assert.strictEqual(beats.length, 0);

  v.ping();
  assert.deepStrictEqual(cadence(), [300000, 300000], 'visible + idle → the 300 s beat on both loops');
  projects.runnerFor(A).emit('status', { state: 'running', step: 'P01-S01' });
  assert.deepStrictEqual(cadence(), [300000, 60000].sort(), 'a live run earns 60 s');
  assert.deepStrictEqual(beats.at(-1), { path: A, state: 'running', step: 'P01-S01', lane: null, claim: null });

  c.advance(HIDE_MS);
  assert.deepStrictEqual(cadence(), [], 'hidden → every loop goes dark, running or not');
  const n = beats.length;
  timers.advance(600000);
  assert.strictEqual(beats.length, n, 'nothing beats while hidden');

  v.ping();
  assert.deepStrictEqual(cadence(), [300000, 60000].sort(), 'the next ping brings both cadences back');
  runners[A].emit('done', {});
  assert.deepStrictEqual(cadence(), [300000, 300000], 'run over → back to idle');
  assert.strictEqual(beats.at(-1).state, 'idle');
});
