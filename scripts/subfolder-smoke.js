// P33-S10 — what a project in a SUBFOLDER of its repo meets, measured on a throwaway repo.
//   node scripts/subfolder-smoke.js
// Builds, under the system temp folder, a bare repo as the remote and two clones of it. The repo holds two
// small master-plan projects, `api` and `web app` (a space in its name), with the same step ids and the same
// two drivers. The REAL src/ modules run on them; a stub stands in for the agent session, so nothing here
// starts Claude or Codex, touches a network or spends usage.
// Each row prints `ok` or `BREAKS`. Exit 1 only when a row could not be measured.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { make } = require('./adaptive-smoke');
const session = require('../src/session');
const claims = require('../src/claims');
const lanes = require('../src/lanes');
const presence = require('../src/presence');
const { projectId } = require('../src/presence-id');
const { readPointer } = require('../src/progress');
const { Runner, gitState, pullFfOnly } = require('../src/runner');

const API = 'api', WEB = 'web app';
const S1 = 'P01-S01', S2 = 'P01-S02';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const trySh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
};

// → { root, a, b, dir(clone, project), clean() }. In `api` lane bo is on step 1 and ann on step 2; in
// `web app` it is the other way round, so a reader that opens the wrong file gives a visibly wrong answer.
function build() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-subfolder-')));
  const at = (name) => path.join(root, name);
  fs.cpSync(remoteTemplate(), at('remote.git'), { recursive: true });
  for (const c of ['a', 'b']) {
    sh(root, 'clone', '-q', '-c', 'core.autocrlf=false', '-c', `user.name=driver-${c}`,
      '-c', `user.email=driver-${c}@example.invalid`, 'remote.git', c);
  }
  return { root, a: at('a'), b: at('b'), dir: (clone, project) => path.join(root, clone, project),
    clean: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }) };
}

// The bare repo, made once a process and copied for each build: its two fixtures cost twelve child processes.
let template = null;
function remoteTemplate() {
  if (template) return template;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-subfolder-'));
  process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const seed = path.join(tmp, 'seed');
  for (const [name, ann, bo] of [[API, S2, S1], [WEB, S1, S2]]) {
    const dir = make(path.join(seed, name));
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true }); // one repo, at the top
    edit(dir, (t) => t.replace(/^NEXT: .*$/m, `NEXT[ann]: ${ann}\nNEXT[bo]: ${bo}`)
      .replace('## Board — PLAN-01 (active)\n', '$&Drivers: ann · bo — relay.\n'));
  }
  sh(seed, 'init', '-q', '-b', 'main');
  sh(seed, '-c', 'core.autocrlf=false', 'add', '-A');
  sh(seed, '-c', 'user.name=seed', '-c', 'user.email=seed@example.invalid', 'commit', '-q', '-m', 'two projects');
  sh(tmp, 'clone', '-q', '--bare', 'seed', 'remote.git');
  return (template = path.join(tmp, 'remote.git'));
}

function edit(dir, f) {
  const p = path.join(dir, 'PROGRESS.md');
  fs.writeFileSync(p, f(fs.readFileSync(p, 'utf8')));
}
const setNext = (dir, lane, v) => edit(dir, (t) => t.replace(new RegExp(`^NEXT\\[${lane}\\]:.*$`, 'm'), () => `NEXT[${lane}]: ${v}`));
const setDone = (dir, step) => edit(dir, (t) => t.replace(new RegExp(`^(\\| ${step} .*\\| )⬜ \\| \\|$`, 'm'), '$1✅ | 2026-12-26 · abc1234 |'));
const commit = (dir, msg) => { sh(dir, 'add', '--', '.'); sh(dir, 'commit', '-q', '-m', msg); };
const land = (dir, msg) => { commit(dir, msg); sh(dir, 'push', '-q'); };
const scratch = (dir, text = 'half-done work\n') => fs.writeFileSync(path.join(dir, 'scratch.txt'), text);

// The real Runner on one project until it ends, needs a person, or would start a session. `work(cwd)` plays
// the agent's turn; without it the run is aborted where the session would start, so its claim stays.
// `opts.git` replaces the two git checks, for a row that tries a rule src/ does not have yet.
const live = new Map();
Object.assign(session, { defaultSend() {}, interrupt() {}, currentSessionId: () => 'stub', stop() {}, chat() {},
  start(args, hooks) { live.get(args.id)(args, hooks); return {}; } });
