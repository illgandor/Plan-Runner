// P30-S20: orca/lib/updater.js — the self-update state machine (research 24 §4 + 25 Q7) — and
// orca/lib/orca-cli.js, the worker's CLI resolver. Every edge of the diagram has a test here.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createUpdater, NOTE_KEY, NOTE_MAX_AGE_MS } = require('../orca/lib/updater.js');
const { resolveOrcaCli } = require('../orca/lib/orca-cli.js');

const T0 = Date.parse('2026-12-21T12:00:00Z');

// One updater over fakes. `live` is the mutable list runs() returns; `exit` is what spawnUpdate
// resolves to (undefined = never settles, the success case); every state change is recorded, and
// a spawn while any run is mid-step fails the test on the spot.
function rig({ mode = 'auto', latest = '0.7.1', live = [], exit } = {}) {
  const store = new Map(), r = { live, states: [], logs: [], spawns: 0, stopped: [], restarted: [], latest, exit, clock: T0 };
  r.storage = {
    get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); },
  };
  r.store = store;
  r.u = createUpdater({
    version: '0.7.0', mode: () => mode, runs: () => r.live, storage: r.storage, now: () => r.clock,
    fetchLatest: async () => { if (r.latest instanceof Error) throw r.latest; return r.latest; },
    spawnUpdate: () => {
      r.spawns++;
      assert.ok(!r.live.some((x) => x.midStep), 'spawned the update with a step mid-flight');
      if (r.exit instanceof Error) return Promise.reject(r.exit);
      return r.exit === undefined ? new Promise(() => {}) : Promise.resolve(r.exit);
    },
    stopAtBoundary: (e) => r.stopped.push(e), restart: (e) => r.restarted.push(e),
    onState: (s, info) => {
      r.states.push(s);
      if (s === 'UPDATING') assert.ok(!r.live.some((x) => x.midStep), 'UPDATING with a step mid-flight');
    },
    log: (l) => r.logs.push(l),
  });
  return r;
}
const flush = () => new Promise((res) => setImmediate(res));

test('IDLE → CHECKING → IDLE when nothing newer is out, and on a fetch error', async () => {
  const r = rig({ latest: '0.7.0' });
  assert.strictEqual(await r.u.check(), 'IDLE');
  assert.deepStrictEqual(r.states, ['CHECKING', 'IDLE']);
  r.latest = new Error('GitHub 403');
  assert.strictEqual(await r.u.check(), 'IDLE');
  assert.match(r.logs[0], /update check failed: GitHub 403/);
  assert.strictEqual(r.spawns, 0);
});

test('auto, nothing running: AVAILABLE → UPDATING at once, note written first with an empty resume', async () => {
  const r = rig();
  const p = r.u.check();
  await flush();
  assert.deepStrictEqual(r.states, ['CHECKING', 'AVAILABLE', 'UPDATING']);
  assert.deepStrictEqual(r.store.get(NOTE_KEY), { v: 1, from: '0.7.0', to: '0.7.1', at: '2026-12-21T12:00:00.000Z', resume: [] });
  assert.strictEqual(r.spawns, 1);
  assert.strictEqual(r.u.state(), 'UPDATING', 'success never returns — the worker is replaced');
  void p;
});

test('auto, two running: PENDING stops both at the boundary, waits out the step, then UPDATING lists both', async () => {
  const r = rig({ live: [
    { path: 'C:/a', engine: 'claude', midStep: true },
    { path: 'C:/b', engine: 'codex', midStep: true }, // needs-you counts as mid-step
  ] });
  assert.strictEqual(await r.u.check(), 'PENDING');
  assert.deepStrictEqual(r.stopped, [[{ path: 'C:/a', engine: 'claude' }, { path: 'C:/b', engine: 'codex' }]]);
  assert.strictEqual(r.store.has(NOTE_KEY), false, 'no note until the update itself');
  assert.strictEqual(await r.u.check(), 'PENDING', 'a check while PENDING is ignored');
  r.live = [{ path: 'C:/b', engine: 'codex', midStep: true }]; // a finished its step and stopped
  assert.strictEqual(await r.u.poke(), 'PENDING');
  assert.strictEqual(r.spawns, 0);
  r.live = [];
  r.u.poke();
  r.u.poke(); // a second status change in the same tick must not spawn twice
  await flush();
  assert.strictEqual(r.u.state(), 'UPDATING');
  assert.strictEqual(r.spawns, 1);
  assert.deepStrictEqual(r.store.get(NOTE_KEY).resume, [{ path: 'C:/a', engine: 'claude' }, { path: 'C:/b', engine: 'codex' }]);
  assert.deepStrictEqual(r.states, ['CHECKING', 'AVAILABLE', 'PENDING', 'PENDING', 'UPDATING']);
});

