// P33-S05 (§Wait over, D-171): a run that ended on `WAIT <step>` is told once when that step is done.
// It tells and never starts. The reader runs on real clones, the watch on fake timers, the wiring on Orca's shell
// (VS Code's cannot be required without its host, so its call sites are read from the source).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('child_process');
const { startWaitWatch, waitOverText, WAIT_EVERY_MS } = require('../src/wait-watch');
const { stepDoneElsewhere } = require('../src/lanes');
const { createProjects } = require('../orca/lib/projects.js');
const { createRouter } = require('../orca/lib/router.js');
const { createNotify } = require('../orca/lib/notify.js');

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const progress = (done, plan = '07') => ['# PROGRESS', 'NEXT[Tyler]: WAIT P07-S02', 'NEXT[Reno]: P07-S02', '',
  '| Plan | Slug | Status | Done |', '|---|---|---|---|', `| PLAN-${plan} | x | 🔵 ACTIVE | ${done.length}/3 |`, '',
  '| Step | Title | M | Status | Done |', '|---|---|---|---|---|',
  ...[1, 2, 3].map((n) => `| P07-S0${n} | t${n} | M1 | ${done.includes(n) ? '✅' : '⬜'} | |`), ''].join('\n');

// A bare remote whose trunk is not named `main`, Reno's clone that pushes, and Tyler's clone that waits.
function clones() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-wait-'));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a],
    { cwd, stdio: 'pipe' }).toString();
  const origin = path.join(root, 'origin.git'), reno = path.join(root, 'reno'), tyler = path.join(root, 'tyler');
  git(root, 'init', '-q', '--bare', '-b', 'trunk', origin);
  git(root, 'init', '-q', '-b', 'trunk', reno);
  git(reno, 'remote', 'add', 'origin', origin);
  const push = (branch, text) => {
    git(reno, 'checkout', '-q', '-B', branch);
    fs.writeFileSync(path.join(reno, 'PROGRESS.md'), text);
    git(reno, 'add', '-A');
    git(reno, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(reno, 'push', '-q', '-f', 'origin', branch);
  };
  push('trunk', progress([1]));
  git(root, 'clone', '-q', origin, tyler);
  git(tyler, 'checkout', '-q', '-b', 'tyler/PLAN-07');
  return { tyler, push };
}

// The watch with the real fetch and the real reader; `next()` fires the armed timer and waits the round out.
function watch(over = {}) {
  const told = [], timers = [];
  let ended = null, idle = new Promise((r) => { ended = r; });
  const step = () => { const e = ended; idle = new Promise((r) => { ended = r; }); e(); };
  const w = startWaitWatch({ cwd: '.', lane: 'Tyler', step: 'P07-S02',
    onOver: (s) => { told.push(s); step(); },
    setTimer: (fn, ms) => { timers.push({ fn, ms, live: true }); step(); return timers.length - 1; },
    clearTimer: (i) => { if (timers[i]) timers[i].live = false; }, ...over });
  return { w, told, timers, first: idle, next: () => { const p = idle; timers[timers.length - 1].fn(); return p; } };
}

test('told once when the trunk\'s board shows the step done; nothing while it is open', async () => {
  const { tyler, push } = clones();
  const r = watch({ cwd: tyler });
  await r.first;
  assert.deepStrictEqual(r.told, [], 'open on the trunk → nothing');
  assert.strictEqual(r.timers[0].ms, 300000);
  assert.strictEqual(WAIT_EVERY_MS, 300000);
  push('trunk', progress([1, 2]));
  await r.next();
  assert.deepStrictEqual(r.told, ['P07-S02'], 'its own fetch brought the news');
  await settle();
  assert.strictEqual(r.timers.length, 1, 'no timer armed after the telling → there can be no second one');
});

test('told once when only another lane\'s branch shows it done', async () => {
  const { tyler, push } = clones();
  push('reno/PLAN-07', progress([1]));
  const r = watch({ cwd: tyler });
  await r.first;
  assert.deepStrictEqual(r.told, []);
  push('reno/PLAN-07', progress([1, 2]));
  await r.next();
  await settle();
  assert.deepStrictEqual(r.told, ['P07-S02']);
  assert.strictEqual(r.timers.length, 1);
});

test('the reader: my own lane\'s branch is not an answer, and no git is a quiet no', async () => {
  const { tyler, push } = clones();
  push('tyler/PLAN-07', progress([1, 2]));
  execFileSync('git', ['fetch', '-q'], { cwd: tyler });
  assert.strictEqual(await stepDoneElsewhere(tyler, 'Tyler', 'P07-S02'), false);
  assert.strictEqual(await stepDoneElsewhere(tyler, 'Reno', 'P07-S02'), true, 'but it is Reno\'s other lane');
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-wait-'));
  assert.strictEqual(await stepDoneElsewhere(plain, 'Tyler', 'P07-S02'), false);
});

test('a stop is final: the armed timer goes, and a round in flight says nothing', async () => {
  const armed = watch({ fetch: async () => {}, isDone: async () => false });
  await armed.first;
  armed.w.stop();
  assert.strictEqual(armed.timers[0].live, false);

  let answer;
  const flying = watch({ fetch: async () => {}, isDone: () => new Promise((r) => { answer = r; }) });
  await settle();
  flying.w.stop();
  answer(true);
  await settle();
  assert.deepStrictEqual([flying.told, flying.timers], [[], []]);
});

test('a round that throws is logged and the next one still comes', async (t) => {
  t.mock.method(console, 'error', () => {});
  const r = watch({ fetch: async () => {}, isDone: async () => { throw new Error('boom'); } });
  await r.first;
  await settle();
  assert.strictEqual(r.timers.length, 1);
  assert.strictEqual(console.error.mock.callCount(), 1);
});

