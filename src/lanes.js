// P26-S05 (D-117): where the OTHER lanes stand, read from their pushed branches (a subfolder
// project: from the trunk) — CONTRACTS §Lane view.
// Read only: never writes a file, never checks out a ref, never fetches. It reads what the runner's
// (or wait-watch.js's) own fetch already left in origin/*. Every git failure becomes that lane's quiet
// 'unreadable' state; nothing here throws into the runner or the panel.
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { progressPath } = require('./progress');
const { lanePointerRe } = require('./constants');
const { projectKey } = require('./project-key');

const GIT_TIMEOUT_MS = 10000;

// Every `NEXT[<lane>]:` name in a PROGRESS.md, in file order.
function laneNames(text) {
  return [...new Set([...String(text).matchAll(/^NEXT\[([^\]]+)\]:/gm)].map((m) => m[1].trim()))];
}

// The active plan from the Dashboard row `| PLAN-NN | slug | 🔵 ACTIVE | d/T |` → { nn, total }.
function activePlan(text) {
  const m = String(text).match(/^\|\s*PLAN-(\d+)\s*\|[^\n]*ACTIVE[^\n]*?\|\s*(\d+)\s*\/\s*(\d+)/m);
  return m ? { nn: m[1], total: +m[3] } : null;
}

// Board rows of plan NN whose status cell is ✅ (or owner-gated 👤✅), as step ids.
function doneSteps(text, nn) {
  const out = new Set();
  for (const m of String(text).matchAll(/^\|\s*(P(\d+)-S\w+)\s*\|([^\n]*)$/gm)) {
    if (+m[2] === +nn && m[3].split('|').some((c) => /^(👤)?✅$/.test(c.trim()))) out.add(m[1]);
  }
  return out;
}

