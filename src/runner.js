// Runner — the autonomous loop, distilled from Plan Runner's src/step-runner.js.
// One loop per workspace. Runs one FRESH SDK session per step until the plan completes
// or a step needs you. The pty-era finalize/idle machinery is intentionally dropped:
// with the SDK, a `result` message means the turn (incl. close-out) is fully done, so the
// only signals we need are (1) result/error = turn ended, (2) PROGRESS.md's NEXT pointer.
//
//   turn ended + pointer ADVANCED   -> step done  -> teardown -> fresh session, next step
//   turn ended + pointer UNCHANGED  -> needs you   -> keep session ALIVE, wait for answer
//
// Usage gate (P01-S08): account usage crossing the threshold pauses WITHIN a step —
// between steps we don't START one (proactive gate, ported from the app); mid-turn we
// interrupt the live turn, remember its session id, and resume the SAME step when usage
// drops back under. The gate is driven by UsageService 'update' events (onUsageUpdate).
//
// A generation counter invalidates stale callbacks from a torn-down step.
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const claims = require('./claims');
const { projectKey } = require('./project-key');
const { STEP_PROMPT, CODEX_STEP_SUFFIX, MASTER_PLAN_PROMPT } = require('./constants');
const { readPointer, isLaned, rosterDrivers, progressPath } = require('./progress');
const { laneNames, trunkRef } = require('./lanes');
const session = require('./session');
const engine = require('./engine');
const adaptive = require('./adaptive');
const { logRejection } = require('./rejections');

// Handoff guard between steps: a step is only closed out if its work is COMMITTED and (when
// there's an upstream) PUSHED — the next-step skill does both at close-out. If the tree is
// dirty or the branch is ahead, the session skipped/failed close-out; we must NOT advance
// past stranded work (that's how P02-S05 got lost). Returns { clean, pushed }; a non-git repo
// or no-upstream never blocks. Injected on the Runner so tests can stub it.
// `laned` (P26-S02, research 13 §4) adds three answers a two-driver project needs at run start:
// does the branch have an upstream, its name, and how many commits the trunk (`trunk`, a trunkRef)
// has that HEAD lacks (0 when it is absent). Same one fetch; a solo call runs no extra git command.
// Async (P30-S04): a 20 s fetch on a dead network stalls this project's loop, never the process.
// `key` (§Project key, P33-S12): with one, `clean` asks about the project's folder only, and so does
// `pushed` when a step ends (`stepEnd`). At Start `pushed` stays whole-branch: a neighbour's unpushed
// commit in a clone that is behind means diverged, and then no fast-forward pull can work.
const execFileP = promisify(execFile);

async function gitState(cwd, { fetch = true, laned = false, key = '', stepEnd = false } = {}) {
  const git = async (args, opts) => (await execFileP('git', args,
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts })).stdout.trim();
  const own = key ? ['--', '.'] : []; // cwd is the project folder
  try {
    const clean = (await git(['status', '--porcelain', ...own])) === '';
    // Refresh the remote-tracking ref so `behind` reflects the remote NOW, not whenever someone
    // last fetched. Never prompt for credentials (an unattended run must not block on a password
    // dialog) and never hang the extension host on a dead network — a failed fetch just falls
    // through to the last-known upstream ref, which can only make us MISS staleness, never invent it.
    if (fetch) {
      try {
        await git(['fetch', '--quiet'],
          { timeout: FETCH_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      } catch { /* offline / no remote / auth needed → don't block the loop */ }
    }
    let pushed = true, behind = false, upstream = true;
    try {
      pushed = (await git(['rev-list', '--count', '@{u}..HEAD', ...(stepEnd ? own : [])])) === '0';
      behind = (await git(['rev-list', '--count', 'HEAD..@{u}'])) !== '0';
    } catch { pushed = true; behind = false; upstream = false; } // no upstream → n/a
    if (!laned) return { clean, pushed, behind };
    const trunk = await trunkRef(cwd);
    let behindTrunk = 0;
    try { behindTrunk = Number(await git(['rev-list', '--count', `HEAD..${trunk}`])) || 0; } catch { /* no such ref */ }
    return { clean, pushed, behind, upstream, branch: await git(['rev-parse', '--abbrev-ref', 'HEAD']), trunk, behindTrunk };
  } catch { // not a git repo → don't block
    return laned ? { clean: true, pushed: true, behind: false, upstream: true, branch: '', trunk: 'origin/main', behindTrunk: 0 }
      : { clean: true, pushed: true, behind: false };
  }
}

const FETCH_TIMEOUT_MS = 20000; // a freshness fetch may not stall the loop on a bad network

// §Auto-pull (P33-S04, D-170): one fast-forward pull, never a merge, a rebase or a force. The caller
// has checked behind && pushed && clean. → { pulled: <commits> } or { error: <git's reason, one line> }.
async function pullFfOnly(cwd) {
  const git = async (...args) => (await execFileP('git', args, { cwd, encoding: 'utf8', windowsHide: true,
    timeout: FETCH_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
  try {
    const before = await git('rev-parse', 'HEAD');
    await git('pull', '--ff-only');
    return { pulled: Number(await git('rev-list', '--count', `${before}..HEAD`)) };
  } catch (e) {
    if (e.killed) return { error: `git took longer than ${FETCH_TIMEOUT_MS / 1000} s` };
    // The last line that carries the reason: git often ends on "Aborting" or "and the repository exists."
    const lines = String(e.stderr || e.message).trim().split(/\r?\n/);
    return { error: lines.filter((l) => /^(fatal|error):/.test(l)).pop() || lines.pop() };
  }
}

// Per-step run ledger (P05-S07, D-017): append one JSON line per completed step to
// <cwd>/.plan-runner/runs.jsonl so "what did it do while I slept?" survives session teardown.
// Best-effort — a write failure is swallowed and never blocks or delays the loop. Exported
// for the runner method + tests. The dir self-ignores (see below), so it never dirties the tree.
// Self-ignoring scratch dir: keeps everything the runner writes out of `git status` without
// editing the project's own .gitignore. A dirty tree at step start now stops next-step's
// crash-recovery guard, so scratch files must never be what dirties it. `*` ignores everything
// BELOW the dir too, so subdirs (diagnostics/, P22-S02) inherit it and get no second rule.
function planRunnerDir(cwd) {
  const dir = path.join(cwd, '.plan-runner');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.gitignore'))) fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');
  return dir;
}

function appendLedger(cwd, record) {
  try {
    fs.appendFileSync(path.join(planRunnerDir(cwd), 'runs.jsonl'), JSON.stringify(record) + '\n');
  } catch { /* best-effort: a ledger write never affects the run */ }
}

// Read the run ledger back (best-effort inverse of appendLedger). Returns parsed records in append
// order; a torn/garbled line is skipped and any read failure (missing file, unreadable) yields []
// — the ledger is best-effort (D-017), so a caller can never be errored by it. Feeds buildDigest.
function readLedger(cwd) {
  try {
    const out = [];
    for (const line of fs.readFileSync(path.join(cwd, '.plan-runner', 'runs.jsonl'), 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* skip one torn line, keep the rest */ }
    }
    return out;
  } catch { return []; }
}

// Diagnosis trigger (P22-S01, D-094): the runner decides a step is stuck by READING the ledger it
// already keeps — never by asking the agent how it thinks it is doing. Pure: records in, one named
// reason out, or null. Records it matches on `stepId`, beyond the completed-step record:
//   {kind:'gate-fail',    stepId, gate}  — one focused gate run that failed
//   {kind:'step-attempt', stepId, head}  — one start of the step, at commit `head`
// Neither has a writer yet (A-P22-01): S02 wires the runner and the panel, and a gate result is
// only visible from inside the session. Absent, empty or garbled input reads as "not stuck", never
// as stuck — a best-effort ledger (D-017) may never error or mislead a caller.
// Tuning knob for unattended runs: two repeats of the same thing is stuck. Gate-fails count
// directly (2 failures); attempts count restarts, so it fires on the THIRD start (2 restarts).
const STUCK_REPEATS = 2;

function stuckSignal(records, stepId) {
  const mine = (Array.isArray(records) ? records : [])
    .filter((r) => r && typeof r === 'object' && r.stepId === stepId);
  if (!stepId || !mine.length) return null;

  // 1. The same focused gate failed STUCK_REPEATS times — retrying it again is not a method.
  const fails = new Map();
  for (const r of mine) {
    if (r.kind !== 'gate-fail' || !r.gate) continue;
    const n = (fails.get(r.gate) || 0) + 1;
    fails.set(r.gate, n);
    if (n >= STUCK_REPEATS) return { reason: 'gate-failed-twice',
      detail: `the ${r.gate} gate failed ${n}× on ${stepId}` };
  }

  const heads = mine.filter((r) => r.kind === 'step-attempt' && r.head).map((r) => String(r.head));

  // 2. HEAD came back to a commit it had already left: work committed for this step was undone.
  // Checked BEFORE the restart count on purpose — a revert always costs an extra attempt, so the
  // coarser reason would otherwise fire first and this one could never be returned.
  for (let i = 1; i < heads.length; i++) {
    if (heads[i] !== heads[i - 1] && heads.indexOf(heads[i]) < i - 1) {
      return { reason: 'commits-reverted', detail: `${stepId} committed work and rolled back to ${heads[i]}` };
    }
  }

  // 3. Started again past the restart budget — same step, same approach, third time. Only starts
  // AFTER the last record naming another step count (§Stuck count, P28-S04): a step parked for the
  // owner while other steps ran, then resumed, is not looping.
  const list = Array.isArray(records) ? records : [];
  let from = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r && typeof r === 'object' && r.stepId && r.stepId !== stepId) { from = i + 1; break; }
  }
  const starts = list.slice(from)
    .filter((r) => r && typeof r === 'object' && r.stepId === stepId && r.kind === 'step-attempt' && r.head);
  if (starts.length > STUCK_REPEATS) {
    return { reason: 'restart-loop', detail: `${stepId} has started ${starts.length}× without finishing` };
  }
  return null;
}

// The commit a step attempt starts from. `commits-reverted` is a comparison of these, so it must be
// the real HEAD, not a guess. Best-effort: no repo / no commits / no git → null, which stuckSignal
// reads as "nothing to compare", never as stuck.
async function headSha(cwd) {
  try {
    return (await execFileP('git', ['rev-parse', '--short', 'HEAD'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })).stdout.trim() || null;
  } catch { return null; }
}

// The seven sections the Phase-1 rule (P22-S03) requires. Opened EMPTY: the runner writes only what
// it can know, and never fabricates a finding the agent has not produced.
const DIAGNOSIS_SECTIONS = ['Repro command + observed output', 'Expected vs actual', 'Minimised case',
  'Ranked falsifiable hypotheses', 'Instrumentation tag', 'Confirmed cause', 'Regression test'];

// Diagnosis artifact (P22-S02, D-094): the runner opens it, the agent fills it. Best-effort exactly
// like the ledger (D-017) — a failed write is swallowed and the run continues. Diagnosis is a better
// methodology, not a new way for a run to die. Returns the path written, or null.
function openDiagnostic(cwd, { stepId, reason, detail, head, at }) {
  try {
    const dir = path.join(planRunnerDir(cwd), 'diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${stepId}.md`);
    fs.writeFileSync(file, [
      `# Diagnosis — ${stepId}`, '',
      `- Reason: \`${reason}\``,
      `- Detail: ${detail || ''}`,
      `- Base commit: ${head || 'unknown'}`,
      `- Opened: ${at}`, '',
      'Opened by the runner, filled by the agent. No hypothesis until a red-capable command has',
      'ALREADY been run and its real output pasted below.', '',
      ...DIAGNOSIS_SECTIONS.flatMap((h) => [`## ${h}`, '']),
    ].join('\n'));
    return file;
  } catch { return null; } // best-effort: a failed artifact write never affects the run
}

// Morning digest (P09-S16): roll a finished run's ledger records into one line — "what did it do
// while I slept?" — without opening runs.jsonl. Keeps only records whose step started at/after the
// run's start (sinceMs, append order is already chronological). Pure + exported for tests; no
// in-window records → null so the caller posts nothing.
function buildDigest(records, sinceMs) {
  const rows = (records || []).filter((r) =>
    r && !Number.isNaN(Date.parse(r.startedAt)) && Date.parse(r.startedAt) >= sinceMs);
  if (!rows.length) return null;
  const tokens = rows.reduce((sum, r) => sum + (Number(r.tokens) || 0), 0);
  const first = rows[0].stepId, last = rows[rows.length - 1].stepId;
  const span = first === last ? `${first}` : `${first} → ${last}`;
  const endMs = Math.max(...rows.map((r) => Date.parse(r.endedAt) || Date.parse(r.startedAt)));
  const mins = Math.max(0, Math.round((endMs - Date.parse(rows[0].startedAt)) / 60000));
  const wall = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  return `Run digest: ${rows.length} step${rows.length === 1 ? '' : 's'} (${span}) · ` +
    `${tokens} tokens · ${wall} wall`;
}

// Optional wall-clock ceiling (planRunner.stopAtTime, "HH:MM"). Pure so it's testable with an
// injected clock. The reference is the RUN's start time: the target is today's HH:MM, or the next
// day's if that's already at/before the run started (so an overnight "stop at 06:00" works). Empty
// or malformed → never stops. (D-016: default OFF.)
function stopTimeReached(startedAtMs, nowMs, hhmm) {
  if (!hhmm) return false;
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm).trim());
  if (!m) return false;
  const t = new Date(startedAtMs);
  t.setHours(+m[1], +m[2], 0, 0);
  let target = t.getTime();
  if (target <= startedAtMs) target += 86400000; // already past at run start → next occurrence
  return nowMs >= target;
}

