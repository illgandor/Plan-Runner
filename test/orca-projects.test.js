// P30-S09: orca/lib/projects.js — the project map and sink routing, against a fake `orca`.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createProjects } = require('../orca/lib/projects.js');
const { startPresence } = require('../src/presence.js');

const A = 'C:\\work\\alpha', B = 'C:\\work\\beta', PLAIN = 'C:\\work\\notes';
const MASTER = new Set([A, B]);

function rig() {
  const handlers = {};
  const orca = {
    host: { call: async (m) => { assert.strictEqual(m, 'workspace.list'); return { workspaces: [
      { id: 'w-a', path: A }, { id: 'w-b', path: B }, { id: 'w-n', path: PLAIN }] }; } },
    events: { on: (ev, fn) => { handlers[ev] = fn; return { dispose() {} }; } },
  };
  const posts = [];
  const runners = [];
  const presences = [];
  const meter = Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({ sessionPct: 5 }) });
  const projects = createProjects({
    orca,
    post: (item) => posts.push(item),
    isMasterPlan: (p) => MASTER.has(p),
    readPointer: () => 'P01-S01 — x',
    usageFor: () => meter,
    makeRunner: (project, gate) => {
      const r = Object.assign(new EventEmitter(), { project, gate, usageHits: 0, aborted: false,
        onUsageUpdate() { this.usageHits++; }, abort() { this.aborted = true; } });
      runners.push(r); return r;
    },
    makePresence: (rec) => {
      const pr = { path: rec.path, usage: null, stopped: false, setUsage(s) { this.usage = s; }, update() {}, stop() { this.stopped = true; } };
      presences.push(pr); return pr;
    },
    log: () => {},
  });
  const focus = (id) => handlers['workspace.changed']({ context: id ? { workspaceId: id, branch: 'main', displayName: id, terminals: [] } : null });
  return { projects, handlers, posts, runners, presences, meter, focus };
}

const msg = (id, text) => ({ channel: 'session:message', payload: { id, msg: { type: 'assistant-text', text } } });

test('focus follows workspace.changed through workspace.list, one __reload per change', async () => {
  const r = rig();
  await r.projects.attach();
  assert.deepStrictEqual(Object.keys(r.handlers).sort(), ['workspace.changed', 'workspace.created', 'workspace.removed']);
  await r.focus('w-a');
  assert.strictEqual(r.projects.focused(), A);
  await r.focus('w-a'); // same workspace again (e.g. a terminal opened) → no reload
  await r.focus('w-b');
  assert.strictEqual(r.projects.focused(), B);
  assert.deepStrictEqual(r.posts, [{ kind: '__reload' }, { kind: '__reload' }]);
  assert.deepStrictEqual([...r.projects.record(A).workspaceIds], ['w-a']);
});

test('an id workspace.list did not have yet is re-read, and created/removed keep the map', async () => {
  const r = rig();
  await r.projects.attach();
  r.handlers['workspace.created']({ workspaceId: 'x', workspaceListId: 'w-a2', kind: 'worktree', path: A, branch: 'f' });
  await r.focus('w-a2');
  assert.strictEqual(r.projects.focused(), A);
  assert.ok(r.projects.record(A).workspaceIds.has('w-a2'));
  r.handlers['workspace.removed']({ workspaceId: 'x', workspaceListId: 'w-a2', kind: 'worktree', path: A });
  assert.ok(!r.projects.workspaces.has('w-a2'));
  assert.ok(!r.projects.record(A).workspaceIds.has('w-a2'));
});