const A = 'C:\\work\\alpha', B = 'C:\\work\\beta';

// Orca's real shell with a fake runner. No presence server: `makePresence` hands out a dead loop.
async function shell() {
  const posts = [], shown = [], watches = [], runners = {}, handlers = {};
  const orca = {
    host: { call: async (m) => (m === 'workspace.list' ? { workspaces: [{ id: 'w-a', path: A }, { id: 'w-b', path: B }] } : {}) },
    events: { on: (ev, fn) => { handlers[ev] = fn; } },
    settings: { get: async () => ({}), set: async () => {}, onDidChange() {} },
  };
  const fakes = { isMasterPlan: () => true, readPointer: () => 'WAIT P07-S02' };
  const projects = createProjects({ orca, post: (i) => posts.push(i), log: assert.ifError, ...fakes,
    notify: createNotify({ show: (n) => shown.push(n) }),
    usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({}) }),
    makeRunner: (project) => (runners[project.path] = Object.assign(new EventEmitter(),
      { project: { ...project, lane: 'Tyler' }, running: false, starts: 0, start() { this.starts++; }, stop() {}, abort() {} })),
    makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }),
    startWaitWatch: (o) => { const w = { ...o, stopped: false, stop() { w.stopped = true; } }; watches.push(w); return w; } });
  const router = createRouter({ orca, projects, post: (i) => posts.push(i), log: assert.ifError, ...fakes,
    isLaned: () => false, laneRefresher: () => async () => null });
  await projects.attach();
  await handlers['workspace.changed']({ context: { workspaceId: 'w-a' } });
  for (const p of [A, B]) { projects.setEnabled(p, true); projects.runnerFor(p); }
  posts.length = 0;
  const end = (p = A) => { runners[p].emit('done', { state: 'idle', detail: 'Waiting', waitsOn: 'P07-S02' }); return watches.at(-1); };
  return { posts, shown, watches, runners, handlers, projects, router, end };
}

test('Orca: the wait\'s end is a chat row and a desktop notification, and no run starts', async () => {
  const s = await shell();
  const w = s.end();
  assert.deepStrictEqual([w.cwd, w.lane, w.step], [A, 'Tyler', 'P07-S02']);
  s.posts.length = 0;
  w.onOver('P07-S02');
  assert.deepStrictEqual(s.posts, [{ kind: 'info', text: 'P07-S02 is done — Tyler can start' }]);
  assert.deepStrictEqual(s.shown.map((n) => n.body), ['Plan Runner: P07-S02 is done — Tyler can start']);
  assert.strictEqual(s.runners[A].starts, 0, 'D-171: told, never started');
  s.runners[A].emit('done', { state: 'idle', detail: 'Stopped' });
  assert.strictEqual(s.watches.length, 1, 'any other ending starts no watch');
});

test('Orca: Start, Stop, Stop now, Off, a removed workspace and shutdown each stop the watch', async () => {
  const how = {
    start: (s) => s.router.route(A, { type: 'start' }),
    stop: (s) => s.router.route(A, { type: 'stop' }),
    abort: (s) => s.router.route(A, { type: 'abort' }),
    off: (s) => s.projects.setEnabled(A, false),
    removed: (s) => s.handlers['workspace.removed']({ workspaceId: 'w-a' }),
    lane: (s) => s.projects.applySetting('presenceName'),
    shutdown: (s) => s.projects.freeze(),
  };
  for (const [name, act] of Object.entries(how)) {
    const s = await shell();
    const w = s.end();
    assert.strictEqual(w.stopped, false);
    await act(s);
    assert.strictEqual(w.stopped, true, name);
  }
});

test('Orca: a focus change stops nothing, and one project\'s Start leaves the other\'s watch', async () => {
  const s = await shell();
  const a = s.end(A), b = s.end(B);
  await s.handlers['workspace.changed']({ context: { workspaceId: 'w-b' } });
  assert.deepStrictEqual([a.stopped, b.stopped], [false, false]);
  await s.router.route(B, { type: 'start' });
  assert.deepStrictEqual([a.stopped, b.stopped], [false, true]);
});

test('VS Code: the same call sites, and the watch reaches neither a runner nor presence', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8').replace(/\r\n/g, '\n');
  const ext = read('extension.js');
  assert.match(ext, /stopWaitWatch\(\);\n\s+ensureRunner\(\)\?\.start\(\);/, 'Start');
  assert.match(ext, /stopWaitWatch\(\);\n\s+runner\?\.stop\(\);/, 'Stop');
  assert.match(ext, /stopWaitWatch\(\);\n\s+runner\?\.abort\(\);/, 'Stop now');
  assert.match(ext, /if \(!v\) stopWaitWatch\(\);/, 'Off');
  assert.match(ext, /function deactivate\(\) \{ stopWaitWatch\(\);/, 'shutdown');
  assert.match(ext, /if \(d\.waitsOn\) watchWait\(d\.waitsOn\);/, 'the wait ending');
  const body = ext.slice(ext.indexOf('function watchWait'), ext.indexOf('// One OS notification per transition'));
  assert.doesNotMatch(body, /\.start\(/);
  assert.doesNotMatch(read('wait-watch.js'), /require\(['"][^'"]*(runner|presence)/);
});

test('the words, with a lane and without one', () => {
  assert.strictEqual(waitOverText('P07-S02', 'Tyler'), 'P07-S02 is done — Tyler can start');
  assert.strictEqual(waitOverText('P07-S02', ''), 'P07-S02 is done — this project can start');
});
