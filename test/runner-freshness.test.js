// Freshness guard: a checkout that is BEHIND its remote must never start a step. On a shared
// project the missing commits include the other person's PROGRESS.md close-out, so the NEXT
// pointer is stale too — starting would redo a finished step or collide with it. Solo/offline
// projects must be unaffected (gitState reports behind:false when there's no upstream).
// Stdlib only; stubs gitCheck + the session provider, spends no usage and touches no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const { Runner, gitState, trunkRef, flush, tick } = require('./helpers/async-runner');
const { measure, ROWS } = require('../scripts/subfolder-smoke');

function tempProject(step) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-fresh-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${step}\n`);
  return { id: dir, path: dir, name: 'tmp', model: '(default)', effort: '(default)', mode: 'auto' };
}

function fakeSession() {
  const calls = { start: 0 };
  const orig = {};
  for (const k of ['start', 'stop', 'interrupt', 'currentSessionId', 'defaultSend']) orig[k] = session[k];
  session.defaultSend = () => {};
  session.interrupt = () => {};
  session.currentSessionId = () => 'sess';
  session.stop = () => {};
  session.start = (args, hooks) => { calls.start++; hooks.send('session:message', { msg: { type: 'result' } }); return {}; };
  return { calls, restore: () => { for (const k of Object.keys(orig)) session[k] = orig[k]; } };
}

test('behind the remote, the pull fails: refuses to start, names the fix and git\'s reason, runs no step', async () => {
  const project = tempProject('P01-S01');
  const f = fakeSession();
  try {
    const r = new Runner(project);
    r.gitCheck = () => ({ clean: true, pushed: true, behind: true });
    r.gitPull = () => ({ error: 'fatal: no' });
    const seen = [];
    r.on('status', (d) => seen.push(d));
    r.start(); await flush();
    assert.strictEqual(f.calls.start, 0, 'no step may start on a stale checkout');
    const idle = seen.find((d) => d.state === 'idle');
    assert.ok(idle, `expected an idle finish, got ${JSON.stringify(seen)}`);
    assert.match(idle.detail, /Run `git pull --ff-only`, then Start again\. \(git: fatal: no\)$/, 'must tell the owner how to fix it');
  } finally { f.restore(); }
});

// P14-S05: behind AND unpushed is a DIVERGED branch — `git pull --ff-only` refuses on one, so the
// advice must name the divergence and the choice (rebase or merge) instead of handing over a
// command that cannot succeed. What the guard BLOCKS is unchanged; only what it says.
test('behind and diverged: names the divergence, never advises --ff-only, runs no step', async () => {
  const project = tempProject('P01-S01');
  const f = fakeSession();
  try {
    const r = new Runner(project);
    r.gitCheck = () => ({ clean: true, pushed: false, behind: true });
    const seen = [];
    r.on('status', (d) => seen.push(d));
    r.start(); await flush();
    assert.strictEqual(f.calls.start, 0, 'a diverged checkout must still be blocked');
    const idle = seen.find((d) => d.state === 'idle');
    assert.ok(idle, `expected an idle finish, got ${JSON.stringify(seen)}`);
    assert.match(idle.detail, /diverged/, 'must name the divergence');
    assert.match(idle.detail, /rebase or merge/, 'must name what the owner has to decide');
    // It may NAME --ff-only to explain why it fails; it may not tell the owner to RUN it.
    assert.doesNotMatch(idle.detail, /Run `git pull/, 'must not advise a command that cannot succeed');
  } finally { f.restore(); }
});

test('up to date: the step runs normally', async () => {
  const project = tempProject('P01-S01');
  const f = fakeSession();
  try {
    const r = new Runner(project);
    r.gitCheck = () => ({ clean: true, pushed: true, behind: false });
    r.start(); await flush();
    assert.strictEqual(f.calls.start, 1, 'a fresh checkout must not be blocked');
  } finally { f.restore(); }
});

test('the guard is checked BEFORE the pointer is read (a stale clone has a stale NEXT)', async () => {
  const project = tempProject('P01-S01');
  fs.rmSync(path.join(project.path, 'PROGRESS.md')); // would be an "error" finish if read first
  const f = fakeSession();
  try {
    const r = new Runner(project);
    r.gitCheck = () => ({ clean: true, pushed: true, behind: true });
    r.gitPull = () => ({ error: 'fatal: no' });
    const seen = [];
    r.on('status', (d) => seen.push(d));
    r.start(); await flush();
    assert.ok(seen.some((d) => d.state === 'idle' && /Behind the remote/.test(d.detail)),
      'behind must win over the missing-pointer error');
  } finally { f.restore(); }
});