test("two projects' events never reach each other's record — only the focused one posts", async () => {
  const r = rig();
  await r.projects.attach();
  await r.focus('w-a');
  r.posts.length = 0;
  r.projects.sink(msg(A, 'alpha'));
  r.projects.sink(msg(B, 'beta')); // B runs unfocused: full speed, zero posts
  assert.deepStrictEqual(r.posts, [msg(A, 'alpha')]);
  // Runner events route by the runner's own path, too.
  const ra = r.projects.runnerFor(A), rb = r.projects.runnerFor(B);
  ra.emit('status', { state: 'running', step: 'A-1' });
  rb.emit('status', { state: 'running', step: 'B-1' });
  assert.deepStrictEqual(r.posts.slice(1), [{ kind: 'status', state: 'running', step: 'A-1' }]);
  await r.focus('w-b');
  r.posts.length = 0;
  r.projects.sink(msg(A, 'alpha2'));
  rb.emit('paused', { reason: 'usage' });
  assert.deepStrictEqual(r.posts, [{ kind: 'paused', reason: 'usage' }]);
});

test('a cancelled card resolves by id, and falls back to its requestId', async () => {
  const r = rig();
  await r.projects.attach();
  await r.focus('w-a');
  r.posts.length = 0;
  const req = { channel: 'session:permission-request', payload: { requestId: 'perm-1', id: A, toolName: 'Bash' } };
  const other = { channel: 'session:dialog-request', payload: { requestId: 'dlg-1', id: B, questions: [] } };
  r.projects.sink(req); r.projects.sink(other);
  const noId = { channel: 'session:request-cancelled', payload: { requestId: 'perm-1' } };
  const otherCancel = { channel: 'session:request-cancelled', payload: { requestId: 'dlg-1' } };
  r.projects.sink(noId); r.projects.sink(otherCancel);
  const withId = { channel: 'session:request-cancelled', payload: { requestId: 'perm-9', id: A } };
  r.projects.sink(withId);
  assert.deepStrictEqual(r.posts, [req, noId, withId]);
});

test('runners are lazy and one per path', async () => {
  const r = rig();
  await r.projects.attach();
  assert.strictEqual(r.runners.length, 0);
  await r.focus('w-a');
  assert.strictEqual(r.runners.length, 0, 'focus alone creates no runner');
  const a1 = r.projects.runnerFor(A);
  const a2 = r.projects.runnerFor(A);
  const b = r.projects.runnerFor(B);
  assert.strictEqual(a1, a2);
  assert.notStrictEqual(a1, b);
  assert.strictEqual(r.runners.length, 2);
  assert.strictEqual(a1.project.id, A);
  assert.strictEqual(b.project.path, B);
  assert.strictEqual(a1.gate, r.meter);
});

test('a non-master-plan folder gets the splash state, not run controls', async () => {
  const r = rig();
  await r.projects.attach();
  assert.deepStrictEqual(r.projects.opening(), [{ kind: 'splash', text: 'Open a master-plan project folder to begin.' }]);
  await r.focus('w-n');
  const items = r.projects.opening();
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].kind, 'splash');
  assert.match(items[0].text, /not a master-plan project/);
  assert.strictEqual(r.projects.runnerFor(PLAIN), null, 'no runner, so nothing to start');
  assert.strictEqual(r.runners.length, 0);
  await r.focus('w-a');
  const ctl = r.projects.opening();
  assert.deepStrictEqual(ctl.map((i) => i.kind), ['enabled', 'splash']);
  assert.match(ctl[1].text, /^Workspace: alpha — NEXT: P01-S01/);
});

test('one presence loop per enabled path, fed by its engine meter', async () => {
  const r = rig();
  await r.projects.attach();
  r.projects.setEnabled(A, true);
  r.projects.setEnabled(A, true); // already on → still one loop
  r.projects.setEnabled(B, true);
  assert.deepStrictEqual(r.presences.map((p) => p.path), [A, B]);
  assert.deepStrictEqual(r.presences[0].usage, { sessionPct: 5 });
  const ra = r.projects.runnerFor(A);
  r.meter.emit('update', { sessionPct: 50 });
  assert.deepStrictEqual(r.presences.map((p) => p.usage), [{ sessionPct: 50 }, { sessionPct: 50 }]);
  assert.strictEqual(ra.usageHits, 1);
  r.projects.setEnabled(A, false);
  assert.ok(r.presences[0].stopped && ra.aborted);
  assert.strictEqual(r.projects.record(A).presence, null);
  assert.ok(!r.presences[1].stopped);
});