async function drive(cwd, lane, { host = `pc-${lane}`, work = null, git = null } = {}) {
  const real = os.hostname;
  os.hostname = () => host; // the claim's `host`; rows run one at a time
  try {
    return await new Promise((resolve) => {
      const r = new Runner({ id: `${cwd}#${lane}#${host}`, path: cwd, name: path.basename(cwd), lane, engine: 'claude',
        model: '(default)', effort: '(default)', mode: 'auto' });
      r.finalizeMs = 0;
      if (git) r.gitCheck = git;
      const res = { said: [], notices: [], sessions: [] };
      const end = (state, detail) => { if (!res.end) resolve(Object.assign(res, { end: state, detail })); };
      live.set(r.id, async (args, hooks) => {
        res.sessions.push({ step: r.currentStep, cwd: args.cwd });
        if (!work) return r.abort('idle', 'session would start');
        await work(cwd);
        hooks.send('session:message', { msg: { type: 'result' } });
      });
      r.on('notice', (n) => res.notices.push(n.text));
      r.on('status', (s) => { res.said.push(s.detail); if (s.state === 'needs-you') { end('needs-you', s.detail); r.abort(); } });
      r.on('done', (d) => end(d.state, d.detail));
      r.start();
    });
  } finally { os.hostname = real; }
}
const started = (r) => r.sessions.length > 0;

// A finished step: the lane's pointer moves to `none`, committed from the project folder and pushed.
const closeOut = (lane) => async (cwd) => { setNext(cwd, lane, 'none'); land(cwd, `${S1}: done`); };