test('a run stopped at its boundary but still listed (midStep false) does not hold PENDING', async () => {
  const r = rig({ live: [{ path: 'C:/a', engine: 'claude', midStep: false }] });
  r.u.check();
  await flush();
  assert.strictEqual(r.u.state(), 'UPDATING');
  assert.deepStrictEqual(r.store.get(NOTE_KEY).resume, [{ path: 'C:/a', engine: 'claude' }]);
});

test('notify: AVAILABLE → OFFERED; Update now is refused while anything runs, then UPDATING', async () => {
  const r = rig({ mode: 'notify', live: [{ path: 'C:/a', engine: 'claude', midStep: false }] });
  assert.strictEqual(await r.u.check(), 'OFFERED');
  assert.deepStrictEqual(r.stopped, [], 'notify mode never stops a run itself');
  assert.strictEqual(await r.u.updateNow(), false);
  assert.strictEqual(r.u.state(), 'OFFERED');
  r.live = [];
  r.exit = 1;
  assert.strictEqual(await r.u.updateNow(), true);
  assert.deepStrictEqual(r.states, ['CHECKING', 'AVAILABLE', 'OFFERED', 'UPDATING', 'AVAILABLE']);
  assert.strictEqual(await r.u.updateNow(), false, 'only from OFFERED');
});

test('exit 3 approval_required → BLOCKED: note gone, runs restart, never retried until the owner acts', async () => {
  const r = rig({ live: [{ path: 'C:/a', engine: 'claude', midStep: true }], exit: 3 });
  await r.u.check();
  r.live = [];
  assert.strictEqual(await r.u.poke(), 'BLOCKED');
  assert.strictEqual(r.store.has(NOTE_KEY), false);
  assert.deepStrictEqual(r.restarted, [[{ path: 'C:/a', engine: 'claude' }]]);
  assert.strictEqual(await r.u.check(), 'BLOCKED', 'still newer → stays BLOCKED, no new spawn');
  assert.strictEqual(r.spawns, 1);
  r.latest = new Error('offline');
  assert.strictEqual(await r.u.check(), 'BLOCKED', 'a failed check leaves BLOCKED alone');
  r.latest = '0.7.0'; // the owner approved in Orca; the running version is now the latest
  assert.strictEqual(await r.u.check(), 'IDLE');
});

test('any other failure → AVAILABLE, runs restart, and the next check retries', async () => {
  const r = rig({ exit: 1 });
  assert.strictEqual(await r.u.check(), 'AVAILABLE');
  assert.strictEqual(r.store.has(NOTE_KEY), false);
  assert.deepStrictEqual(r.restarted, [], 'nothing was running');
  r.exit = new Error('spawn orca ENOENT');
  assert.strictEqual(await r.u.check(), 'AVAILABLE');
  assert.match(r.logs.join('\n'), /update failed: spawn orca ENOENT/);
  r.exit = 0; // an exit 0 that does come back: the install landed, wait for the replacement
  assert.strictEqual(await r.u.check(), 'UPDATING');
  assert.strictEqual(r.store.has(NOTE_KEY), true);
  assert.strictEqual(r.spawns, 3);
});