// §Not before (P28-S07, D-128): split `<pointer> · not before <YYYY-MM-DDTHH:MMZ>` into the bare
// pointer and the time. at = epoch ms, or null when the suffix is absent (raw null) or unreadable
// (raw set). Pure; the runner strips with it wherever it reads the pointer, before any other use.
const HOLD_CHUNK_MS = 24 * 60 * 60 * 1000; // a long hold re-arms in chunks of at most a day
function splitNotBefore(pointer) {
  const m = /(?:^|\s+)·\s+not before\s+(.*)$/i.exec(pointer || '');
  if (!m) return { pointer, at: null, raw: null };
  const raw = m[1].trim();
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(raw) ? raw.slice(0, -1) + ':00.000Z' : '';
  const t = Date.parse(iso);
  const ok = !Number.isNaN(t) && new Date(t).toISOString() === iso; // rejects 02-30, 25:00
  return { pointer: pointer.slice(0, m.index), at: ok ? t : null, raw };
}

// How a claim held by the OTHER driver is refused (P18-S03, research 06 §2.3). `ts` appears here and
// NOWHERE else: it is informational only — it tells the human deciding whether to break the claim how
// old it is, and no branch anywhere reads it (§4.3). A holder whose payload could not be read is
// still refused, and still says so: the ref exists, so somebody is on the step (INV-7).
function claimRefusal(step, h) {
  const who = (h && h.driver) || 'another driver';
  const since = [h && h.host, h && h.ts].filter(Boolean).join(', ');
  return `${step} is claimed by ${who}${since ? ` (${since})` : ''}. Not starting.`;
}

const MAX_STEPS = 200; // hard safety cap per ON run
// P05-S05: an error turn-end tears down the session (session.js deletes it), so it's not the
// same "Claude is waiting on you" as a clean result that didn't advance the pointer. A transient
// error (network blip, SDK crash) retries the SAME step in a FRESH session up to MAX_RETRIES with
// a short linear backoff; only after that do we drop to a needs-you flagged "errored".
const MAX_RETRIES = 2;
const MAX_CHECKPOINTS = 10; // §Checkpoint: fresh-window restarts per step before needs-you
const RETRY_BACKOFF_MS = 3000; // per-attempt backoff base (× attempt#); overridable in tests
// After a step's turn ends AND the NEXT pointer advanced, the session may still be closing
// out (commit → push → the "what I did" summary). Wait for this long of NO further activity
// before teardown+advance, so an in-flight close-out isn't cut off and the summary stays on
// screen for you. Any session message resets the timer; 0 disables (advance immediately).
// Restored from the standalone's pty FINALIZE_IDLE_MS (2 min) for the SDK loop.
const FINALIZE_MS = 120000;
// §Background tasks idle cap (D-115): waiting on background agents with no session message for
// this long → the live set is treated as empty, so a lost done event can never wait forever.
const BG_IDLE_MS = 30 * 60 * 1000;
// Resume prompt: must NOT re-run finished work (Carryover) — resume re-enters the same
// SDK session (options.resume), so its full history is already loaded.
const RESUME_PROMPT =
  'Usage has reset — continue the current step exactly where you left off. Do NOT restart or ' +
  'redo work already completed; pick up from your last action.';