// ---- the rows ---- each → { ok, saw }. `n` is the assumption's number in research 45 §2.
const ROWS = [
  { n: '1', name: 'The pointer, and where the session runs', async run(s) {
    const cwd = s.dir('a', WEB), r = await drive(cwd, 'ann');
    const at = r.sessions[0] || {};
    return { ok: readPointer(cwd, 'ann') === S1 && at.step === S1 && at.cwd === cwd,
      saw: `reads ${readPointer(cwd, 'ann')}; the session starts in "${path.relative(s.a, at.cwd || s.a)}"` };
  } },
  { n: '2a', name: 'Same step id, two projects, two drivers', async run(s) {
    await drive(s.dir('a', WEB), 'ann');
    const r = await drive(s.dir('b', API), 'bo');
    return { ok: started(r), saw: started(r) ? 'both start' : r.detail };
  } },
  { n: '2b', name: 'Same step id, two projects, one driver on one PC', async run(s) {
    setNext(s.dir('b', API), 'ann', S1); land(s.dir('b', API), 'ann takes step 1 in api');
    let second;
    const first = await drive(s.dir('a', WEB), 'ann', { host: 'pc', work: async (cwd) => {
      second = await drive(s.dir('b', API), 'ann', { host: 'pc' }); // while the first is at work
      sh(cwd, 'pull', '-q', '--ff-only');
      await closeOut('ann')(cwd);
    } });
    const lost = first.said.find((t) => /changed hands/.test(t));
    return { ok: !lost && started(second), saw: lost || 'both keep their claim' };
  } },
  { n: '3', name: 'The presence id', async run(s) {
    const [x, y] = [projectId(s.dir('a', API)), projectId(s.dir('a', WEB))];
    return { ok: x !== y, saw: x === y ? 'one id for both projects' : 'two ids' };
  } },
  { n: '4a', name: "A neighbour's unsaved file, at Start, level with the remote", async run(s) {
    scratch(s.dir('a', WEB));
    const r = await drive(s.dir('a', API), 'bo');
    return { ok: started(r), saw: started(r) ? 'starts' : r.detail };
  } },
  { n: '4b', name: "A neighbour's unsaved file, at Start, behind the remote", async run(s) {
    scratch(s.dir('b', API)); land(s.dir('b', API), 'news'); // somebody pushed
    scratch(s.dir('a', WEB));
    const r = await drive(s.dir('a', API), 'bo');
    return { ok: started(r), saw: started(r) ? `starts (${r.notices.join('; ')})` : r.detail };
  } },
  { n: '4c', name: "A neighbour's unsaved file, when a step ends", async run(s) {
    scratch(s.dir('a', WEB));
    const r = await drive(s.dir('a', API), 'bo', { work: closeOut('bo') });
    return { ok: r.end === 'done', saw: r.detail };
  } },
  { n: '4d', name: "A neighbour's unpushed commit, when a step ends", async run(s) {
    const r = await drive(s.dir('a', API), 'bo', { work: async (cwd) => {
      await closeOut('bo')(cwd);
      scratch(s.dir('a', WEB)); commit(s.dir('a', WEB), 'web app: not pushed yet');
    } });
    return { ok: r.end === 'done', saw: r.detail };
  } },
  { n: '5a', name: "The other lane, on its branch", async run(s) {
    const theirs = s.dir('b', API);
    sh(s.b, 'checkout', '-q', '-b', 'bo/PLAN-01');
    setDone(theirs, S1); setNext(theirs, 'bo', S2); commit(theirs, 'S01 done');
    sh(s.b, 'push', '-q', '-u', 'origin', 'bo/PLAN-01'); sh(s.a, 'fetch', '-q');
    const [l] = (await lanes.readLanes(s.dir('a', API), 'ann')).lanes;
    return { ok: l.state === 'found' && l.next === S2, saw: `${l.lane}: ${l.state}, next ${l.next}` };
  } },
  { n: '5b', name: 'The other lane, when the repo has a PROGRESS.md at its top too', async run(s) {
    fs.copyFileSync(path.join(s.dir('b', WEB), 'PROGRESS.md'), path.join(s.b, 'PROGRESS.md'));
    sh(s.b, 'checkout', '-q', '-b', 'bo/PLAN-01');
    land0(s.b, 'an index at the top'); sh(s.a, 'fetch', '-q');
    const [l] = (await lanes.readLanes(s.dir('a', API), 'ann')).lanes;
    const right = readPointer(s.dir('b', API), 'bo');
    return { ok: l.next === right, saw: `${l.lane}: next ${l.next}; its real pointer is ${right}` };
  } },
  { n: '5c', name: '"Your wait is over", the step done on the trunk', async run(s) {
    setDone(s.dir('b', API), S1); land(s.dir('b', API), 'S01 done'); sh(s.a, 'fetch', '-q');
    const over = await lanes.stepDoneElsewhere(s.dir('a', API), 'ann', S1);
    return { ok: over, saw: over ? 'told' : 'never told' };
  } },
  { n: '6', name: 'One lane, PLAN-01 in both projects: the branch name', async run(s) {
    for (const [clone, project] of [['a', API], ['b', WEB]]) {
      sh(s[clone], 'checkout', '-q', '-b', 'bo/PLAN-01');
      scratch(s.dir(clone, project)); commit(s.dir(clone, project), `bo on ${project}`);
    }
    sh(s.a, 'push', '-q', '-u', 'origin', 'bo/PLAN-01');
    const p = trySh(s.b, 'push', '-u', 'origin', 'bo/PLAN-01');
    return { ok: p.code === 0, saw: p.code ? `the second push: ${(/! \[rejected\].*/.exec(p.out) || [p.out])[0].replace(/\s+/g, ' ')}` : 'both push' };
  } },
  { n: '7a', name: 'plan_check.py, run from the project folder', async run(s) {
    const r = check(s.dir('a', WEB));
    return { ok: r.code === 0, saw: r.last };
  } },
  { n: '7b', name: "plan_check.py after a neighbour's three commits", async run(s) {
    edit(s.dir('a', API), (t) => t.replace(/^Updated:.*$/m, `$& · HEAD: ${sh(s.a, 'rev-parse', '--short', 'HEAD')}`));
    commit(s.dir('a', API), 'api closes out');
    for (const i of [1, 2, 3]) { scratch(s.dir('a', WEB), `${i}\n`); commit(s.dir('a', WEB), `web app ${i}`); }
    const r = check(s.dir('a', API));
    const warn = r.out.split(/\r?\n/).find((l) => /staleness/.test(l));
    return { ok: !warn, saw: warn ? warn.replace(/\s*\|\s*/g, ' | ').replace(/sha \w+/, 'sha <sha>') : 'quiet' };
  } },
  { n: '8', name: '`git add -A` run from the project folder', async run(s) {
    scratch(s.dir('a', API)); scratch(s.dir('a', WEB));
    sh(s.dir('a', API), 'add', '-A');
    const all = sh(s.a, 'diff', '--cached', '--name-only').split('\n');
    sh(s.a, 'reset', '-q'); sh(s.dir('a', API), 'add', '--', '.');
    const own = sh(s.a, 'diff', '--cached', '--name-only').split('\n');
    return { ok: all.length === 1, saw: `stages ${all.join(' and ')}; \`git add -- .\` stages ${own.join(' and ')}` };
  } },
];

// The rules PLAN-33 §5 froze, tried by hand before S11 to S13 build them. Not today's behaviour.
const scopedGit = async (cwd, o) => ({ ...await gitState(cwd, o),
  clean: sh(cwd, 'status', '--porcelain', '--', '.') === '',
  pushed: sh(cwd, 'rev-list', '--count', '@{u}..HEAD', '--', '.') === '0' });