test('no path reaches UPDATING while a project is mid-step', async () => {
  const busy = () => [{ path: 'C:/a', engine: 'claude', midStep: true }];
  // auto with a mid-step run, re-poked many times
  const a = rig({ live: busy() });
  await a.u.check();
  for (let i = 0; i < 5; i++) await a.u.poke();
  // retry after a failure, with a step now mid-flight
  const b = rig({ exit: 1 });
  await b.u.check();
  b.live = busy();
  await b.u.check();
  // notify: Update now while a step runs
  const c = rig({ mode: 'notify', live: busy() });
  await c.u.check();
  await c.u.updateNow();
  for (const r of [a, b, c]) {
    assert.ok(!r.states.slice(r.states.lastIndexOf('CHECKING')).includes('UPDATING'), r.states.join(' '));
  }
  assert.strictEqual(a.spawns + c.spawns, 0);
  assert.strictEqual(b.spawns, 1, 'only the first, idle attempt spawned');
  assert.strictEqual(b.u.state(), 'PENDING');
});

test('resume: a fresh note for this version → RESUMING → IDLE, each run started, note deleted', async () => {
  const r = rig();
  const resume = [{ path: 'C:/a', engine: 'claude' }, { path: 'C:/b', engine: 'codex' }];
  r.store.set(NOTE_KEY, { v: 1, from: '0.6.9', to: '0.7.0', at: new Date(T0 - 4000).toISOString(), resume });
  const started = [];
  assert.deepStrictEqual(await r.u.resume(async (e) => started.push(e.path)), resume);
  assert.deepStrictEqual(started, ['C:/a', 'C:/b']);
  assert.deepStrictEqual(r.states, ['RESUMING', 'IDLE']);
  assert.strictEqual(r.store.has(NOTE_KEY), false);
  assert.deepStrictEqual(await r.u.resume(), [], 'no note → nothing');
});

test('resume: a stale note, or one whose `to` is not us, is discarded with an info line', async () => {
  const r = rig();
  const note = (to, ageMs) => ({ v: 1, from: '0.6.9', to, at: new Date(T0 - ageMs).toISOString(), resume: [{ path: 'C:/a', engine: 'claude' }] });
  const started = [];
  r.store.set(NOTE_KEY, note('0.7.0', NOTE_MAX_AGE_MS + 1000));
  assert.deepStrictEqual(await r.u.resume((e) => started.push(e)), []);
  assert.strictEqual(r.store.has(NOTE_KEY), false);
  r.store.set(NOTE_KEY, note('0.7.1', 1000)); // the update failed; the old worker read its own note
  assert.deepStrictEqual(await r.u.resume((e) => started.push(e)), []);
  assert.strictEqual(r.store.has(NOTE_KEY), false);
  assert.deepStrictEqual(started, []);
  assert.deepStrictEqual(r.states, []);
  assert.strictEqual(r.logs.filter((l) => /^info: update note discarded/.test(l)).length, 2);
});

test('orca-cli: ORCA_APP_RESOURCES_PATH, then beside execPath, then PATH — and says which won', () => {
  const res = 'D:\\res', exe = 'C:\\orca\\Orca.exe';
  const a = path.join(res, 'bin', 'orca.exe'), b = path.join(path.dirname(exe), 'resources', 'bin', 'orca.exe');
  const at = (...have) => resolveOrcaCli({ env: { ORCA_APP_RESOURCES_PATH: res }, execPath: exe, exists: (p) => have.includes(p) });
  assert.deepStrictEqual(at(a, b), { cli: a, via: 'ORCA_APP_RESOURCES_PATH' });
  assert.deepStrictEqual(at(b), { cli: b, via: 'execPath' });
  assert.deepStrictEqual(at(), { cli: 'orca', via: 'PATH' });
  assert.deepStrictEqual(resolveOrcaCli({ env: {}, execPath: exe, exists: (p) => p === b }), { cli: b, via: 'execPath' });
});

// ---- P30-S21: wireUpdater — the state machine on fake projects/runners, as main.mjs wires it ----
const { wireUpdater, bannerFor } = require('../orca/lib/updater.js');