// P33-S06 (research 29 §6, N2): the splash reads the pointer the run itself uses — this lane's.
test("a laned project's splash shows its own lane's NEXT", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-lane-'));
  try {
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), 'NEXT[Tyler]: P06-S24 — mine\nNEXT[Reno]: P06-S30 — his\n');
    const handlers = {};
    const projects = createProjects({
      orca: { host: { call: async () => ({ workspaces: [{ id: 'w', path: dir }] }) },
        events: { on: (ev, fn) => { handlers[ev] = fn; } } },
      post() {}, log() {}, settings: { get: (k) => (k === 'presenceName' ? 'Reno' : 0), token: () => '' },
    });
    await projects.attach();
    await handlers['workspace.changed']({ context: { workspaceId: 'w' } });
    assert.strictEqual(projects.opening()[1].text, `Workspace: ${path.basename(dir)} — NEXT: P06-S30 — his`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// P33-S07 (research 29 §6, N1): Orca arms the "step is free" notice as extension.js does. The runner
// and the timer are fakes; the presence loop is the real one.
test("a run that ends on the other driver's claim arms the step-free notice, and a start clears it", async () => {
  const ticks = [], shown = [], armed = [], runners = {};
  let on = true;
  const projects = createProjects({
    orca: { host: { call: async () => ({ workspaces: [] }) }, events: { on() {} } },
    post() {}, isMasterPlan: () => true, readPointer: () => '',
    usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => null }),
    makeRunner: (p) => (runners[p.path] = Object.assign(new EventEmitter(), { project: p, abort() {}, onUsageUpdate() {} })),
    settings: { get: (k) => (k === 'presenceName' ? 'Reno' : 0), token: () => '' },
    notify: { wire() {}, say() {}, handoff: (rec, step) => shown.push([rec.path, step]) },
    makePresence: (rec, onPeers, onHandoff) => {
      const l = startPresence({ cwd: rec.path, ctx: { cfg: {}, project: rec.name, user: 'Reno' }, onPeers, onHandoff,
        client: { heartbeat: async () => true, peers: async () => [], reportUsage: async () => true },
        handoff: { pointer: () => 'P20-S04 — x', free: () => true },
        setTimer: (fn) => { ticks.push(fn); return fn; }, clearTimer: (fn) => { ticks.splice(ticks.indexOf(fn), 1); } });
      return { ...l, setRefused: (s) => { armed.push(s); l.setRefused(s); } };
    },
    log: (...a) => { throw new Error(a.join(' ')); }, // guard() would hide a throw from this test
  });
  const tick = () => ticks.slice().forEach((fn) => fn());
  const end = (r, verdict) => { r._claim = verdict && { step: 'P20-S04', verdict }; r.emit('done', { state: 'waiting' }); };
  projects.setVisible(true);
  projects.setEnabled(A, true);
  const r = projects.runnerFor(A);
  for (const verdict of ['taken', 'unreachable', null]) end(r, verdict);
  tick();
  assert.deepStrictEqual([armed, shown], [[], []], 'only a HELD claim is a refusal');

  end(r, 'held');
  assert.deepStrictEqual(armed, ['P20-S04']);
  tick(); tick();
  assert.deepStrictEqual(shown, [[A, 'P20-S04 — x']], 'told once, on the beat that already runs');

  end(r, 'held');
  r.emit('status', { state: 'running', step: 'P20-S04' });
  assert.strictEqual(armed.at(-1), null);
  tick();
  assert.strictEqual(shown.length, 1, 'a working window needs no invitation');

  projects.setEnabled(A, false); // presence off
  const before = armed.length;
  r.emit('status', { state: 'running', step: 'P20-S04' });
  end(r, 'held');
  assert.strictEqual(armed.length, before);
});