const RULES = [
  { n: 'R1', name: 'refs/claims-in/<key>/<step> beside refs/claims/<step>', async run(s) {
    const mine = sh(s.a, 'commit-tree', claims.EMPTY_TREE, '-m', 'x');
    const refs = [`refs/claims/${S1}`, `refs/claims-in/api-1/${S1}`, `refs/claims-in/web-app-2/${S1}`];
    const codes = refs.map((r) => trySh(s.a, 'push', `--force-with-lease=${r}:`, 'origin', `${mine}:${r}`).code);
    return { ok: codes.every((c) => c === 0), saw: codes.every((c) => c === 0) ? 'all three taken' : `exit codes ${codes}` };
  } },
  { n: 'R2', name: 'The step-free notice (src/presence.js), with the new claim ref', async run(s) {
    const mine = sh(s.a, 'commit-tree', claims.EMPTY_TREE, '-m', 'x');
    sh(s.a, 'push', '-q', 'origin', `${mine}:refs/claims-in/api-1/${S1}`);
    const free = presence.claimFree(s.dir('b', API), S1);
    return { ok: free === false, saw: free ? 'says "free" while the step is held' : 'sees the claim' };
  } },
  { n: 'R3', name: 'The presence id <remote>#<key>, key with a space, on the real server', async run(s) {
    const id = `${projectId(s.dir('a', WEB))}#${WEB}`;
    const { createServer } = require('../presence-server/server');
    const srv = createServer({ token: 't' });
    await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
    const cfg = { url: `http://127.0.0.1:${srv.address().port}`, token: 't' };
    const as = (user) => ({ ctx: { cfg, project: id, user } });
    const sent = await presence.heartbeat({ state: 'running', step: S1 }, as('ann'));
    const seen = await presence.peers(as('bo'));
    srv.closeAllConnections(); await new Promise((r) => { srv.close(r); });
    return { ok: sent === true && seen.length === 1 && seen[0].step === S1, saw: `beat ${sent}, peers ${JSON.stringify((seen || []).map((p) => p.user))}` };
  } },
  { n: 'R4', name: 'Start with scoped git answers: neighbour unsaved, clone behind', async run(s) {
    scratch(s.dir('b', API)); land(s.dir('b', API), 'news');
    scratch(s.dir('a', WEB));
    const r = await drive(s.dir('a', API), 'bo', { git: scopedGit });
    return { ok: started(r), saw: started(r) ? `starts (${r.notices.join('; ')})` : r.detail };
  } },
  { n: 'R5', name: 'Start with scoped git answers: neighbour unpushed, clone behind (diverged)', async run(s) {
    scratch(s.dir('b', API)); land(s.dir('b', API), 'news');
    scratch(s.dir('a', WEB)); commit(s.dir('a', WEB), 'web app: not pushed yet');
    const r = await drive(s.dir('a', API), 'bo', { git: scopedGit });
    const pull = await pullFfOnly(s.dir('a', API));
    return { ok: /diverged/.test(r.detail), saw: `${r.detail} | by hand: ${pull.error || 'pulled'}` };
  } },
  { n: 'R6', name: '<trunk>:<prefix>/PROGRESS.md, folder opened in another letter case', async run(s) {
    const show = (cwd) => {
      const prefix = sh(cwd, 'rev-parse', '--show-prefix').replace(/\/$/, '');
      return { prefix, code: trySh(cwd, 'show', `origin/main:${prefix}/PROGRESS.md`).code };
    };
    const right = show(s.dir('a', WEB));
    if (process.platform !== 'win32') return { ok: right.code === 0, saw: 'the right case reads; the other case is another folder here' };
    const other = show(s.dir('a', WEB.toUpperCase()));
    return { ok: right.code === 0 && other.code === 0, saw: `"${right.prefix}" ${right.code ? 'fails' : 'reads'}, "${other.prefix}" ${other.code ? 'fails' : 'reads'}` };
  } },
];

const land0 = (top, msg) => { sh(top, 'add', '-A'); sh(top, 'commit', '-q', '-m', msg); sh(top, 'push', '-q', '-u', 'origin', 'HEAD'); };
function check(cwd) {
  const r = spawnSync('python', ['planning/tools/plan_check.py'],
    { cwd, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  return { code: r.status, out: r.stdout, last: r.stdout.trim().split(/\r?\n/).pop() };
}

// Every row on its own fresh repo. → [{ n, name, ok, saw }]; a row that throws carries `error` instead.
async function measure(rows = ROWS) {
  const out = [];
  for (const { n, name, run } of rows) {
    const s = build();
    try { out.push({ n, name, ...await run(s) }); } catch (e) { out.push({ n, name, error: String((e && e.stderr) || (e && e.stack) || e).trim() }); }
    finally { s.clean(); }
  }
  return out;
}

async function main() {
  let bad = 0;
  for (const [title, rows] of [['Today', ROWS], ['The rules of PLAN-33 §5, tried by hand', RULES]]) {
    console.log(`\n${title}`);
    for (const r of await measure(rows)) {
      if (r.error) bad++;
      console.log(`${r.n.padEnd(3)} ${(r.error ? 'ERROR' : r.ok ? 'ok' : 'BREAKS').padEnd(6)} ${r.name}\n           ${r.error || r.saw}`);
    }
  }
  return bad ? 1 : 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { build, drive, measure, ROWS, RULES };