test('gitState on a non-git dir never blocks (behind:false, no throw)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-nogit-'));
  const s = await gitState(dir, { fetch: false });
  assert.deepStrictEqual(s, { clean: true, pushed: true, behind: false });
});

test('gitState on a real repo with no upstream reports behind:false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-solo-'));
  const { execFileSync } = require('child_process');
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const s = await gitState(dir, { fetch: false }); // no remote → the solo case must be free
  assert.strictEqual(s.behind, false);
  assert.strictEqual(s.clean, true);
  assert.strictEqual(s.pushed, true);
});

// P26-S02 (research 13 §4, D-118): a laned project gets two more run-start checks; solo gets none.
function lanedProject(step) {
  const p = tempProject(step);
  fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT[tyler]: ${step}\n`);
  return { ...p, lane: 'tyler' };
}
const okClaims = { take: () => ({ verdict: 'taken' }), release: () => {}, holder: () => null };

test('laned + no upstream: refuses to start, naming git push -u origin <branch>', async () => {
  const f = fakeSession();
  try {
    const r = new Runner(lanedProject('P01-S01'));
    r.claims = okClaims;
    const calls = [];
    r.gitCheck = (...a) => { calls.push(a); return { clean: true, pushed: true, behind: false,
      upstream: false, branch: 'lane-tyler', trunk: 'origin/main', behindTrunk: 0 }; };
    const seen = [];
    r.on('status', (d) => seen.push(d));
    r.start(); await flush();
    assert.strictEqual(f.calls.start, 0, 'no step may start with no upstream on a laned project');
    assert.deepStrictEqual(calls[0][1], { laned: true });
    const idle = seen.find((d) => d.state === 'idle');
    assert.ok(idle, `expected an idle finish, got ${JSON.stringify(seen)}`);
    assert.match(idle.detail, /git push -u origin lane-tyler/);
  } finally { f.restore(); }
});

test('laned + behind the trunk: one notice per run, naming the trunk, and the step starts', async () => {
  const f = fakeSession();
  try {
    const r = new Runner(lanedProject('P01-S01'));
    r.claims = okClaims;
    r.gitCheck = () => ({ clean: true, pushed: true, behind: false,
      upstream: true, branch: 'lane-tyler', trunk: 'origin/trunk', behindTrunk: 3 });
    const seen = [], notices = [];
    r.on('status', (d) => seen.push(d));
    r.on('notice', (n) => notices.push(n.text));
    r.start(); await flush();
    assert.strictEqual(f.calls.start, 1, 'behind the trunk must never block');
    r._runNext(); await flush(); // a second step boundary in the same run
    assert.strictEqual(notices.length, 1, 'the warning fires once per run');
    assert.match(notices[0], /trunk has 3 commits this branch doesn't — pull trunk if the plan or contracts changed/);
    assert.ok(!seen.some((d) => /commits this branch/.test(d.detail || '')), 'never a status, which the next one overwrites');
  } finally { f.restore(); }
});

test('solo: gitCheck called exactly as before, no laned checks, step runs', async () => {
  const project = tempProject('P01-S01');
  const f = fakeSession();
  try {
    const r = new Runner(project);
    const calls = [];
    r.gitCheck = (...a) => { calls.push(a); return { clean: true, pushed: true, behind: false }; };
    const seen = [];
    r.on('status', (d) => seen.push(d));
    r.start(); await flush();
    assert.deepStrictEqual(calls, [[project.path]], 'solo makes today\'s one call, no laned option');
    assert.strictEqual(f.calls.start, 1);
    assert.ok(!seen.some((d) => /push -u origin|main has/.test(d.detail || '')));
  } finally { f.restore(); }
});

for (const trunk of ['main', 'trunk']) test(`gitState laned on real repos, trunk named ${trunk}: no upstream, branch name, commits behind`, async () => {
  const { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-laned-'));
  const run = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  run(origin, 'init', '-q', '-b', trunk);
  run(origin, 'config', 'user.email', 't@example.com');
  run(origin, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(origin, 'a.txt'), 'x');
  run(origin, 'add', '-A');
  run(origin, 'commit', '-qm', 'init');
  run(root, 'clone', '-q', origin, 'clone');
  const clone = path.join(root, 'clone');
  run(clone, 'checkout', '-qb', 'lane-tyler');
  for (const n of ['b', 'c']) {
    fs.writeFileSync(path.join(origin, `${n}.txt`), n);
    run(origin, 'add', '-A');
    run(origin, 'commit', '-qm', n);
  }
  const s = await gitState(clone, { laned: true }); // the one fetch pulls the trunk forward
  assert.strictEqual(s.upstream, false);
  assert.strictEqual(s.branch, 'lane-tyler');
  assert.strictEqual(s.trunk, `origin/${trunk}`);
  assert.strictEqual(s.behindTrunk, 2);
  assert.strictEqual(s.behind, false, 'no upstream still never blocks the solo freshness guard');
});

test('trunkRef falls back to origin/main when git records no default branch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-notrunk-'));
  assert.strictEqual(await trunkRef(dir), 'origin/main');
});

// P33-S04 (§Auto-pull, D-170): real git against a local bare remote. `mine` runs; `theirs` is the
// other driver, who lands two commits, the second one moving NEXT to P01-S02.
function twoClones() {
  const { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-pull-'));
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
  const mine = path.join(root, 'mine'), theirs = path.join(root, 'theirs');
  const commit = (cwd, name, text) => {
    fs.writeFileSync(path.join(cwd, name), text);
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', name);
  };
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'theirs');
  git(theirs, 'checkout', '-qB', 'main');
  commit(theirs, 'PROGRESS.md', '## ▶ NEXT STEP\nNEXT: P01-S01\n');
  git(theirs, 'push', '-qu', 'origin', 'main');
  git(root, 'clone', '-q', 'origin.git', 'mine');
  const land = () => {
    commit(theirs, 'a.txt', 'theirs');
    commit(theirs, 'PROGRESS.md', '## ▶ NEXT STEP\nNEXT: P01-S02\n');
    git(theirs, 'push', '-q');
  };
  return { root, mine, theirs, git, commit, land };
}

// Start a run on `cwd` with the real gitState and pull; settle when a step starts or the run ends.
async function startReal(cwd, tweak = () => {}) {
  const f = fakeSession();
  const out = { pulls: 0, notices: [], ends: [], started: null };
  try {
    const r = new Runner({ id: cwd, path: cwd, name: 'tmp', model: '(default)', effort: '(default)', mode: 'auto' });
    const pull = r.gitPull;
    r.gitPull = (...a) => { out.pulls++; return pull(...a); };
    tweak(r);
    r.on('notice', (n) => out.notices.push(n.text));
    await new Promise((resolve) => {
      r._runStep = (step) => { out.started = step; resolve(); };
      r.on('status', (d) => { if (d.state === 'idle' || d.state === 'error') { out.ends.push(d.detail); resolve(); } });
      r.start();
    });
    r.stop();
    return out;
  } finally { f.restore(); }
}

test('auto-pull: only behind → pulled, one notice with the count, and the PULLED pointer runs', async () => {
  const c = twoClones();
  c.land();
  const out = await startReal(c.mine);
  assert.strictEqual(out.started, 'P01-S02', `the pointer is read after the pull: ${JSON.stringify(out)}`);
  assert.deepStrictEqual(out.notices, ['Pulled 2 commits']);
  assert.strictEqual(out.pulls, 1);
  assert.strictEqual(c.git(c.mine, 'rev-parse', 'HEAD'), c.git(c.theirs, 'rev-parse', 'HEAD'));
});

test('auto-pull: a clone that is not behind makes no pull call', async () => {
  const out = await startReal(twoClones().mine);
  assert.strictEqual(out.started, 'P01-S01');
  assert.strictEqual(out.pulls, 0);
  assert.deepStrictEqual(out.notices, []);
});

test('auto-pull: behind and dirty → no pull, says commit or discard, the change is untouched', async () => {
  const c = twoClones();
  c.land();
  fs.writeFileSync(path.join(c.mine, 'wip.txt'), 'wip');
  const head = c.git(c.mine, 'rev-parse', 'HEAD');
  const out = await startReal(c.mine);
  assert.strictEqual(out.started, null);
  assert.strictEqual(out.pulls, 0);
  assert.match(out.ends[0], /^Behind the remote .*commit or discard your changes, then Start again\.$/);
  assert.strictEqual(c.git(c.mine, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(fs.readFileSync(path.join(c.mine, 'wip.txt'), 'utf8'), 'wip');
});

test('auto-pull: diverged → no pull, today\'s text', async () => {
  const c = twoClones();
  c.land();
  c.commit(c.mine, 'b.txt', 'mine');
  const out = await startReal(c.mine);
  assert.strictEqual(out.started, null);
  assert.strictEqual(out.pulls, 0);
  assert.strictEqual(out.ends[0], 'Behind the remote — someone else pushed work this clone does not have. '
    + 'This branch has also diverged (it has local commits that are not pushed), so '
    + '`git pull --ff-only` cannot succeed — rebase or merge them yourself, then Start again.');
});

test('auto-pull: the pull fails → today\'s refusal plus git\'s last line, no notice', async () => {
  const c = twoClones();
  c.land();
  // The remote goes away between the freshness fetch and the pull.
  const out = await startReal(c.mine, (r) => {
    const check = r.gitCheck;
    r.gitCheck = async (...a) => {
      const s = await check(...a);
      fs.renameSync(path.join(c.root, 'origin.git'), path.join(c.root, 'gone.git'));
      return s;
    };
  });
  assert.strictEqual(out.started, null);
  assert.strictEqual(out.pulls, 1);
  assert.deepStrictEqual(out.notices, []);
  assert.match(out.ends[0], /^Behind the remote .*Run `git pull --ff-only`, then Start again\. \(git: fatal: .+\)$/);
});

test('auto-pull: a Stop during the pull starts nothing', async () => {
  const f = fakeSession();
  try {
    const r = new Runner(tempProject('P01-S01'));
    r.gitCheck = (_cwd, { fetch = true } = {}) => ({ clean: true, pushed: true, behind: fetch });
    let done;
    r.gitPull = () => new Promise((resolve) => { done = resolve; });
    const notices = [];
    r.on('notice', (n) => notices.push(n.text));
    r.start(); await flush();
    r.stop(); r.stop(); await flush(); // the second Stop is the hard halt (D-057)
    done({ pulled: 1 }); await flush();
    assert.strictEqual(f.calls.start, 0);
    assert.deepStrictEqual(notices, []);
  } finally { f.restore(); }
});

// P33-S12 (§Project key, D-169). What git itself was asked, in order: its trace names every process, and a
// process git started has a "/" in its sid.
async function gitCalls(run) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-trace-')), 'trace.json');
  process.env.GIT_TRACE2_EVENT = log;
  try { await run(); } finally { delete process.env.GIT_TRACE2_EVENT; }
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((e) => e.event === 'start' && !e.sid.includes('/')).map((e) => e.argv.slice(1).join(' '));
}

test('a top-level project makes exactly the git calls it made before P33-S12; a key adds `-- .` and nothing else', async () => {
  const { mine } = twoClones();
  const status = 'status --porcelain', ahead = 'rev-list --count @{u}..HEAD', behind = 'rev-list --count HEAD..@{u}';
  const calls = (o) => gitCalls(() => gitState(mine, o));
  assert.deepStrictEqual(await calls(), [status, 'fetch --quiet', ahead, behind]);
  assert.deepStrictEqual(await calls({ fetch: false }), [status, ahead, behind]);
  assert.deepStrictEqual(await calls({ fetch: false, stepEnd: true }), [status, ahead, behind]);
  const laned = await calls({ fetch: false, laned: true });
  assert.deepStrictEqual(laned.slice(0, 3), [status, ahead, behind]);
  assert.ok(!laned.some((c) => c.includes('-- .')), laned.join(' | '));
  assert.deepStrictEqual(await calls({ fetch: false, key: 'api' }), [`${status} -- .`, ahead, behind]);
  assert.deepStrictEqual(await calls({ fetch: false, key: 'api', stepEnd: true }), [`${status} -- .`, `${ahead} -- .`, behind]);
});

// Two projects in one real repo, the real runner (scripts/subfolder-smoke.js).
test('at Start a neighbour\'s unsaved file stops nothing; its unpushed commit still means diverged; the project\'s own file stops it', async () => {
  const rows = await measure(ROWS.filter((r) => ['4a', '4b', '4e', '4f'].includes(r.n)));
  assert.strictEqual(rows.length, 4);
  for (const r of rows) assert.ok(r.ok, `${r.n} ${r.name}: ${r.error || r.saw}`);
});
