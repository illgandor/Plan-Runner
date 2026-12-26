// The proof that a project works in a SUBFOLDER of its repo, on a throwaway repo (measured by P33-S10, fixed by S11 to S14).
//   node scripts/subfolder-smoke.js
// Builds, under the system temp folder, a bare repo as the remote and two clones of it. The repo holds two
// small master-plan projects, `api` and `web app` (a space in its name), with the same step ids and the same
// two drivers. The REAL src/ modules run on them; a stub stands in for the agent session, so nothing here
// starts Claude or Codex, touches a network or spends usage.
// Each row prints `ok` or `BREAKS`; any BREAKS is exit 1. test/subfolder-e2e.test.js runs the same rows.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { make } = require('./adaptive-smoke');
const session = require('../src/session');
const lanes = require('../src/lanes');
const presence = require('../src/presence');
const { projectId } = require('../src/presence-id');
const { readPointer } = require('../src/progress');
const { Runner } = require('../src/runner');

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
const live = new Map();
Object.assign(session, { defaultSend() {}, interrupt() {}, currentSessionId: () => 'stub', stop() {}, chat() {},
  start(args, hooks) { live.get(args.id)(args, hooks); return {}; } });
async function drive(cwd, lane, { host = `pc-${lane}`, work = null } = {}) {
  const real = os.hostname;
  os.hostname = () => host; // the claim's `host`; rows run one at a time
  try {
    return await new Promise((resolve) => {
      const r = new Runner({ id: `${cwd}#${lane}#${host}`, path: cwd, name: path.basename(cwd), lane, engine: 'claude',
        model: '(default)', effort: '(default)', mode: 'auto' });
      r.finalizeMs = 0;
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

// Lane bo as ann's clone sees it, in one project.
const laneOf = async (s, project) => (await lanes.readLanes(s.dir('a', project), 'ann')).lanes[0];
const closeOutTop = async (cwd) => { // only PROGRESS.md, so the neighbour's file stays unsaved
  setNext(cwd, 'bo', 'none'); sh(cwd, 'commit', '-q', '-m', `${S1}: done`, '--', 'PROGRESS.md'); sh(cwd, 'push', '-q');
};

// ---- the rows ---- each → { ok, saw }. `n` is the assumption's number in research 45 §2; `top` is the control.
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
  { n: '2c', name: 'One project, one step: its own PC, another PC, the step-free notice', async run(s) {
    const cwd = s.dir('a', WEB), other = s.dir('b', WEB);
    await drive(cwd, 'ann');
    const again = await drive(cwd, 'ann'); // a run that died: its claim is taken back
    const far = await drive(other, 'ann', { host: 'elsewhere' });
    const free = presence.claimFree(other, S1);
    return { ok: started(again) && /claimed by ann/.test(far.detail) && free === false,
      saw: `again: ${started(again) ? 'starts' : again.detail} | elsewhere: ${far.detail} | step-free notice: ${free === false ? 'held' : 'free'}` };
  } },
  { n: '3', name: 'The presence id', async run(s) {
    const [x, y] = [projectId(s.dir('a', API)), projectId(s.dir('a', WEB))];
    return { ok: x !== y, saw: x === y ? 'one id for both projects' : 'two ids' };
  } },
  { n: '3b', name: 'The presence id, with a space in it, on the real server', async run(s) {
    const id = projectId(s.dir('a', WEB));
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
  { n: '4e', name: "A neighbour's unpushed commit, at Start, behind the remote (diverged)", async run(s) {
    scratch(s.dir('b', API)); land(s.dir('b', API), 'news');
    scratch(s.dir('a', WEB)); commit(s.dir('a', WEB), 'web app: not pushed yet');
    const r = await drive(s.dir('a', API), 'bo');
    return { ok: !started(r) && /diverged/.test(r.detail), saw: r.detail || 'starts' };
  } },
  { n: '4f', name: "The project's own unsaved file, at Start, behind the remote: still stops", async run(s) {
    scratch(s.dir('b', WEB)); land(s.dir('b', WEB), 'news');
    fs.writeFileSync(path.join(s.dir('a', API), 'wip.txt'), 'wip\n');
    const r = await drive(s.dir('a', API), 'bo');
    return { ok: !started(r) && !r.notices.length && /uncommitted changes/.test(r.detail), saw: r.detail };
  } },
  { n: '4g', name: "The project's own unsaved file, then its own unpushed commit, when a step ends: still stops", async run(s) {
    const dirty = await drive(s.dir('a', API), 'bo', { work: async (cwd) => { await closeOut('bo')(cwd); scratch(cwd); } });
    const ahead = await drive(s.dir('b', WEB), 'ann', { work: async (cwd) => { setNext(cwd, 'ann', 'none'); commit(cwd, 'done'); } });
    return { ok: dirty.end === 'needs-you' && /uncommitted changes/.test(dirty.detail)
      && ahead.end === 'needs-you' && /not pushed/.test(ahead.detail), saw: `${dirty.detail} | ${ahead.detail}` };
  } },
  { n: '5a', name: 'The other lane, from its own project and not from the neighbour', async run(s) {
    const theirs = s.dir('b', API);
    setDone(theirs, S1); setNext(theirs, 'bo', 'none'); land(theirs, 'S01 done'); sh(s.a, 'fetch', '-q');
    const [x, y] = [await laneOf(s, API), await laneOf(s, WEB)];
    return { ok: x.next === 'none' && x.doneThere.join() === S1 && y.next === S2 && !y.doneThere.length,
      saw: `in api, bo: next ${x.next}, done [${x.doneThere}] | in web app, bo: next ${y.next}, done [${y.doneThere}]` };
  } },
  { n: '5b', name: 'The other lane, when the repo has a PROGRESS.md at its top too', async run(s) {
    fs.copyFileSync(path.join(s.dir('b', WEB), 'PROGRESS.md'), path.join(s.b, 'PROGRESS.md'));
    land0(s.b, 'an index at the top'); sh(s.a, 'fetch', '-q');
    const l = await laneOf(s, API), right = readPointer(s.dir('b', API), 'bo');
    return { ok: l.next === right, saw: `bo: next ${l.next}; its real pointer is ${right}` };
  } },
  { n: '5c', name: '"Your wait is over", the step done on the trunk', async run(s) {
    setDone(s.dir('b', API), S1); land(s.dir('b', API), 'S01 done'); sh(s.a, 'fetch', '-q');
    const over = await lanes.stepDoneElsewhere(s.dir('a', API), 'ann', S1);
    const other = await lanes.stepDoneElsewhere(s.dir('a', WEB), 'ann', S1); // same id, not done there
    return { ok: over && !other, saw: `${over ? 'told' : 'never told'}; the neighbour is ${other ? 'told too' : 'not told'}` };
  } },
  { n: '5d', name: 'The other lane, folder opened in another letter case', async run(s) {
    if (process.platform !== 'win32') return { ok: true, saw: 'not on Windows: another case is another folder' };
    const l = await laneOf(s, WEB.toUpperCase());
    return { ok: l.next === S2, saw: `bo: ${l.state}, next ${l.next}` };
  } },
  { n: '6', name: "One lane, PLAN-01 in both projects: the README's branch name", async run(s) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const rule = (/name the branch `([^`]+)`/.exec(text) || ['', 'bo/PLAN-01'])[1];
    const branch = (project) => rule.replace('<lane>', 'bo').replace('<project>', project.replace(' ', '-')).replace('NN', '01');
    for (const [clone, project] of [['a', API], ['b', WEB]]) {
      sh(s[clone], 'checkout', '-q', '-b', branch(project));
      scratch(s.dir(clone, project)); commit(s.dir(clone, project), `bo on ${project}`);
    }
    sh(s.a, 'push', '-q', '-u', 'origin', branch(API));
    const p = trySh(s.b, 'push', '-u', 'origin', branch(WEB));
    return { ok: p.code === 0, saw: p.code ? `the second push: ${(/! \[rejected\].*/.exec(p.out) || [p.out])[0].replace(/\s+/g, ' ')}` : `both push: ${branch(API)}, ${branch(WEB)}` };
  } },
  { n: '7a', name: 'plan_check.py, run from the project folder', async run(s) {
    const r = check(s.dir('a', WEB));
    return { ok: r.code === 0, saw: r.last };
  } },
  { n: '7b', name: "plan_check.py: a neighbour's three commits are not this project's, its own three are", async run(s) {
    edit(s.dir('a', API), (t) => t.replace(/^Updated:.*$/m, `$& · HEAD: ${sh(s.a, 'rev-parse', '--short', 'HEAD')}`));
    commit(s.dir('a', API), 'api closes out');
    const after = (project) => {
      for (const i of [1, 2, 3]) { scratch(s.dir('a', project), `${i}\n`); commit(s.dir('a', project), `${project} ${i}`); }
      return (/is \d+ commits behind/.exec(check(s.dir('a', API)).out) || ['quiet'])[0];
    };
    const [theirs, own] = [after(WEB), after(API)];
    return { ok: theirs === 'quiet' && own === 'is 4 commits behind', saw: `after theirs: ${theirs} | after its own: ${own}` };
  } },
  { n: '8', name: "The skill's own git commands, run from the project folder", async run(s) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'resources', 'skills', 'next-step', 'SKILL.md'), 'utf8');
    const said = (re) => (re.exec(text) || ['', 'nothing'])[1];
    const [status, add] = [said(/Also run `git (status[^`]*)`/), said(/Stage only[^`]*`git (add[^`]*)`/)];
    scratch(s.dir('a', API)); scratch(s.dir('a', WEB));
    const listed = trySh(s.dir('a', API), ...status.replace('status', 'status --porcelain').split(' ')).out;
    trySh(s.dir('a', API), ...add.split(' '));
    const staged = sh(s.a, 'diff', '--cached', '--name-only');
    return { ok: listed === '?? api/scratch.txt' && staged === 'api/scratch.txt', saw: `git ${status}: ${listed} | git ${add}: ${staged}` };
  } },
  { n: 'top', name: "A project at its repo's top: the names, the checks and the view it always had", async run(s) {
    fs.cpSync(s.dir('b', API), s.b, { recursive: true });
    land0(s.b, 'a project at the top'); sh(s.a, 'pull', '-q', '--ff-only');
    await drive(s.a, 'bo');
    const refs = sh(s.a, 'ls-remote', 'origin', 'refs/claims*').split(/\s+/).filter((x) => x.startsWith('refs/')).join();
    const id = projectId(s.a);
    scratch(s.dir('a', WEB)); // the whole repo is this project's, so unsaved work anywhere holds its step
    const r = await drive(s.a, 'bo', { work: closeOutTop });
    sh(s.b, 'checkout', '-q', '-b', 'bo/PLAN-01');
    setNext(s.b, 'bo', S2); land0(s.b, 'bo moves on, on his branch'); sh(s.a, 'fetch', '-q');
    const l = await laneOf(s, '.');
    return { ok: refs === `refs/claims/${S1}` && !id.includes('#') && r.end === 'needs-you' && /uncommitted changes/.test(r.detail)
      && l.ref === 'origin/bo/PLAN-01' && l.next === S2, saw: `${refs} | ${id.includes('#') ? 'id has a key' : 'plain id'} | ${r.detail} | bo: next ${l.next} (${l.ref})` };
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
  for (const r of await measure()) {
    const word = r.error ? 'ERROR' : r.ok ? 'ok' : 'BREAKS';
    if (word === 'ERROR' || word === 'BREAKS') bad++;
    console.log(`${r.n.padEnd(3)} ${word.padEnd(6)} ${r.name}\n           ${r.error || r.saw}`);
  }
  return bad ? 1 : 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { build, drive, measure, ROWS };