// A runner with the real stop() semantics that matter here (runner.js stop/abort, D-057): a live
// step keeps running with stopRequested; an idle run halts at once; a second stop() is "Stopped now".
function fakeRunner(w, live) {
  const r = { running: true, needsYou: false, stopRequested: false, live, calls: [] };
  r.halt = () => { r.running = false; w.poke(); }; // the step ended at its boundary → `done` → changed()
  r.stop = () => {
    r.calls.push('stop');
    if (r.stopRequested) { r.calls.push('ABORT'); return r.halt(); }
    r.stopRequested = true;
    if (!r.live) r.halt();
  };
  r.start = () => { r.calls.push('start'); r.running = true; };
  return r;
}
function wired({ mode = 'auto', exit, latest = '0.7.1', version = '0.7.0', key = 'illgandor.plan-runner' } = {}) {
  const store = new Map(), out = { said: [], notes: [], spawns: [], timers: [], logs: [] };
  const records = new Map();
  const projects = {
    records,
    record: (p) => records.get(p),
    runnerFor: (p) => records.get(p).runner,
  };
  out.add = (p, { enabled = true } = {}) => {
    const rec = { path: p, name: path.basename(p), state: { engine: 'claude', enabled }, runner: null };
    records.set(p, rec);
    return rec;
  };
  out.storage = { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); } };
  out.store = store;
  out.w = wireUpdater({
    version, projects, storage: out.storage, settings: { get: () => mode }, now: () => T0,
    say: (i) => out.said.push(i), note: (t) => out.notes.push(t), log: (l) => out.logs.push(l),
    resolveCli: () => ({ cli: 'orca.exe', via: 'test' }), findKey: async () => key, fetchLatest: async () => latest,
    spawnUpdate: (cli, k) => {
      out.spawns.push([cli, k]);
      for (const rec of records.values()) assert.ok(!rec.runner?.running, 'spawned with a run still going');
      return exit === undefined ? new Promise(() => {}) : Promise.resolve(exit);
    },
    every: (fn, ms) => out.timers.push(ms),
  });
  out.run = (p, opts) => { const rec = out.add(p, opts); rec.runner = fakeRunner(out.w, opts?.live ?? true); return rec.runner; };
  return out;
}

test('S21: two running projects stop at the boundary, then the note lists both', async () => {
  const t = wired();
  const a = t.run('C:/a'), b = t.run('C:/b');
  await t.w.updater.check();
  assert.strictEqual(t.w.updater.state(), 'PENDING');
  assert.deepStrictEqual([a.calls, b.calls], [['stop'], ['stop']], 'graceful stop, once each');
  assert.deepStrictEqual(t.said.at(-1), { kind: 'info', text: 'v0.7.1 ready — installs after the current step' });
  assert.strictEqual(t.spawns.length, 0);
  a.halt(); await flush();
  assert.strictEqual(t.w.updater.state(), 'PENDING', 'b is still mid-step');
  b.halt(); await flush();
  assert.strictEqual(t.w.updater.state(), 'UPDATING');
  assert.deepStrictEqual(t.spawns, [['orca.exe', 'illgandor.plan-runner']]);
  const note = t.store.get(NOTE_KEY);
  assert.deepStrictEqual(note.resume, [{ path: 'C:/a', engine: 'claude' }, { path: 'C:/b', engine: 'claude' }]);
  assert.deepStrictEqual([note.from, note.to], ['0.7.0', '0.7.1']);
});

test('S21: idle runs halt synchronously inside PENDING — still exactly one spawn', async () => {
  const t = wired();
  t.run('C:/a', { live: false }); t.run('C:/b', { live: false });
  await t.w.updater.check(); await flush();
  assert.strictEqual(t.w.updater.state(), 'UPDATING');
  assert.strictEqual(t.spawns.length, 1);
  assert.strictEqual(t.store.get(NOTE_KEY).resume.length, 2);
});

test('S21: needs-you is flagged, never stop()ped; an already-stopping run is not escalated or resumed', async () => {
  const t = wired();
  const n = t.run('C:/needy'); n.needsYou = true;
  const s = t.run('C:/stopping'); s.stopRequested = true;
  await t.w.updater.check();
  assert.deepStrictEqual([n.calls, s.calls], [[], []], 'no stop() (would tear needs-you down / escalate to Stopped now)');
  assert.strictEqual(n.stopRequested, true);
  assert.deepStrictEqual(t.said.at(-1), { kind: 'info', text: 'v0.7.1 ready — waiting for needy (needs you)' });
  n.needsYou = false; n.halt(); s.halt(); await flush();
  assert.deepStrictEqual(t.store.get(NOTE_KEY).resume, [{ path: 'C:/needy', engine: 'claude' }]);
});