// → git(args): resolves to stdout or throws, `skip` telling a clean "no such path/ref" from a real failure.
function gitIn(dir, { bin = 'git', exec = promisify(execFile), timeout = GIT_TIMEOUT_MS } = {}) {
  return async (args) => {
    try {
      return (await exec(bin, args, { cwd: dir, timeout, windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout;
    } catch (e) {
      // A plain non-zero exit (missing path / ref) is skippable; no binary or a timeout is not.
      throw Object.assign(new Error('git failed'), { skip: typeof (e && e.code) === 'number' && !e.killed });
    }
  };
}

// The remote's default branch as `origin/<name>` (§Kept warning, D-172); `origin/main` when git has
// no record of one. Local read, no network.
async function trunkRef(dir) {
  try {
    return (await gitIn(dir)(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim() || 'origin/main';
  } catch { return 'origin/main'; }
}

// The project's PROGRESS.md as it stands on a ref, or null when the ref or the file is not there.
// `prefix` is projectKey(dir).prefix, '' for a project at its repo's top.
async function showProgress(git, ref, prefix = '') {
  try { return await git(['show', `${ref}:${prefix && prefix + '/'}PROGRESS.md`]); } catch (e) {
    if (e && e.skip) return null; throw e;
  }
}

// One lane's record. `git` resolves to stdout or throws; `{ skip: true }` on the error means a
// clean "no such path/ref" (exit code), anything else (no binary, timeout) is unreadable.
async function readLane(git, lane, nn, hereDone) {
  const l = lane.toLowerCase();
  const rec = { lane, state: 'no-branch', ref: null, updatedAt: null, next: null, doneThere: [] };
  try {
    const listed = (await git(['for-each-ref', '--sort=-committerdate',
      '--format=%(refname:short)%09%(committerdate:unix)', `refs/remotes/origin/${l}`]))
      .split(/\r?\n/).filter(Boolean).map((row) => {
        const [ref, t] = row.split('\t');
        return { ref, updatedAt: +t * 1000 };
      });
    const exact = listed.find((r) => r.ref === `origin/${l}/PLAN-${nn}`);
    const candidates = exact ? [exact] : listed;
    for (const c of candidates) {
      const text = await showProgress(git, c.ref);
      if (text == null) continue;
      const pointer = text.match(lanePointerRe(lane));
      const plan = activePlan(text);
      if (!exact && (!pointer || !plan || +plan.nn !== +nn)) continue;
      const there = doneSteps(text, nn);
      return Object.assign(rec, {
        state: 'found', ref: c.ref, updatedAt: c.updatedAt, next: pointer ? pointer[1].trim() : null,
        doneThere: [...there].filter((id) => !hereDone.has(id)), _done: there,
      });
    }
    return rec;
  } catch {
    return Object.assign(rec, { state: 'unreadable' });
  }
}

// D-173: every other lane of a SUBFOLDER project, from the trunk's copy of its own PROGRESS.md. Lane
// branches are not searched: plan numbers repeat between the projects of one repo, so a branch name
// does not say whose it is. `updatedAt` is the trunk's last commit to that file, not a neighbour's.
async function readTrunkLanes(git, dir, prefix, others, nn, hereDone) {
  const ref = await trunkRef(dir);
  try {
    const text = await showProgress(git, ref, prefix);
    if (text == null) throw new Error('not on the trunk');
    const updatedAt = +(await git(['log', '-1', '--format=%ct', ref, '--', 'PROGRESS.md'])) * 1000;
    const there = doneSteps(text, nn);
    return others.map((lane) => {
      const pointer = text.match(lanePointerRe(lane));
      return { lane, state: 'found', ref, updatedAt, next: pointer ? pointer[1].trim() : null,
        doneThere: [...there].filter((id) => !hereDone.has(id)), _done: there };
    });
  } catch {
    return others.map((lane) => ({ lane, state: 'unreadable', ref: null, updatedAt: null, next: null, doneThere: [] }));
  }
}

function otherLanes(text, ownLane) {
  const mine = String(ownLane || '').trim().toLowerCase();
  return laneNames(text).filter((n) => n.toLowerCase() !== mine);
}

// → { lanes: [record…], combined: { plan, done, total } | null }. Unlaned → empty, zero git calls.
async function readLanes(dir, ownLane, opts) {
  let text;
  try { text = fs.readFileSync(progressPath(dir), 'utf8'); } catch { return { lanes: [], combined: null }; }
  const others = otherLanes(text, ownLane);
  if (!others.length) return { lanes: [], combined: null };
  const plan = activePlan(text);
  if (!plan) return { lanes: others.map((lane) => ({ lane, state: 'no-branch', ref: null, updatedAt: null,
    next: null, doneThere: [] })), combined: null };
  const git = gitIn(dir, opts);
  const hereDone = doneSteps(text, plan.nn);
  const { prefix } = projectKey(dir);
  const lanes = prefix ? await readTrunkLanes(git, dir, prefix, others, plan.nn, hereDone)
    : await Promise.all(others.map((lane) => readLane(git, lane, plan.nn, hereDone)));
  const all = new Set(hereDone);
  for (const r of lanes) { for (const id of r._done || []) all.add(id); delete r._done; }
  return { lanes, combined: { plan: `PLAN-${plan.nn}`, done: all.size, total: plan.total } };
}

// §Wait over (P33-S05): is `step`'s board row ✅ on the trunk, or on any other lane's branch? A
// subfolder project asks the trunk only (D-173). The plan is the step's own, which need not be this
// checkout's active one. An unreadable ref reads as "no".
async function stepDoneElsewhere(dir, ownLane, step) {
  const nn = (/^P(\d+)-S/.exec(step) || [])[1];
  if (!nn) return false;
  const git = gitIn(dir);
  const { prefix } = projectKey(dir);
  const trunk = await showProgress(git, await trunkRef(dir), prefix).catch(() => null);
  if (trunk && doneSteps(trunk, nn).has(step)) return true;
  if (prefix) return false;
  let text;
  try { text = fs.readFileSync(progressPath(dir), 'utf8'); } catch { return false; }
  const lanes = await Promise.all(otherLanes(text, ownLane).map((l) => readLane(git, l, nn, new Set())));
  return lanes.some((r) => r.doneThere.includes(step));
}

// P26-S06: the panel side. Refresh cadence while the panel is visible and no run is going.
const LANE_REFRESH_MS = 10 * 60 * 1000;

function ago(ts, now) {
  const m = Math.max(0, Math.round((now - ts) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  if (m < 48 * 60) return Math.round(m / 60) + 'h ago';
  return Math.round(m / 1440) + 'd ago';
}

// readLanes' result → §Lane view's panel text. Each line is `pre + steps.text + post` (== `text`);
// `steps` is split out so the panel can expand it to the ids. The two quiet states are `dim`.
function laneView({ lanes, combined }, now = Date.now()) {
  const lines = lanes.map((r) => {
    if (r.state !== 'found') {
      const text = `${r.lane} · ${r.state === 'unreadable' ? "couldn't read" : 'no branch found'}`;
      return { text, dim: true, pre: text, steps: null, post: '' };
    }
    const n = r.doneThere.length;
    const pre = `${r.lane} · NEXT ${r.next || '(none)'} · `;
    const steps = { text: `${n} step${n === 1 ? '' : 's'} done your board doesn't show`, ids: r.doneThere };
    const post = ` · updated ${ago(r.updatedAt, now)} (${r.ref})`;
    return { text: pre + steps.text + post, dim: false, pre, steps, post };
  });
  return { lines, combined: combined ? `${combined.plan}: ${combined.done}/${combined.total} across all lanes` : null };
}

// One refresh in flight at a time: a call while one is live gets that same promise, never a second
// read. Posts only when there are other lanes — an unlaned project never gets a message. Never
// rejects, and nothing awaits it on the run path, so a slow git can't delay a step.
// P28-S10 (§Lane count): resolves to the combined text it posted (null when unlaned or no count),
// or undefined when the read failed — the caller then keeps whatever it had.
// Keyed by `dir` (P30-S01): one process can serve several projects (Orca), and project B's refresh
// must never be handed project A's in-flight promise.
function laneRefresher(post, read = readLanes) {
  const live = new Map(); // dir -> in-flight promise
  return (dir, ownLane) => {
    if (!live.has(dir)) live.set(dir, (async () => {
      try {
        const r = await read(dir, ownLane);
        if (!r.lanes.length) return null;
        const v = laneView(r);
        post({ kind: 'lanes', ...v });
        return v.combined;
      } catch { /* readLanes never throws; this keeps a panel refresh from ever rejecting */ }
    })().finally(() => live.delete(dir))); // .finally is always async, so it can't run before the set
    return live.get(dir);
  };
}

// P28-S10 (§Lane count): the status bar / splash plan suffix. The lane view's combined text wins when
// known; else the board's " · done/total" ({done,total} from readPlanFraction); else "".
function planText(frac, combined) {
  if (combined) return ` · ${combined}`;
  return frac ? ` · ${frac.done}/${frac.total}` : '';
}

module.exports = { readLanes, stepDoneElsewhere, trunkRef, gitIn, laneNames, activePlan, doneSteps, laneView,
  laneRefresher, planText, GIT_TIMEOUT_MS, LANE_REFRESH_MS };