class Runner extends EventEmitter {
  // project: { id, path, name, model, effort, mode }
  // usageGate: the account-wide UsageService for project.engine (usage.js usageFor, P30-S03) —
  // a runner reads ONLY the gate it is given, so a Codex run never pauses on Claude's meter.
  constructor(project, { usageGate = null } = {}) {
    super();
    this.project = project;
    this.running = false;
    this.stopRequested = false;
    this.needsYou = false;
    this.ownerReplied = false; // the owner answered during this step → no clean-stop nudge (§Owner reply)
    this._nudged = false;      // this step already had its one clean-stop nudge (§Clean-stop nudge)
    this.currentStep = null;
    this.stepsRun = 0;
    this._gen = 0;
    this.usageGate = usageGate; // { isOverThreshold() } — its engine's UsageService
    this.paused = false;     // held on the usage gate (between-steps OR mid-turn)
    this.manualPause = false; // owner-set hold (either engine, D-077) — usage gate won't auto-resume it
    this.gating = false;     // true = between-steps hold (no live session yet)
    this._turnLive = false;  // true only while a step's turn is actively streaming
    this._resumeId = null;   // session id captured at pause, replayed on resume
    this.finalizeMs = FINALIZE_MS; // settle window before advancing to the next step (0 = off)
    this.finalizing = false; // true during the post-advance quiet window (session kept alive)
    this._finalizeTimer = null;
    this.stallMs = 0;        // live-turn silence watchdog (planRunner.stallNotifySeconds×1000); 0 = off
    this._stallTimer = null; // notify-only (D-030): never kills/alters the turn
    this._planSession = false; // true while the master-plan (PLAN COMPLETE) session is live (P02-S08)
    this._advancedPlan = false; // guards master-plan to once per PLAN COMPLETE (a 2nd unchanged → finish)
    this.gitCheck = gitState;  // handoff guard; overridable in tests
    this.gitPull = pullFfOnly; // §Auto-pull; overridable in tests
    this.claims = claims;      // step claims over git refs (§Claims); overridable in tests
    this._claim = null;        // the claim THIS run took for the current step, or null
    this.now = () => Date.now(); // wall clock for the stop-at-time ceiling; overridable in tests
    this._startedAtMs = 0;       // run start; reference for stopAtTime (set in start())
    this._retries = 0;           // error-retry attempts spent on the current step (reset per step)
    this.retryBackoffMs = RETRY_BACKOFF_MS; // per-attempt backoff base; overridable in tests
    this._retryTimer = null;
    this._stepStartedAtMs = 0;   // wall-clock the current step first started (survives retries)
    this._lastResult = null;     // last `result` msg of the current step → ledger tokens/turns/cost
    this.appendLedger = appendLedger; // per-step run ledger writer; overridable in tests
    this.readLedger = readLedger;     // ledger reader feeding stuckSignal; overridable in tests
    this.headSha = headSha;           // base commit of a step attempt; overridable in tests
    this.openDiagnostic = openDiagnostic; // diagnosis artifact writer; overridable in tests
    this._ownerHold = null;      // the owner-gated pointer waiting on answer() (§Owner steps)
    this._holdTimer = null;      // re-enters _runNext when a `not before` hold may be over (§Not before)
    this._timeNote = '';         // a `not before` that could not be read, said on the Running line
    this._adaptive = null;      // the current step's {tags, tagged, model, effort, escalations} when tagged (P24-S04/S05)
    this._lastText = '';         // the turn's last assistant text — where a `NEEDS OWNER:` line lands (P24-S05)
    this._bgTasks = new Set();   // live background task ids of the current step session (§Background tasks)
    this.bgIdleMs = BG_IDLE_MS;  // the waiting idle cap; overridable in tests
    this._bgTimer = null;        // armed only while a turn end is waiting on background tasks
  }
  get id() { return this.project.id; }
  // The provider for the project's engine (default 'claude'); lifecycle calls route here
  // so selecting Codex (S06) drives it instead, with no other runner change (§Engine dispatch).
  get _provider() { return engine.provider(this.project.engine || 'claude'); }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.stepsRun = 0;
    this._startedAtMs = this.now();
    this._trunkWarned = false; // each kept warning goes out once a run (§Kept warning)
    this._unclaimedWarned = false;
    this._runNext();
  }

  // Graceful stop (D-022): finish the current step, THEN halt at the boundary — restores the
  // standalone/PLAN.md behavior a hard-abort port regressed. Set the flag and KEEP the live
  // session; the stopRequested checks in _runNext/_advance halt before the next step. If nothing
  // is mid-step (idle, gating on the usage gate, or paused with no live turn), there's no step to
  // finish, so halt now — this also cancels a pending resume (running=false stops onUsageUpdate).
  //
  // A SECOND stop escalates to the hard teardown (D-057). The graceful branch can only end at a
  // turn end, so a turn that never ends — a permission card nobody answered, a wedged stream, a
  // provider child killed out from under the loop — left every further Stop click re-entering
  // this same branch and doing nothing, with no way out but killing the window. Clicking Stop
  // again is what anyone tries next, so that is now the escape hatch.
  stop() {
    if (!this.running && !session.sessions.has(this.id)) return;
    if (this.stopRequested) return this.abort('idle', 'Stopped now');
    this.stopRequested = true;
    if (!this._turnLive && !this.finalizing) return this.abort('idle', 'Stopped');
    this.emit('status', { state: 'running', step: this.currentStep,
      detail: `Will stop after ${this.currentStep} — finishing this step. Stop again to halt now.` });
  }

  // Interrupt the LIVE turn without ending the run — the panel's ✋ Interrupt during a run.
  // Routed through the manual-pause path on purpose: a raw provider.interrupt() is INVISIBLE to
  // the runner, and the turn-end it produces is then read as a completed turn (on Claude the loop
  // advances past the step or retries it; on Codex the child dies emitting nothing at all and the
  // loop hangs with _turnLive stuck true). _pause() does the bookkeeping BEFORE the interrupt, so
  // _onTurnEnd's `paused` guard drops the turn-end and Resume re-enters the same step.
  // Returns false when there's nothing safe to interrupt (no live turn). Both engines: the
  // Codex refusal was retired in P16-S09 (D-077) — _pause() does the bookkeeping first, so the
  // dead child is expected rather than read as a turn-end.
  interruptTurn() {
    if (!this.running || this.paused || !this._turnLive) return false;
    this.pauseManual();
    return this.paused;
  }

  // Hard abort (D-022): immediate teardown — kill the live session and finish NOW, mid-step. This
  // is the pre-PLAN-07 stop() behavior, kept as a separate "stop now" control.
  abort(state = 'idle', detail = 'Aborted') {
    if (!this.running && !session.sessions.has(this.id)) return;
    this.stopRequested = true;
    this._provider.stop(this.id);
    this._finish(state, detail);
  }

  _finish(state, detail, extra) {
    this._gen++; // invalidate any in-flight step callbacks
    clearTimeout(this._finalizeTimer);
    clearTimeout(this._retryTimer);
    clearTimeout(this._stallTimer);
    clearTimeout(this._bgTimer);
    clearTimeout(this._holdTimer);
    this.finalizing = false;
    this.running = false;
    this.needsYou = false;
    this._retryTier = null;
    this.paused = false;
    this.manualPause = false;
    this.gating = false;
    this._turnLive = false;
    this._planSession = false;
    this._advancedPlan = false;
    this.currentStep = null;
    this._adaptive = null;
    this._ownerHold = null;
    this.emit('status', { state, detail });
    this.emit('done', { state, detail, startedAtMs: this._startedAtMs, ...extra }); // sinceMs for the run digest (P09-S16)
  }

  // The usage gate now speaks for whichever engine the poller is reading (P16-S08): the gate used
  // to be skipped outright on Codex because no Codex source existed, and a Codex run would happily
  // burn straight through its weekly limit into hard server rejections. It reads one snapshot, so
  // there is nothing engine-shaped left here to branch on.
  // The model goes to the gate because one of its limits is per-model: a Fable weekly at its
  // limit must not hold a run on another model. (Codex has no per-model window at all — D-075 —
  // so that limit simply never matches there.)
  // Codex's ONLY release from a hold is the reset clock (S04): there is no active query to fall
  // back on, so if that regresses Codex deadlocks where Claude would not.
  _over() { return !!(this.usageGate && this.usageGate.isOverThreshold(this.gateModel())); }

  // D-107: the gate (and the panel's per-model bar) is asked about the model the CURRENT step runs
  // on — its tag when adaptive, else the dropdown's exactly as before.
  gateModel() { return this._adaptive ? this._adaptive.model : this.project.model; }

  // The ONE place a session's {model, effort} comes from — _startSession and answer() alike.
  _modelEffort() {
    return this._adaptive ? { model: this._adaptive.model, effort: this._adaptive.effort }
      : { model: this.project.model, effort: this.project.effort };
  }

  // A tagged heading → its resolved pair, started at the tier the ledger says it already reached
  // (a restart resumes there, not back at its tag). Untagged / unreadable → null = the dropdown.
  // Two plan files holding the step's heading → untagged, and _runStep's status names them (P26-S03).
  _readAdaptive(stepId) {
    this._tagClash = null;
    let tags = adaptive.stepTags(this.project.path, stepId, (files) => { this._tagClash = files; });
    if (!tags) return null;
    const tagged = tags; // the heading as written — §Ledger truth's taggedModel/taggedEffort (P28-S05)
    const eng = this.project.engine || 'claude';
    const records = tags.ownerGate ? [] : this.readLedger(this.project.path);
    const reached = adaptive.reachedTier(records, stepId);
    while (reached && adaptive.TIERS.indexOf(tags.model) < adaptive.TIERS.indexOf(reached)) {
      const up = adaptive.stepUp(tags, eng);
      if (!up) break;
      tags = up;
    }
    // escalations counts this step's records already in the ledger, so a restart's done record is honest.
    const escalations = records.filter((r) => r && r.kind === 'escalation' && r.stepId === stepId).length;
    return { tags, tagged, ...adaptive.resolve(tags, eng), escalations };
  }

  // Step up one tier (D-105, §Adaptive effort "The three triggers"). Adaptive, non-owner-gated steps
  // only — PLAN COMPLETE and default mode have no _adaptive, so they never get here. Writes the
  // escalation record, swaps the step's pair (the gate sees the new model at once) and says so.
  // false = top tier / not adaptive / owner-gated → the caller falls through to today's behaviour.
  _stepUp(stepId, reason) {
    const a = this._adaptive;
    if (!a || a.tags.ownerGate) return false;
    const eng = this.project.engine || 'claude';
    const up = adaptive.stepUp(a.tags, eng);
    if (!up) return false;
    this.appendLedger(this.project.path,
      adaptive.escalationRecord(stepId, a.tags.model, up.model, reason, new Date(this.now()).toISOString()));
    this._adaptive = { ...a, tags: up, ...adaptive.resolve(up, eng), escalations: a.escalations + 1 };
    this.emit('status', { state: 'running', step: stepId,
      detail: `${stepId} did not finish on ${a.tags.model} — stepping up to ${up.model}` });
    return true;
  }

  // Which limit is holding the run, named. A weekly hold can last days where a session hold lasts
  // hours, so "usage at/above threshold" alone doesn't say what you're waiting on. Optional on the
  // gate: an older/stub gate without describe() falls back to the generic line.
  _gateWhy() {
    const d = this.usageGate && this.usageGate.describe && this.usageGate.describe(this.gateModel());
    return d || 'account usage at/above threshold';
  }

  // The loop's three async entries never reject (P30-S05): start(), the hold/finalize timers,
  // setImmediate, answer() and the usage listener all fire them and walk away, and on Orca one
  // unhandled rejection kills every project's run. Each wraps its body in one logged catch.
  _runNext() { return this._runNextAsync().catch(logRejection('runner._runNext')); }
  _runStep(stepId, report) { return this._runStepAsync(stepId, report).catch(logRejection('runner._runStep')); }
  _advance(stepId, gen) { return this._advanceAsync(stepId, gen).catch(logRejection('runner._advance')); }

  // The git check, told which project this is. A project at its repo's top has no key and makes the call it
  // always made (D-169). A key that cannot be read counts as none: the whole repo is asked about, never less.
  _checkGit(...opts) {
    const { key } = projectKey(this.project.path);
    return this.gitCheck(this.project.path, ...(key ? [{ ...opts[0], key }] : opts));
  }

  // Async since P30-S04 (git and claims are network calls). `gen` is the stale-callback guard every
  // other async edge uses: a stop/abort during an await bumps it in _finish, so the loop that resumes
  // after the await must not start anything.
  async _runNextAsync() {
    const gen = this._gen;
    if (this.stopRequested) return this._finish('idle', 'Stopped');
    if (this.stepsRun >= MAX_STEPS) return this._finish('idle', 'Hit step cap — restart to continue');
    // Owner ceilings (D-016, default OFF): bound the run by step count or wall-clock, independent of
    // the usage gate. Checked here (between steps) so a step already in flight always finishes first.
    const max = this.project.maxStepsPerRun;
    if (max > 0 && this.stepsRun >= max)
      return this._finish('idle', `Reached max steps per run (${max}) — restart to continue`);
    if (stopTimeReached(this._startedAtMs, this.now(), this.project.stopAtTime))
      return this._finish('idle', `Reached stop-at time (${this.project.stopAtTime}) — restart to continue`);
    // Freshness guard: never start a step on a checkout that's behind its remote. On a project
    // more than one person drives, the commits you're missing include their PROGRESS.md close-out,
    // so the NEXT pointer below would be stale too — you'd redo a finished step or collide with it.
    // Checked BEFORE readPointer for exactly that reason. No upstream / no remote / offline never
    // blocks (gitState reports behind:false), so solo projects pay nothing.
    // Only behind (nothing unpushed, tree clean) → pull it ourselves and go on (§Auto-pull, D-170).
    // Behind AND unpushed = diverged: `--ff-only` REFUSES on a diverged branch, so advising it sends
    // the owner to a command that cannot work (P14-S05).
    // Laned only (P26-S02, D-118) — a solo project makes exactly today's call and nothing more.
    let laned = isLaned(this.project.path);
    let fresh = await (laned ? this._checkGit({ laned: true }) : this._checkGit());
    if (gen !== this._gen) return; // stopped while the fetch ran
    let pullError = '';
    if (fresh.behind && fresh.pushed && fresh.clean) {
      const pull = await this.gitPull(this.project.path);
      if (gen !== this._gen) return; // stopped while the pull ran
      if (pull.error) pullError = ` (git: ${pull.error})`;
      else {
        this.emit('notice', { text: `Pulled ${pull.pulled} commit${pull.pulled === 1 ? '' : 's'}` });
        laned = isLaned(this.project.path); // the pull may have brought the lanes in
        fresh = await this._checkGit(laned ? { laned: true, fetch: false } : { fetch: false });
        if (gen !== this._gen) return;
      }
    }
    if (fresh.behind) {
      return this._finish('idle', 'Behind the remote — someone else pushed work this clone does not have. '
        + (fresh.pushed
          ? (fresh.clean ? `Run \`git pull --ff-only\`, then Start again.${pullError}`
            : 'This clone also has uncommitted changes, so it was not pulled — '
              + 'commit or discard your changes, then Start again.')
          : 'This branch has also diverged (it has local commits that are not pushed), so '
            + '`git pull --ff-only` cannot succeed — rebase or merge them yourself, then Start again.'));
    }
    // Laned + no upstream: the next-step skill skips its push, so the work would strand on this
    // machine where the other driver can't see it. Refuse, naming the exact fix.
    if (laned && fresh.upstream === false)
      return this._finish('idle', `This branch has no upstream, so the other driver can't see its work — `
        + `run \`git push -u origin ${fresh.branch || '<branch>'}\`, then Start again.`);
    // Laned + behind the trunk: a warning, never a block, once per run. A `notice`, not a status —
    // the next status would overwrite it within the second (§Kept warning).
    if (laned && fresh.behindTrunk > 0 && !this._trunkWarned) {
      this._trunkWarned = true;
      const trunk = fresh.trunk.replace(/^origin\//, '');
      this.emit('notice', { text: `⚠ ${trunk} has ${fresh.behindTrunk} commit`
        + `${fresh.behindTrunk === 1 ? '' : 's'} this branch doesn't — pull ${trunk} if the plan or contracts changed.` });
    }
    // §Not before: the suffix comes off here, before claims, tags, ledger, prompts or status see it.
    const held = splitNotBefore(readPointer(this.project.path, this.project.lane));
    const next = held.pointer;
    // A laned PROGRESS.md read by someone with no lane: readPointer correctly refuses (D-080), but
    // the generic reason below is flatly WRONG here — it is a master-plan project, and it has a
    // pointer. A correct stop with a useless reason is the one outcome INV-7 forbids, so name the
    // setting that fixes it (D-087: non-solo needs an explicit planRunner.presenceName).
    const lane = String(this.project.lane || '').trim();
    if (!next && !lane && isLaned(this.project.path))
      return this._finish('error', 'This project uses lane-qualified pointers (NEXT[<lane>]:), so it '
        + 'has more than one driver — set planRunner.presenceName to your lane name, then Start again.');
    // §Pointer lines (P33-S02): each broken line stops with its own true reason, never a session.
    if (next === '') return this._finish('error', 'NEXT is empty in PROGRESS.md'
      + `${lane && isLaned(this.project.path) ? ` for lane ${lane}` : ''} — write the step it should name, then Start again.`);
    if (next === null && lane && isLaned(this.project.path)) return this._finish('error', this._wrongLane(lane));
    if (!next) return this._finish('error', 'No NEXT pointer / PROGRESS.md — not a master-plan project');
    if (/^none/i.test(next)) return this._finish('done', `Project complete (${next})`);
    // Join wait / relay stop (research 06 §5.1–5.4): the wait is WRITTEN into the pointer, never
    // derived — the runner reads no plan file to find it (its only plan read is the step's heading
    // tags, below — D-106) and must not start. One branch covers both
    // shapes. It ENDS the run (§5.2): nothing here polls, sleeps or parks. `waitsOn` on the done event
    // names the step, and the shell's wait-watch.js tells the driver when it is done (§Wait over).
    const wait = /^WAIT(?:ING)?\b/i.test(next);
    const waitsOn = adaptive.leadingStepId((/^WAIT\s+(.*)/i.exec(next) || [])[1]);
    if (wait) return this._finish('idle', (waitsOn ? `Waiting on ${waitsOn}` : 'Waiting, no step named')
      + (this.project.lane ? ` (lane ${this.project.lane})` : '') + (waitsOn ? ' — no runnable step for this lane yet.'
        : ` — the pointer reads "${next}"; write it as WAIT <step-id>.`), waitsOn && { waitsOn });
    // Plan boundary: run master-plan ONCE to close/advance the plan (P02-S08), then re-read the
    // pointer. If master-plan already ran and the pointer is still PLAN COMPLETE (unchanged),
    // finish rather than loop. A pointer that names a step resets the guard (see _runStep).
    if (/^PLAN COMPLETE/i.test(next)) {
      this._adaptive = null; // the master-plan session always runs on the dropdown
      if (this._advancedPlan) return this._finish('done', `Plan complete (${next})`);
      this._advancedPlan = true;
      this._retries = 0; // fresh close-out → fresh error-retry budget (retries re-enter _runMasterPlan directly)
      this.ownerReplied = false;
      this._nudged = false;
      return this._runMasterPlan();
    }
    // §Not before (P28-S07, D-128): a future time holds the step — no session, no claim, no attempt
    // record — and a timer re-enters here, so a hold longer than a chunk simply re-arms. A past time
    // runs at once; an unreadable one runs too, and the Running line says why the time was ignored.
    this._timeNote = held.raw && held.at === null ? ` · "not before ${held.raw}" unreadable — running now` : '';
    if (held.at !== null && held.at > this.now()) {
      this.currentStep = next;
      clearTimeout(this._holdTimer);
      this._holdTimer = setTimeout(() => this._runNext(), Math.min(held.at - this.now(), HOLD_CHUNK_MS));
      return this.emit('status', { state: 'running', step: next, detail: `${adaptive.leadingStepId(next)} holds `
        + `until ${new Date(held.at).toLocaleString()} (not before ${held.raw})` });
    }
    this._adaptive = this._readAdaptive(next); // before the gate, so it asks about THIS step's model
    // §Owner steps (P28-S06, D-127): the owner's step starts no session, writes no attempt and takes
    // no claim — it waits in needs-you until answer() starts it with the owner's report. Before the
    // usage gate too: nothing is spent while the owner works.
    if (adaptive.ownerGated(this.project.path, next)) {
      this._ownerHold = next;
      this.currentStep = next;
      this.needsYou = true;
      return this.emit('status', { state: 'needs-you', step: next, detail: `${adaptive.leadingStepId(next)} is `
        + 'yours — do it (see OWNER_TODO.md), then answer here with what you saw' });
    }
    // Proactive gate: don't START a step while account usage is at/above threshold (port app gate).
    if (this._over()) {
      this.currentStep = next;
      this.gating = true;
      this.paused = true;
      return this.emit('paused', { reason: `Usage — ${this._gateWhy()}; waiting to start ${next}` });
    }
    this.gating = false;
    // Claim the step at the moment work actually starts — after the gate, never before it (D-083).
    // A usage hold can last days, and claiming first would hold a step nobody is working on;
    // onUsageUpdate re-enters here from the top, so the claim is taken when the hold clears and the
    // freshness guard above is re-run for free.
    const claim = await this._takeClaim(next);
    if (gen !== this._gen) return; // stopped mid-claim: the claim stays ours, self-reclaim recovers it
    // The three refusals (P18-S03; research 03 §4.3/§4.4/§6, 06 §2.3). Self-reclaim is the third and
    // has already happened inside _takeClaim, silently and by design — so only two reach here.
    //
    // Held by the OTHER driver: end idle, naming who and since when. Never retry, never wait, never
    // break — a break is a deliberate, attributed HUMAN act (§4.4/S04), and this loop is the
    // unattended one. Its worst case is lost parallelism until a person looks (INV-10).
    if (claim && claim.verdict === 'held') return this._finish('idle', claimRefusal(claim.step, claim.holder));
    // Exit ≠ 0 with no `[rejected]` marker is infrastructure, not contention (offline, auth, no
    // origin, timeout): proceed UNCLAIMED, exactly as the freshness guard above already fails open —
    // but SAY SO. Silence is the one unacceptable answer (INV-7) — so the one line a run gets also
    // speaks for its later steps.
    if (claim && claim.verdict === 'unreachable' && !this._unclaimedWarned) {
      this._unclaimedWarned = true;
      this.emit('notice', { text: `⚠ Could not reach the remote to claim ${claim.step} — running unclaimed. `
        + 'Later steps in this run may be unclaimed too; this is said once.' });
    }
    return this._runStep(next);
  }

  // A lane the file does not hold (P33-S02): name both sides, so a letter-case slip shows. The match
  // itself stays exact — a near miss is never run.
  _wrongLane(lane) {
    let names = [];
    try { names = laneNames(fs.readFileSync(progressPath(this.project.path), 'utf8')); } catch { /* named without */ }
    const near = names.find((n) => n.toLowerCase() === lane.toLowerCase());
    return `PROGRESS.md has no pointer for lane "${lane}" — its lanes are ${names.join(', ') || 'unreadable'}. `
      + (near ? `Letter case counts: set planRunner.presenceName to "${near}"`
        : 'Set planRunner.presenceName to one of them') + ', then Start again.';
  }

  // Claims (P18-S02, §Claims; scoped by P28-S01, §Claim scope, D-125). The roster line is the
  // switch, not the lane: fewer than two drivers named = nobody to collide with, so a solo run pays
  // not one git call, not one packet and no status line. The lane is still the claim's identity.
  // The claim is always the pointer's bare step id, never the titled pointer.
  async _takeClaim(pointer) {
    this._claim = null;
    const stepId = adaptive.leadingStepId(pointer);
    if (!stepId || !this.project.lane || !this._shared()) return null;
    const { refKey } = projectKey(this.project.path); // two projects in one repo never meet (§Project key)
    const me = { step: stepId, refKey, driver: this.project.lane, host: os.hostname() };
    // An unreadable holder is refused like an absent one: somebody has the ref, we cannot say who.
    const holder = async () => {
      const h = await this.claims.holder(this.project.path, stepId, { refKey });
      return h && h.unreachable ? null : h;
    };
    let res = await this.claims.take(this.project.path, me);
    if (res.verdict === 'held') {
      // Only a rejection makes a read worth its 422 ms — and WHO holds it is what splits the stale
      // case in two (§4.3). Same driver AND same host = our own dead run, so reclaim it: automatic,
      // no wait, no ceremony, leased on the sha just observed. Anything else is the other driver's.
      let h = await holder();
      if (h && h.driver === me.driver && h.host === me.host) {
        res = await this.claims.reclaim(this.project.path, me, h.sha);
        // A lost lease means it really did change hands since that read — re-read, so the refusal
        // names whoever holds it now instead of naming us.
        h = res.verdict === 'held' ? await holder() : null;
      }
      res = { ...res, holder: h };
    }
    this._claim = { step: stepId, refKey, ...res };
    return this._claim;
  }

  // Give it back ONLY from _advance, past the handoff guard, and only when this run is what took
  // it: releasing on any other verdict would hand the other driver's step away, which no code path
  // may do. Never on abort/stop/_finish either — an aborted step leaves uncommitted local work, and
  // releasing would invite the other driver onto a step whose predecessor's edits are on a dead
  // laptop. Self-reclaim is the recovery path and needs no help.
  // Leased on the sha this run took (P33-S01): a claim broken or reclaimed meanwhile is left alone, and
  // said so — unless a Stop landed during the push, whose status must stand.
  async _releaseClaim(pointer) {
    const c = this._claim;
    const stepId = adaptive.leadingStepId(pointer);
    this._claim = null;
    if (!c || c.verdict !== 'taken' || c.step !== stepId) return;
    const gen = this._gen;
    const res = await this.claims.release(this.project.path, stepId, c.sha, { refKey: c.refKey });
    if (res && res.lost && gen === this._gen)
      this.emit('status', { state: 'running', step: stepId,
        detail: `The claim on ${stepId} changed hands during this run and was left alone.` });
  }

  // Does the board's roster line name two or more drivers? Unreadable reads as solo.
  _shared() {
    try { return rosterDrivers(fs.readFileSync(progressPath(this.project.path), 'utf8')).length >= 2; }
    catch { return false; }
  }

  // `report` = the owner's answer to an owner-step hold (§Owner steps); it rides every session of
  // this start, retries included.
  async _runStepAsync(stepId, report = null) {
    this._ownerReport = report ? `\n\nThe owner's report for ${adaptive.leadingStepId(stepId)}: ${report}` : '';
    this.needsYou = false;
    this.paused = false;
    this._advancedPlan = false; // a real step to run → reset the master-plan-once guard
    this._retries = 0;          // fresh step off the loop → fresh error-retry budget
    this.ownerReplied = false;  // a new step: nobody has replied in it yet (§Owner reply)
    this._nudged = false;       // …and it has not been nudged yet (§Clean-stop nudge)
    this._checkpoints = 0;      // …nor checkpointed (§Checkpoint)
    this._stepStartedAtMs = this.now(); // true step start (retries reuse it, so the ledger spans them)
    this._stepRecorded = false; // §Ledger truth: this start has no done row yet
    this._ownerWaitMs = 0; this._needsYouAt = null; // …and no owner wait or pause yet (P28-S05)
    this._pausedMs = 0; this._pausedAt = null;
    this._lastResult = null;
    const gen = this._gen;
    const sig = await this._diagnose(stepId);
    if (gen !== this._gen) return; // stopped while HEAD was read
    if (sig) this._stepUp(stepId, 'stuck'); // trigger 3: once, before the session starts
    this.emit('status', sig
      ? { state: 'diagnosing', step: stepId, detail: `${stepId} looks stuck (${sig.reason}) — ${sig.detail}` }
      : { state: 'running', step: stepId, detail: `Running ${stepId}` + (this._adaptive
        ? ` · ${this._adaptive.tags.model} / ${this._adaptive.effort} (adaptive)` : '')
        + (this._tagClash ? ` · tags not read: the step is in ${this._tagClash.join(' and ')}` : '')
        + this._timeNote });
    this.emit('step-started', { step: stepId });
    this._startSession(stepId, this._stepPrompt(), null);
  }

  // Diagnosis trigger (P22-S02, D-094). Record THIS attempt first — it is what the count is of —
  // then ask the ledger whether the step is stuck; on a fired signal, open the artifact. This only
  // changes what the next session is told: nothing here interrupts, restarts or aborts the step,
  // and both writes are best-effort, so a full disk still runs the step.
  async _diagnose(stepId) {
    const head = await this.headSha(this.project.path);
    const at = new Date(this.now()).toISOString();
    this.appendLedger(this.project.path, { kind: 'step-attempt', stepId, head, at });
    const sig = stuckSignal(this.readLedger(this.project.path), stepId);
    if (sig) this.openDiagnostic(this.project.path,
      { stepId, reason: sig.reason, detail: sig.detail, head, at });
    return sig;
  }

  // Codex ends turns early — nudge it to run the whole step to a pointer-advance (Fix P0.1.10).
  // Ends with the model line (D-150, CONTRACTS §Adaptive effort): the same model _startSession hands
  // the engine, so a step-up's fresh session names its new tier. Codex models call themselves "GPT-5".
  _stepPrompt() {
    const eng = this.project.engine || 'claude';
    return STEP_PROMPT + (eng === 'codex' ? CODEX_STEP_SUFFIX : '') + (this._ownerReport || '')
      + `\n\nPlan Runner: this session runs on model ${this._modelEffort().model} (engine ${eng}).`;
  }

  // Plan boundary (P02-S08): one FRESH session running the master-plan skill to close the
  // finished plan and activate the queued one (or set NEXT: none). No settle window or git
  // guard — those close out a STEP; on turn end we tear down and re-read the pointer (loop).
  _runMasterPlan() {
    this.needsYou = false;
    this.paused = false;
    this._planSession = true;
    this.emit('status', { state: 'running', step: 'PLAN COMPLETE',
      detail: 'Plan complete — running master-plan to close out and advance to the next plan' });
    this._startSession('PLAN COMPLETE', MASTER_PLAN_PROMPT, null);
  }

  // Start (or resume) the SDK session for a step. resumeId → SDK options.resume, re-entering
  // the SAME session after a pause; null → a fresh context (the normal per-step case).
  _startSession(stepId, prompt, resumeId) {
    const gen = ++this._gen;
    this.currentStep = stepId;
    this._turnLive = true;
    this._lastText = '';
    this._bgTasks.clear(); // a new session has no background tasks yet
    clearTimeout(this._bgTimer);
    const options = { ...this._modelEffort(), permissionMode: this.project.mode, maxTurns: this.project.maxTurns };
    if (resumeId) options.resume = resumeId;
    this._provider.start({ id: this.id, cwd: this.project.path, prompt, options }, { send: this._wrapSend(stepId, gen) });
  }

  // The turn-end-watching send wrapper: renders to the panel, then (for the current generation)
  // routes result/error to _onTurnEnd. Shared by _startSession AND answer() so a follow-up turn
  // (Codex, or Claude after an errored turn — both start a fresh process) still fires turn-end
  // instead of stalling forever (P05-S01). A live Claude session ignores this and reuses its own.
  _wrapSend(stepId, gen) {
    return (channel, payload) => {
      session.defaultSend(channel, payload); // → panel (render), same as v2's sdkDriver
      if (gen !== this._gen || channel !== 'session:message') return;
      const t = payload.msg.type;
      // A rate-limit event is a usage READING, not step progress: record it and stop there, so it
      // can never re-arm the stall watchdog and mask a genuinely silent turn (P16-S05).
      if (t === 'rate-limit') return this._recordUsageEvent(payload.msg);
      if (t === 'result') this._lastResult = payload.msg; // keep for the run ledger at step-done
      if (t === 'assistant-text') this._lastText = payload.msg.text || '';
      this._trackBackground(payload.msg);
      // §Background tasks safety net: the session is spending usage again, so the gate must see it.
      if ((t === 'assistant-text' || t === 'tool-use') && !this.paused && !this.finalizing) this._liveAgain(stepId);
      if (t === 'result' || t === 'error') return this._onTurnEnd(stepId, gen, t === 'error');
      if (this._bgTimer) this._armBgIdle(stepId, gen); // any message while waiting restarts the idle cap
      if (this.finalizing) this._armFinalize(stepId, gen); // late close-out output → keep waiting
      if (this._turnLive) this._armStall(stepId, gen);     // live-turn activity → (re)arm the stall watchdog
    };
  }

  // §Background tasks "The live set": a background-tasks event REPLACES the set; a task event adds
  // on started and removes on done — whichever feed arrives. Emptied per session in _startSession.
  _trackBackground(msg) {
    if (msg.type === 'background-tasks') this._bgTasks = new Set(msg.taskIds || []);
    else if (msg.type === 'task' && msg.phase === 'started') this._bgTasks.add(msg.taskId);
    else if (msg.type === 'task') this._bgTasks.delete(msg.taskId);
  }

  // The safety net (research 13 §1.3): activity from the current session after the runner thought
  // the turn ended re-arms the gate, and lifts a needs-you nobody has answered yet.
  _liveAgain(stepId) {
    this._turnLive = true;
    if (!this.needsYou) return;
    this.needsYou = false;
    this._endWaits();
    this.emit('status', { state: 'running', step: stepId, detail: `${stepId}: working again` });
  }

  // The waiting rule (D-115): a clean end with background tasks live leaves the step live — no
  // escalation, no needs-you. The hand-back turn's own result is judged again by _onTurnEnd.
  _waitBackground(stepId, gen) {
    this._turnLive = true;
    this.emit('status', { state: 'running', step: stepId,
      detail: `${stepId}: waiting on ${this._bgTasks.size} background agent(s)` });
    this._armBgIdle(stepId, gen);
  }

  // The idle cap: no session message for bgIdleMs while waiting → treat the set as empty and judge
  // the turn end as today (escalate or needs-you).
  _armBgIdle(stepId, gen) {
    clearTimeout(this._bgTimer);
    this._bgTimer = setTimeout(() => {
      this._bgTimer = null;
      if (gen !== this._gen || this.paused) return;
      this._bgTasks.clear();
      // A plan close-out has no "judged as today" that waits: _onTurnEnd would stop it and report Plan
      // complete. Ask instead; the session stays alive, so a slow gate's report still finishes it.
      if (this._planSession) {
        this._turnLive = false;
        this.needsYou = true;
        this._needsYouAt = this.now();
        return this.emit('status', { state: 'needs-you', step: stepId,
          detail: `${stepId}: the close-out went quiet waiting on background work — answer in the panel, or Stop` });
      }
      this._onTurnEnd(stepId, gen, false);
    }, this.bgIdleMs);
  }

  // P16-S05: the SDK's rate-limit event → the UsageService as a source-tagged reading, plus ONE
  // ledger line per event so P16-S06 promotes on measured evidence instead of theory. Agreements
  // are written too, not just divergences (`diverged` flags them) — "the event was reliable" is
  // exactly as much evidence as "it wasn't", and it costs the same one line. Observe only: nothing
  // here can move the gate, which still decides on the poll's numbers alone (D-072). The record
  // carries no `startedAt`, so buildDigest skips it and the morning digest is unchanged.
  _recordUsageEvent(msg) {
    const rec = this.usageGate && this.usageGate.recordEvent && this.usageGate.recordEvent(msg);
    if (rec) this.appendLedger(this.project.path, { kind: 'usage-event', ...rec, at: new Date(rec.at).toISOString() });
  }

  // Mid-turn stall watchdog (P09-S05, D-030): if a live turn goes stallMs with no session
  // message, emit `stall` ONCE — notify-only, the turn itself is never touched. Re-armed by the
  // next message (in _wrapSend), so each fresh silent window past the threshold notifies once.
  // Cleared on turn end / teardown / pause. 0 (default) disables.
  _armStall(stepId, gen) {
    clearTimeout(this._stallTimer);
    if (this.stallMs <= 0) return;
    this._stallTimer = setTimeout(() => {
      if (gen !== this._gen || !this._turnLive || this.paused) return;
      this.emit('stall', { step: stepId, seconds: Math.round(this.stallMs / 1000) });
    }, this.stallMs);
  }

  // A turn ended. If NEXT advanced, the step's work is done → fresh session, next step.
  // If not, Claude is waiting on you (it asked a question) — keep the session ALIVE and
  // flag needs-you; your answer() continues it. (A genuine stall looks the same: you
  // just tell it what to do, or Stop.) A pause-driven turn end is ignored (this.paused).
  _onTurnEnd(stepId, gen, isError) {
    if (gen !== this._gen || this.paused) return; // paused = interrupt ended the turn; keep the id to resume
    this._turnLive = false;
    clearTimeout(this._stallTimer); // turn ended → the watchdog no longer applies
    clearTimeout(this._bgTimer); this._bgTimer = null; // this result is judged afresh below
    // Master-plan (PLAN COMPLETE) session ended: tear down for a fresh context, then re-read
    // the pointer via _runNext — it names a new step (continue), 'none' (finish), or still
    // PLAN COMPLETE with _advancedPlan set (finish, no re-run). No settle/git guard here.
    if (this._planSession) {
      // §Background tasks: the close-out audit runs its gates in the background, and stopping the
      // session kills them. Still PLAN COMPLETE with tasks live = still working, as for a step.
      if (!isError && this._bgTasks.size
        && /^PLAN COMPLETE/i.test(readPointer(this.project.path, this.project.lane) || '')) {
        return this._waitBackground(stepId, gen);
      }
      this._planSession = false;
      this._provider.stop(this.id);
      // An errored close-out must NOT be read as "Plan complete" — retry the master-plan session
      // once in a fresh context, then flag needs-you (P09-S03). A clean end continues.
      if (isError) {
        if (this._retries < 1) return this._retryPlan();
        this.needsYou = true;
        return this.emit('status', { state: 'needs-you', step: 'PLAN COMPLETE',
          detail: `errored during plan close-out (retried ${this._retries}×) — answer in the panel, or Stop` });
      }
      return setImmediate(() => this._runNext());
    }
    const after = splitNotBefore(readPointer(this.project.path, this.project.lane)).pointer;
    if (after && after !== stepId) { // pointer advanced = the step's work is done
      // §Ledger truth (P28-S03): one row per start. A later result from the same session (a
      // background job's hand-back, an owner message after the advance) only re-arms the settle.
      if (!this._stepRecorded) { this._stepRecorded = true; this._recordStep(stepId); }
      return this._beginFinalize(stepId, gen); // settle, then advance
    }
    if (!isError && this._bgTasks.size) return this._waitBackground(stepId, gen);
    // §Checkpoint (P28-S12, D-130): a clean end on a `CHECKPOINT:` line → a FRESH window on the same
    // step and tier. No attempt record (not a restart for §Stuck count), no escalation, no nudge; the
    // owner-reply and nudge flags and startedAt carry over. Any step, tagged or not.
    // ponytail: 10 per step (P05-S50 ran 10 rounds past its cap); the 11th waits on the owner.
    if (!isError && this._finalLine('CHECKPOINT')) {
      if (this._checkpoints >= MAX_CHECKPOINTS) {
        this.needsYou = true;
        this._needsYouAt = this.now();
        return this.emit('status', { state: 'needs-you', step: stepId,
          detail: `${stepId}: checkpointed ${MAX_CHECKPOINTS} times — answer in the panel to continue` });
      }
      this._checkpoints++;
      this.appendLedger(this.project.path, { kind: 'checkpoint', stepId, at: new Date(this.now()).toISOString() });
      this.emit('status', { state: 'running', step: stepId,
        detail: `${stepId} checkpointed (${this._checkpoints}/${MAX_CHECKPOINTS}) — restarting in a fresh window` });
      this._provider.stop(this.id);
      return this._startSession(stepId, adaptive.CHECKPOINT_PROMPT + (this._ownerReport || ''), null);
    }
    // Pointer unchanged. A clean result = Claude is waiting on you. An error tore the session
    // down — retry the step in a fresh session up to the bound before dropping to needs-you.
    if (isError && this._retries < MAX_RETRIES) return this._retryStep(stepId);
    // Adaptive steps (P24-S05): errored with the budget spent → step up into a FRESH session on the
    // new tier, budget reset. Top tier falls through to needs-you.
    if (isError && this._stepUp(stepId, 'errored')) {
      this._retries = 0;
      return this._startSession(stepId, this._stepPrompt(), null);
    }
    // §Clean-stop nudge (D-126): an adaptive step that stops clean — no NEEDS OWNER: line, no owner
    // reply in this step (§Owner reply, D-119) — is RESUMED once on the SAME tier with NUDGE_PROMPT.
    // The second clean stop waits on the owner. A clean stop never climbs a tier.
    const a = this._adaptive;
    if (!isError && a && !a.tags.ownerGate && !this._nudged && !this.ownerReplied && !this._finalLine('NEEDS OWNER')) {
      this._nudged = true;
      this.appendLedger(this.project.path, { kind: 'nudge', stepId, at: new Date(this.now()).toISOString() });
      this.emit('status', { state: 'running', step: stepId,
        detail: `${stepId} ended without advancing NEXT — nudging it once to finish${this._excerpt()}` });
      const id = this._provider.currentSessionId(this.id);
      this._provider.stop(this.id);
      return this._startSession(stepId, adaptive.NUDGE_PROMPT, id);
    }
    this.needsYou = true;
    this._needsYouAt = this.now(); // §Ledger truth: the owner wait starts here, ends at the answer
    const detail = isError
      ? `${stepId}: errored (retried ${this._retries}×) — answer in the panel to continue, or Stop`
      : `${stepId}: waiting on you — answer in the panel`;
    // Needs-you cause (P31-S04, D-153): the panel says WHY it waits. A tagged, non-owner-gated clean
    // stop below the top tier offers retryTier — the owner's one-click step up (retryUp below).
    const question = isError ? null : this._finalLine('NEEDS OWNER', true);
    const up = !isError && !question && a && !a.tags.ownerGate
      ? adaptive.stepUp(a.tags, this.project.engine || 'claude') : null;
    this._retryTier = up ? up.model : null;
    const cause = isError ? { cause: 'errored' } : question ? { cause: 'asked', question }
      : { cause: 'stopped', ...(up ? { tier: a.tags.model, retryTier: up.model } : {}) };
    this.emit('status', { state: 'needs-you', step: stepId, detail, ...cause });
  }

  // The panel's Retry button (P31-S04, §5 Needs-you cause): only while a clean stop offered
  // retryTier. One `owner-retry` escalation record, then a FRESH session one tier up. Else ignored.
  retryUp() {
    if (!this.running || !this.needsYou || !this._retryTier) return;
    const stepId = this.currentStep;
    this._retryTier = null;
    if (!this._stepUp(stepId, 'owner-retry')) return;
    this.needsYou = false;
    this._endWaits();
    this._retries = 0;
    this._provider.stop(this.id);
    this._startSession(stepId, this._stepPrompt(), null);
  }

  // A line starting `<word>:` in the turn's final text — `NEEDS OWNER:` is never escalated (§Adaptive
  // effort), `CHECKPOINT:` restarts fresh (§Checkpoint). Claude carries it in the result text; Codex's
  // result has none, so the last assistant text too.
  // `line` = return the matching line itself (the needs-you `question`), else a boolean.
  _finalLine(word, line = false) {
    const m = new RegExp(`^${word}:.*$`, 'm').exec(`${(this._lastResult && this._lastResult.text) || ''}
${this._lastText}`);
    return line ? (m ? m[0].trim() : null) : !!m;
  }

  // What the turn last said, for the nudge status (P26-S04): one line, first 100 chars.
  _excerpt() {
    const t = ((this._lastResult && this._lastResult.text) || this._lastText || '').replace(/\s+/g, ' ').trim();
    return t ? `: "${t.slice(0, 100)}${t.length > 100 ? '…' : ''}"` : '';
  }

  // Append one run-ledger record for a completed step (§Result event + run ledger, D-017).
  // Best-effort: appendLedger swallows any failure, so this never blocks or delays the loop.
  _recordStep(stepId) {
    const r = this._lastResult || {};
    const tokens = r.turnTokens != null ? r.turnTokens : (r.contextTokens != null ? r.contextTokens : null);
    this.appendLedger(this.project.path, {
      stepId,
      engine: this.project.engine || 'claude',
      ...this._modelEffort(),
      startedAt: new Date(this._stepStartedAtMs || this.now()).toISOString(),
      endedAt: new Date(this.now()).toISOString(),
      numTurns: r.numTurns != null ? r.numTurns : null,
      tokens,
      costUsd: r.costUsd != null ? r.costUsd : null,
      outcome: 'done',
      // Adaptive steps only (A-P24-01): an untagged record stays byte-identical; absent = false / 0.
      ...(this._adaptive ? { adaptive: true, escalations: this._adaptive.escalations,
        taggedModel: this._adaptive.tagged.model, taggedEffort: this._adaptive.tagged.effort } : {}),
      // §Ledger truth (P28-S05): only when they apply. Working time = endedAt − startedAt − both.
      ...(this._ownerWaitMs ? { ownerWaitMs: this._ownerWaitMs } : {}),
      ...(this._pausedMs ? { pausedMs: this._pausedMs } : {}),
    });
  }

  // Close any open needs-you or pause into this start's totals (§Ledger truth, P28-S05).
  _endWaits() {
    const now = this.now();
    if (this._needsYouAt != null) { this._ownerWaitMs += now - this._needsYouAt; this._needsYouAt = null; }
    if (this._pausedAt != null) { this._pausedMs += now - this._pausedAt; this._pausedAt = null; }
  }

  // Error retry (P05-S05): the errored session is already gone, so a bounded fresh session
  // reattempts the same step after a linear backoff. Stop or a usage-pause during the wait
  // cancels it (_finish clears the timer; the guard drops a stale fire).
  _retryStep(stepId) {
    this._retries++;
    const wait = this.retryBackoffMs * this._retries;
    this.emit('status', { state: 'running', step: stepId,
      detail: `${stepId} errored — retry ${this._retries}/${MAX_RETRIES} in ${Math.round(wait / 1000)}s` });
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (this.stopRequested || this.paused) return;
      this._startSession(stepId, this._stepPrompt(), null);
    }, wait);
  }

  // Plan-boundary retry (P09-S03): a master-plan close-out that errored is re-run ONCE in a fresh
  // session after a backoff. _runMasterPlan re-sets _planSession; _retries is preserved (reset once
  // at the boundary in _runNext, never here) so the second error drops straight to needs-you.
  _retryPlan() {
    this._retries++;
    const wait = this.retryBackoffMs * this._retries;
    this.emit('status', { state: 'running', step: 'PLAN COMPLETE',
      detail: `plan close-out errored — retry ${this._retries}/1 in ${Math.round(wait / 1000)}s` });
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (this.stopRequested || this.paused) return;
      this._runMasterPlan();
    }, wait);
  }

  // Pointer advanced = the step's work is done, but close-out (commit/push/summary) may still
  // be finishing. Hold the session ALIVE and wait finalizeMs of quiet before teardown, so the
  // close-out can't be cut off and the summary stays readable. Stop or an answer cancels it.
  // Codex `exec` is synchronous — the turn already ran to completion, so the settle window is
  // pure idle; skip it (0). Claude may still be closing out → keep the configured window. The
  // git-handoff guard in _advance stays the safety net for both engines. (P05-S08)
  get _finalizeWindowMs() { return (this.project.engine === 'codex') ? 0 : this.finalizeMs; }
  _beginFinalize(stepId, gen) {
    if (this._finalizeWindowMs <= 0) return this._advance(stepId, gen);
    this.finalizing = true;
    const secs = Math.round(this._finalizeWindowMs / 1000);
    this.emit('status', { state: 'finalizing', step: stepId,
      detail: `${stepId} done — settling ${secs}s for close-out (commit/push). Stop to hold here.` });
    this._armFinalize(stepId, gen);
  }
  // (Re)arm the quiet timer; each session message calls this so the timer only fires once
  // NOTHING has run for the full window (matches the standalone's byte-resets-the-timer rule).
  _armFinalize(stepId, gen) {
    clearTimeout(this._finalizeTimer);
    this._finalizeTimer = setTimeout(() => this._advance(stepId, gen), this._finalizeWindowMs);
  }
  // Quiet window elapsed (or disabled): teardown for a fresh context, then run the next step.
  async _advanceAsync(stepId, gen) {
    if (gen !== this._gen) return; // torn down / stopped mid-window
    this.finalizing = false; // first, as before P30-S04: a late message must not re-arm a second _advance
    // Handoff guard: never advance past a step whose work isn't committed + pushed. The
    // session is kept ALIVE so you (or a reply) can tell it to finish close-out, after which
    // the turn ends, the pointer is still advanced, and we settle → re-check → advance.
    // fetch:false — `clean` and `pushed` are both LOCAL questions, and gitState's fetch is a
    // network call that would cost up to 20s at every step boundary for nothing. Staleness is
    // checked in _runNext, where it actually matters. After each await, a bumped gen = aborted.
    const g = await this._checkGit({ fetch: false, stepEnd: true });
    if (gen !== this._gen) return;
    if (!g.clean || !g.pushed) {
      this.needsYou = true;
      const why = !g.clean ? 'uncommitted changes — the step never committed its work'
                           : 'commits not pushed to the remote';
      this.emit('status', { state: 'needs-you', step: stepId,
        detail: `${stepId} ended but close-out is incomplete (${why}). Tell it to finish the commit/push, or Stop.` });
      return;
    }
    // The guard above is free evidence that the step's work is committed AND pushed — exactly
    // §Claims' "release only after the close-out push". No new git call decides when.
    await this._releaseClaim(stepId);
    if (gen !== this._gen) return;
    this.stepsRun++;
    const after = splitNotBefore(readPointer(this.project.path, this.project.lane)).pointer;
    this._provider.stop(this.id); // teardown -> guarantees a fresh context next step
    this.emit('step-done', { from: stepId, to: after });
    if (this.stopRequested) return this._finish('idle', `Stopped after ${stepId}`);
    return setImmediate(() => this._runNext());
  }

  // Driven by every UsageService 'update'. Threshold crossings pause/resume the loop:
  //   between steps (gating) → start the step once usage drops
  //   mid-turn (paused)      → resume the same step once usage drops
  //   live turn + over       → interrupt now, remember the session id, wait
  onUsageUpdate() {
    if (!this.running || this.stopRequested) return;
    const over = this._over();
    if (this.gating) { if (!over) { this.gating = false; this.paused = false; this._runNext(); } return; }
    // A manual hold never auto-resumes on a usage drop — only resumeManual() clears it (D-023).
    if (this.paused) { if (!over && !this.manualPause) this._resume(); return; }
    if (over && this._turnLive) this._pause();
  }

  // Owner-driven Pause/Resume — BOTH engines since P16-S09 (D-077 retires D-023's Claude-only
  // half). Reuses the usage-gate pause machinery but flags it so a usage drop won't auto-resume a
  // hold the owner set. That machinery already runs on Codex (P16-S08 dropped _over()'s engine
  // exclusion): interrupt kills the child with `aborted` set — so it emits nothing and _pause()'s
  // own bookkeeping, not a turn-end, is what the loop acts on — and the thread id survives, so
  // _resume() re-enters the same step via `codex exec resume <thread>`.
  // No live turn (idle/gating/already paused) → nothing to pause.
  pauseManual() {
    if (!this.running || this.paused || !this._turnLive) return;
    this.manualPause = true;
    this._pause();
  }
  resumeManual() {
    if (!this.manualPause) return;
    this.manualPause = false;
    this._resume();
  }

  // Over threshold mid-turn: interrupt (stops the TURN, session id stays valid — D-005),
  // capturing the id BEFORE the interrupt so resume re-enters this exact session.
  _pause() {
    this._resumeId = this._provider.currentSessionId(this.id);
    this.paused = true;
    this._pausedAt = this.now(); // §Ledger truth: pausedMs runs until _resume or an answer
    this._turnLive = false;
    clearTimeout(this._stallTimer); // no live turn to watch while paused
    clearTimeout(this._bgTimer); this._bgTimer = null; // interrupt stops background agents too (P26-S01 probe)
    this._provider.interrupt(this.id);
    this.emit('paused', { reason: this.manualPause
      ? `Paused ${this.currentStep} — click Resume to continue`
      : `Paused ${this.currentStep} — ${this._gateWhy()}; resuming when every limit is back under` });
  }

  // Usage dropped back under while paused: re-enter the SAME step's session.
  _resume() {
    this.paused = false;
    this._endWaits();
    this.emit('resumed', {});
    this.emit('status', { state: 'running', step: this.currentStep, detail: `Resuming ${this.currentStep}…` });
    this._startSession(this.currentStep, RESUME_PROMPT, this._resumeId);
  }

  // Your reply from the panel. A live session takes it as a new turn (continues the step);
  // if none is live (Codex has no process between turns; Claude tears down on an errored turn),
  // chat() starts a fresh one — RESUMED onto the persisted thread/session id and driven by the
  // same turn-end wrapper, so the follow-up turn advances the loop instead of stalling (P05-S01).
  // Reuse the current generation (no bump): the step's session is still valid, so a live Claude
  // turn-end (its own wrapper) stays matched too.
  answer(text) {
    // Holding an owner step (§Owner steps): the answer IS the step's start, its text the report.
    if (this._ownerHold) {
      const held = this._ownerHold;
      this._ownerHold = null;
      return this._runStep(held, text);
    }
    this.needsYou = false;
    this._retryTier = null; // an answer ends the offer (P31-S04)
    this._endWaits(); // the owner answered: the needs-you (or the pause) ends now
    this.ownerReplied = true; // §Owner reply: no clean-stop nudge for the rest of this step
    clearTimeout(this._finalizeTimer); // typing during the settle window holds it & continues the session
    this.finalizing = false;
    // A composer send while paused is an explicit resume (D-027): clear the holds so the follow-up
    // turn's result is processed — otherwise _onTurnEnd's `this.paused` guard drops it and the loop
    // desyncs (pointer advances, runner never notices). Only the usage gate auto-resumes an unmanual
    // pause; a human reply resumes either kind.
    if (this.paused || this.manualPause || this.gating) {
      this.paused = false;
      this.manualPause = false;
      this.gating = false;
      this.emit('resumed', {});
    }
    this._turnLive = true;
    this._lastText = '';
    const stepId = this.currentStep;
    this.emit('status', { state: 'running', step: stepId, detail: `Continuing ${stepId}…` });
    const options = { ...this._modelEffort(), permissionMode: this.project.mode,
      maxTurns: this.project.maxTurns, resume: this._provider.currentSessionId(this.id) || undefined };
    this._provider.chat({ id: this.id, cwd: this.project.path, prompt: text, options }, { send: this._wrapSend(stepId, this._gen) });
  }
}

module.exports = { Runner, MAX_STEPS, MAX_RETRIES, RESUME_PROMPT, gitState, trunkRef, pullFfOnly, stopTimeReached, splitNotBefore,
  appendLedger, readLedger, buildDigest, stuckSignal, STUCK_REPEATS, openDiagnostic,
  DIAGNOSIS_SECTIONS };