test('S21: a failed update (exit 3) restarts the stopped runs on this version', async () => {
  const t = wired({ exit: 3 });
  const a = t.run('C:/a', { live: false });
  await t.w.updater.check(); await flush();
  assert.strictEqual(t.w.updater.state(), 'BLOCKED');
  assert.deepStrictEqual(a.calls, ['stop', 'start']);
  assert.match(t.said.at(-1).text, /needs your OK in Orca → Settings → Plugins/);
  assert.strictEqual(t.store.has(NOTE_KEY), false);
});

test('S21: begin() after a matching note restarts the listed runs and posts the resumed line', async () => {
  const t = wired({ version: '0.7.1', latest: '0.7.1' });
  const a = t.add('C:/a'), b = t.add('C:/b'), off = t.add('C:/off', { enabled: false });
  for (const rec of [a, b, off]) rec.runner = fakeRunner(t.w, true);
  for (const rec of [a, b, off]) rec.runner.running = false;
  t.store.set(NOTE_KEY, { v: 1, from: '0.7.0', to: '0.7.1', at: new Date(T0 - 4000).toISOString(),
    resume: [{ path: 'C:/a', engine: 'claude' }, { path: 'C:/b', engine: 'claude' }] });
  await t.w.begin(); await flush();
  assert.deepStrictEqual([a.runner.calls, b.runner.calls, off.runner.calls], [['start'], ['start'], []]);
  assert.deepStrictEqual(t.notes, ['Updated to v0.7.1 — resumed 2 run(s)']);
  assert.strictEqual(t.store.has(NOTE_KEY), false);
  assert.deepStrictEqual(t.timers, [60 * 60 * 1000], 'hourly check armed');
});

test('S21: no matching note → no resumed line; a dev load (no installed key) never updates', async () => {
  const t = wired({ key: null });
  const a = t.run('C:/a');
  t.store.set(NOTE_KEY, { v: 1, from: '0.6.9', to: '0.7.1', at: new Date(T0).toISOString(), resume: [{ path: 'C:/a', engine: 'claude' }] });
  await t.w.begin(); await flush();
  assert.deepStrictEqual(t.notes, []);
  assert.strictEqual(t.w.updater.state(), 'IDLE');
  assert.deepStrictEqual(a.calls, [], 'the stale note restarts nothing; the check stops nothing');
  assert.ok(t.logs.some((l) => /not updating/.test(l)));
});

test('S21: notify mode offers Update now; refused while a run is live, said again with the reason', async () => {
  const t = wired({ mode: 'notify' });
  const a = t.run('C:/a');
  await t.w.updater.check();
  assert.strictEqual(t.w.updater.state(), 'OFFERED');
  assert.deepStrictEqual(a.calls, [], 'notify mode never stops a run');
  assert.strictEqual(t.said.at(-1).form, 'updateNow');
  await t.w.updateNow();
  assert.strictEqual(t.spawns.length, 0);
  assert.match(t.said.at(-1).text, /stop the running project\(s\) first/);
  a.running = false;
  t.w.updateNow(); await flush(); // success never settles: the worker is replaced (Q7)
  assert.strictEqual(t.w.updater.state(), 'UPDATING');
  assert.strictEqual(t.spawns.length, 1);
});

test('S21: bannerFor — CHECKING keeps the banner, a plain IDLE clears it', () => {
  assert.strictEqual(bannerFor('CHECKING', {}), undefined);
  assert.strictEqual(bannerFor('IDLE', {}), null);
  assert.strictEqual(bannerFor('AVAILABLE', { to: '0.7.1' }), undefined);
  assert.match(bannerFor('AVAILABLE', { to: '0.7.1', code: 1 }).text, /failed \(exit 1\)/);
});
