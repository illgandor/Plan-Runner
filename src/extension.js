// Plan Runner extension entry — the VS Code shell that replaces Electron's main.js.
// Owns: the per-workspace on/off toggle (status bar), the chat webview, and the Runner.
// The heavy lifting (SDK session, step loop) lives in session.js / runner.js, untouched
// from their Electron origins except that they now talk to a webview, not a BrowserWindow.
const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const session = require('./session');
const engine = require('./engine');
const mcp = require('./mcp');
const { Runner, readLedger, buildDigest } = require('./runner');
const { isMasterPlan, readPointer, readPlanFraction } = require('./progress');
const claims = require('./claims');   // ONLY for the break command — the runner has its own injection
const { projectKey } = require('./project-key');
const skills = require('./skills');
const updater = require('./updater');
const { usageFor, stopUsage, resetText } = require('./usage');
const { startPresence, runState, claimStep } = require('./presence');
const { laneRefresher, planText, LANE_REFRESH_MS } = require('./lanes');
const { startWaitWatch, waitOverText } = require('./wait-watch');
const { answerAsk } = require('./agent-ask');
const { logRejection } = require('./rejections');
const { SETTING_SPEC, clampSetting } = require('./settings-spec'); // the ten ⚙ keys + their clamp

// Capability lists live in engine.js (single source of truth). caps() gives the SELECTED
// engine's models/efforts/permissionModes so the dropdowns and validation re-skin per engine.
// The Claude model list is enriched with whatever the user's CLI last reported (cached in
// globalState, account-wide) so a newly-released model appears without an extension update.
const ENGINES = ['claude', 'codex'];
function modelCache() { const c = ctx && ctx.globalState.get('planRunner.claudeModels'); return engine.validModelRows(c) ? c : null; }
function caps() { return engine.capabilities(state.engine, modelCache()); }

// Plan Runner's OWN defaults for the Claude "default" pick — not the SDK/CLI default (S0093).
// Model = the latest Opus, 1M context (the `opus[1m]` alias auto-tracks the newest opus). Effort =
// high (owner-chosen). effectiveModel/Effort map the picker's '(default)' to these at send time; the
// picker still shows '(default)' and any explicit pick passes through untouched. Codex keeps its own default.
const PR_DEFAULT_MODEL = 'opus[1m]';
const PR_DEFAULT_EFFORT = 'high';
function effectiveModel() { return (state.engine === 'claude' && state.model === '(default)') ? PR_DEFAULT_MODEL : state.model; }
function effectiveEffort() { return (state.engine === 'claude' && state.effort === '(default)') ? PR_DEFAULT_EFFORT : state.effort; }
// Resolved id of the default model for the expanded "default - …" label. Primary source is the
// last init.model seen while default was picked (100% reliable — every session reports it; persisted
// so it survives reloads); the catalog is a secondary source. Null only before the first default run
// AND with no catalog → label reads just "default". (S0094: catalog fetch is flaky, init.model isn't.)
function defaultModelResolved() {
  if (state.engine !== 'claude') return null;
  const rows = modelCache() || []; // catalog wins when present (reflects a CLI upgrade immediately)…
  const r = rows.find((x) => x.value === PR_DEFAULT_MODEL)
         || rows.find((x) => /\[1m\]$/.test(x.value || '') && /opus/i.test((x.value || '') + (x.resolvedModel || '')));
  if (r) return r.resolvedModel || r.value;
  return ctx.globalState.get('planRunner.defaultModelResolved') || null; // …else the last default run's init.model
}
// A session started: if the default is the active pick, its init.model IS what "default" resolves to —
// remember it so the label is reliable regardless of the catalog request. (S0094)
function onInitModel(model) {
  if (!model || state.engine !== 'claude' || state.model !== '(default)') return;
  if (ctx.globalState.get('planRunner.defaultModelResolved') === model) return;
  ctx.globalState.update('planRunner.defaultModelResolved', model);
  sendConfig(); // refresh the "default - <model>" label
}

// Cache the live CLI's model catalog (supportedModels() rows) account-wide and repaint the picker
// if it changed. Rows carry the exact resolved version, so the dropdown shows versioned labels.
// Never throws: model discovery is additive and best-effort; a bad/empty list keeps the last-good.
function cacheModelRows(rows) {
  try {
    if (!Array.isArray(rows) || !rows.length) return;
    const prev = ctx.globalState.get('planRunner.claudeModels') || [];
    if (JSON.stringify(rows) === JSON.stringify(prev)) return;
    ctx.globalState.update('planRunner.claudeModels', rows);
    clampSelections(); // snap a persisted pick the new list no longer offers back to (default)
    sendConfig();      // re-fill the model dropdown with the versioned list
  } catch { /* discovery is best-effort — never break the session sink */ }
}
// From the `session:models` sink event (a real run reported its catalog).
function onModels(payload) { cacheModelRows(payload && payload.models); }
// One-shot proactive seed so the versioned picker appears WITHOUT starting a run: only for Claude,
// only when the cache isn't already valid rows (empty OR a stale pre-v0.2.6 string cache → re-fetch),
// best-effort (fetchModels swallows all failure to []). (P10 · S0092)
function seedModels() {
  if (state.engine !== 'claude') return;
  if (modelCache()) return;
  const cwd = workspaceDir() || require('os').homedir();
  session.fetchModels(cwd).then(cacheModelRows).catch(() => {});
}

// Snap model/effort/mode to what the CURRENT engine actually offers, and persist. Guards the
// P03-S02 stall: a persisted `auto` on a Codex CLI too old for auto-review must fall back to a
// real mode (plan), never spawn an on-request turn that hangs with no reviewer.
function clampSelections() {
  const c = caps();
  const modelIds = engine.modelValues(c.models); // items may be {value,label} objects now
  if (!modelIds.includes(state.model)) {
    // A dropped standard-context pick (e.g. 'opus') migrates to its 1M sibling if offered, else (default).
    const oneM = state.model + '[1m]';
    state.model = modelIds.includes(oneM) ? oneM : modelIds[0];
    ctx.workspaceState.update('planRunner.model', state.model);
  }
  if (!c.efforts.includes(state.effort)) { state.effort = c.efforts[0]; ctx.workspaceState.update('planRunner.effort', state.effort); }
  if (!c.permissionModes.some((pm) => pm.value === state.mode)) { state.mode = c.permissionModes[0].value; ctx.workspaceState.update('planRunner.mode', state.mode); }
}
// Tell the user why auto/acceptEdits vanished when the Codex CLI can't do auto-review (P03-S02).
function notifyIfAutoReviewGated() {
  if (state.engine === 'codex' && caps().autoReviewUnavailable)
    post({ kind: 'info', text: require('./codex').AUTO_REVIEW_UNAVAILABLE_MSG });
}

let ctx = null;
let view = null;        // the live WebviewView (null until the panel is opened)
let runner = null;
let usage = null;       // this window's engine's account-wide UsageService (useUsage)
let statusItem = null;
let runningStep = null; // id shown in the status bar while a step is in flight (null = none)
let lastNotify = null;  // dedupe key so a repeated transition doesn't re-fire an OS notification
let state = { enabled: false, engine: 'claude', model: '(default)', effort: '(default)', mode: 'auto' };
let skillNote = null;   // one-line result of the on-activate skill install, shown in the panel
let presence = null;    // the presence cadence loop (P10-S05); null until something calls syncPresence()

// P10-S05: presence rides runner EVENTS, never the runner's step path — a dead server can't delay a
// step (D-038). runningStep is the same "is a step live here" the status bar uses. The loop itself
// stays dark (no timer, no request) when unconfigured or when there's no git remote (D-039).
function syncPresence() {
  const p = project();
  if (!p) return presence && presence.stop();
  if (!presence) {
    const c = vscode.workspace.getConfiguration('planRunner');
    presence = startPresence({
      settings: { url: c.get('presenceUrl', ''), token: c.get('presenceToken', ''), name: c.get('presenceName', '') },
      cwd: p.path,
      onPeers: (peers) => post({ kind: 'presence', peers }), // S06 renders it; the token never goes to the webview
      // P20-S03: the active handoff surface. It TELLS a human and stops there — it never starts the
      // step (doc 05 §4.3): INV-8 asks that unattended runs not block, not that idle windows begin
      // working on their own. Keyed on the step id, so notify()'s existing dedupe covers a repeat.
      onHandoff: (step) => notify('handoff:' + step, 'info',
        `Plan Runner: ${step} is free — the claim that blocked you has been released.`),
    });
    // P12-S05: seed a fresh loop from whatever the meter already knows, so a settings edit (which
    // disposes the loop) doesn't blank this window's usage row until the next poll lands.
    if (usage) presence.setUsage(usage.snapshot());
  }
  // runningStep only says WHICH step this window is on — it is set by every status that carries one
  // and cleared only by 'done', so it stays set through a question, a hold and a finished-but-never-
  // closed run. The runner's live flags say what that step is actually DOING (A-P10-09); read them
  // per beat rather than shadowing them in a variable that another event has to remember to clear.
  // P20-S02: the lane IS presenceName (D-079), so p.lane is that same one string. The claim is read
  // off the runner's OWN field per beat — on the events this function already runs on (status/done/
  // paused), never by a call INTO the runner, which gains no presence reference at all (INV-4).
  // Not shadowed in a variable here for the same reason A-P10-09 stopped shadowing the state: a copy
  // is a copy some other event has to remember to clear, and the one that forgets ships a stale lock.
  presence.update({ visible: !!(view && view.visible), step: runningStep,
    state: runState({ step: runningStep, paused: runner?.paused, needsYou: runner?.needsYou }),
    lane: p.lane || null, claim: claimStep(runner?._claim),
    // P28-S11 (§Lane count): the same combined text the status bar shows; absent when unknown.
    plan: laneCount && laneCount.path === p.path ? laneCount.text : null });
}

// §Wait over (P33-S05): one watch, for the wait the last run ended on. It only tells — Start stays the
// owner's (D-171). A change of the workspace's first folder restarts the extension host, so deactivate covers it.
let waitWatch = null;
function stopWaitWatch() { waitWatch?.stop(); waitWatch = null; }
function watchWait(step) {
  const { path: cwd, lane } = runner.project;
  waitWatch = startWaitWatch({ cwd, lane, step, onOver: () => {
    const text = waitOverText(step, lane);
    post({ kind: 'info', text });
    notify('wait-over:' + step, 'info', `Plan Runner: ${text}`);
  } });
}

// One OS notification per transition (needs-you/paused warn, done info). Dedupe on `key` so a
// repeated status doesn't spam; going active again (running/finalizing/resumed) clears the key.
function notify(key, level, message) {
  if (key === lastNotify) return;
  lastNotify = key;
  (level === 'info' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage)(message);
}

function workspaceDir() {
  const f = vscode.workspace.workspaceFolders;
  return f && f[0] ? f[0].uri.fsPath : null;
}
function project() {
  const dir = workspaceDir();
  if (!dir) return null;
  return { id: dir, path: dir, name: path.basename(dir), engine: state.engine, model: effectiveModel(), effort: effectiveEffort(), mode: state.mode,
    // The lane IS presenceName (D-079) — one identity across lane, claim and presence, so there is
    // no planRunner.laneName to keep in sync. Unset → '' → readPointer's bare, unlaned behaviour.
    lane: vscode.workspace.getConfiguration('planRunner').get('presenceName', ''),
    maxTurns: vscode.workspace.getConfiguration('planRunner').get('maxTurns', 0),
    maxStepsPerRun: vscode.workspace.getConfiguration('planRunner').get('maxStepsPerRun', 0),
    stopAtTime: vscode.workspace.getConfiguration('planRunner').get('stopAtTime', '') };
}
function post(msg) { if (view) view.webview.postMessage(msg); }

// P26-S06 (§Lane view): the other lanes, read from their pushed branches. Fire-and-forget — the
// guard in lanes.js keeps one read in flight and nothing on the run path awaits it.
// P28-S10 (§Lane count): the last combined count a lane read handed back, kept per project path, so
// the status bar and the splash show it in place of this branch's board.
const refreshLanesNow = laneRefresher(post);
let laneCount = null; // { path, text } | null
function refreshLanes() {
  const p = project();
  if (!p || !view) return;
  refreshLanesNow(p.path, p.lane).then((c) => {
    if (c === undefined) return; // failed read → keep the last count
    laneCount = c ? { path: p.path, text: c } : null;
    updateStatusBar();
    postSplash(p);
    syncPresence(); // P28-S11: hands the count to the loop; the next beat carries it
  }).catch(logRejection('extension.refreshLanes')); // the read never rejects; this callback can
}

// Take a stuck claim off the other driver — a COMMAND, never a runner branch (research 03
// §4.3/§4.4, INV-8). Nothing in the run loop can reach this function; that split is the whole
// reason unattended running is safe, because the loop can take, release and reclaim its own but
// can never break someone else's. Every path here needs a human: a step id, the holder shown back
// to them, a REQUIRED reason, and a modal confirm.
async function breakClaimCommand() {
  const p = project();
  if (!p) return void vscode.window.showWarningMessage('Open a project folder first.');
  const step = ((await vscode.window.showInputBox({ title: 'Plan Runner: Break a Step Claim',
    // No prefill: the lane-qualified pointer names OUR next step, which is precisely NOT the one
    // the other driver is holding — a wrong default in a destructive dialog is worse than none.
    prompt: 'Which step\'s claim should be broken? (e.g. P18-S04)',
    validateInput: (v) => ((v || '').trim() ? null : 'Name the step whose claim you are breaking.'),
  })) || '').trim();
  if (!step) return;                                   // dismissed — a break is never assumed
  const { refKey } = projectKey(p.path);
  const h = await claims.holder(p.path, step, { refKey });
  const none = claims.nothingToBreak(step, h);
  if (none) return void vscode.window.showInformationMessage(none);
  const held = `${h.driver || '(unknown)'} on ${h.host || '(unknown)'} since ${h.ts || '(unknown)'}`;
  const reason = ((await vscode.window.showInputBox({ title: `Break the claim on ${step}`,
    prompt: `Held by ${held}. Why are you breaking it?`,
    validateInput: (v) => ((v || '').trim() ? null : 'A break must be attributed: give a reason.'),
  })) || '').trim();
  if (!reason) return;
  const go = await vscode.window.showWarningMessage(`Break the claim on ${step}? Held by ${held}.`,
    { modal: true, detail: `It will be reattributed to you (${p.lane || 'no lane set'}) with your reason.` },
    'Break claim');
  if (go !== 'Break claim') return;
  const res = await claims.breakClaim(p.path,
    { step, refKey, driver: p.lane, host: require('os').hostname(), reason }, h.sha);
  const msg = res.verdict === 'taken'
    ? `Broke the claim on ${step} (was ${held}) — you hold it now. Reason: ${reason}`
    // `held` here means it changed hands while the dialog was open; the lease caught it (§4.4).
    : `Did not break ${step} — ${res.verdict}. ${res.detail || ''}`.trim();
  // Not notify(): that dedupes STATUS transitions, and a second deliberate break must still be said.
  (res.verdict === 'taken' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage)(msg);
  post({ kind: 'info', text: msg });
}
// Repopulate the webview's engine + model/effort/permission dropdowns for the current engine.
function sendConfig() {
  const c = caps();
  post({ kind: 'config', enabled: state.enabled, engine: state.engine,
    model: state.model, effort: state.effort, mode: state.mode, version: require('../package.json').version,
    engines: ENGINES, models: c.models, efforts: c.efforts, modes: c.permissionModes,
    // The expanded "default - …" labels: what Plan Runner's default model/effort resolve to (S0093).
    defaultModelResolved: defaultModelResolved(), defaultEffort: state.engine === 'claude' ? PR_DEFAULT_EFFORT : null,
    autoSkipQuestionSeconds: vscode.workspace.getConfiguration('planRunner').get('autoSkipQuestionSeconds', 0),
    finalizeQuietSeconds: usageConfig().finalizeSec });   // panel-side only; 69 is not a number the loop treats specially
}
// §Config keys — application-scoped, read the same in every window (D-004).
function usageConfig() {
  const c = vscode.workspace.getConfiguration('planRunner');
  return { threshold: c.get('pauseThresholdPct', 90),                 // session %
    weekThreshold: c.get('pauseWeekThresholdPct', 90),                // weekly (all models) %
    fableThreshold: c.get('pauseFableThresholdPct', 90),              // weekly per-model %, model-scoped
    pollSec: c.get('usagePollSeconds', 60), finalizeSec: c.get('finalizeQuietSeconds', 120) };
}
function postSettings() {
  const c = vscode.workspace.getConfiguration('planRunner');
  const values = {};
  for (const [key, spec] of Object.entries(SETTING_SPEC)) values[key] = c.get(key, spec.def);
  post({ kind: 'settings', values });
}
// Frozen §Webview⇄host shape (`checked` is additive — no existing field changed). `paused`
// reflects the Runner holding on the usage gate (S08); `checked` dates a stale reading.
// `model` rides along so the panel can dim the per-model bar when this run isn't on that model —
// the same scoping the gate applies (a Fable week never holds an Opus run).
function postUsage(s) { post({ kind: 'usage', engine: state.engine, session: s.session, week: s.week,
  fable: s.fable, fableLabel: s.fableLabel, max: s.max, threshold: s.threshold,
  weekThreshold: s.weekThreshold, fableThreshold: s.fableThreshold,
  model: runner && runner.running ? runner.gateModel() : effectiveModel(), // D-107: the live step's model
  paused: !!(runner && runner.paused), error: s.error, checked: s.checked,
  // P16-S03: the clock is formatted HERE (usage.js resetText, pure + tested) so the panel only
  // paints a string it is given and decides nothing — '' when there is no clock to show.
  sessionResets: resetText(s.sessionResetsAt), weekResets: resetText(s.weekResetsAt),
  // P16-S06: the two Claude sources disagreeing, while they disagree — already a formed sentence,
  // null when there is nothing to say.
  divergence: s.divergence }); }

// " · done/total" from PROGRESS.md, or "" when unreadable/not a master-plan project (P09-S15).
// A laned project's combined count replaces it once a lane read returned one (P28-S10).
function planFrac(dir) {
  return planText(readPlanFraction(dir), laneCount && laneCount.path === dir ? laneCount.text : null);
}
function postSplash(p) {
  post({ kind: 'splash', text: p ? `Workspace: ${p.name}${planFrac(p.path)} — NEXT: ${readPointer(p.path, p.lane) || '(none)'}` : 'Open a master-plan project folder to begin.' });
}

function updateStatusBar() {
  const base = `$(${state.enabled ? 'play-circle' : 'circle-slash'}) Plan Runner: ${state.enabled ? 'On' : 'Off'}`;
  const p = project();
  statusItem.text = (runningStep ? `${base} — ${runningStep}` : base) + (p ? planFrac(p.path) : '');
  statusItem.tooltip = runningStep ? `Running ${runningStep}` : 'Toggle Plan Runner auto-run for this workspace';
  statusItem.show();
}

function setEnabled(v) {
  state.enabled = v;
  ctx.workspaceState.update('planRunner.enabled', v);
  updateStatusBar();
  post({ kind: 'enabled', value: v });
  if (!v) stopWaitWatch();
  if (!v && runner) runner.abort(); // disabling the workspace tears down now, not gracefully
}

// P30-S03: the window's meter is its engine's account-wide service (usage.js usageFor). Only that
// one polls here: a switch stops the old engine's poll and keeps its readings (same account).
function useUsage(engine) {
  const next = usageFor(engine, usageConfig());
  if (next === usage) return;
  usage?.stop();
  usage = next;
  // Presence FIRST, then the gate, then the repaint. onUsageUpdate() can run _runNext()/_pause()
  // — the whole step machine — and postUsage() touches the webview; a throw in either used to
  // starve the reading that trails them, and a fire-and-forget report must not ride behind the
  // runner state machine. It reports on presence's own already-armed tick (D-053), not this poll.
  // One listener per service, ever; a service this window switched away from stays quiet here.
  if (!next.listenerCount('update')) next.on('update', (s) => {
    if (next !== usage) return;
    presence?.setUsage(s); if (runner) runner.onUsageUpdate(); postUsage(s);
  });
  if (runner) runner.usageGate = next;
  next.setConfig(usageConfig()); // settings may have moved while it sat idle; emits → repaint
  next.start();
}

function ensureRunner() {
  const stallMs = vscode.workspace.getConfiguration('planRunner').get('stallNotifySeconds', 0) * 1000;
  if (runner) { runner.project = project(); runner.finalizeMs = usageConfig().finalizeSec * 1000; runner.stallMs = stallMs; return runner; } // pick up edits
  const p = project();
  if (!p) return null;
  runner = new Runner(p, { usageGate: usage }); // S08: crossing the threshold pauses/resumes the loop
  runner.finalizeMs = usageConfig().finalizeSec * 1000; // settle window between steps (S: finalizeQuietSeconds)
  runner.stallMs = stallMs; // mid-turn stall watchdog (S: stallNotifySeconds; 0 = off) — P09-S05
  runner.on('status', (s) => {
    post({ kind: 'status', ...s });
    if (s.step) runningStep = s.step;                                    // running/finalizing/needs-you carry the step
    // Active again → re-arm notifications, and forget any refusal: a window that is working needs
    // no invitation to work (P20-S03).
    if (s.state === 'running' || s.state === 'finalizing') { lastNotify = null; if (presence) presence.setRefused(null); }
    else if (s.state === 'needs-you') notify('needs-you:' + s.step, 'warn', `Plan Runner: ${s.detail || s.step + ' needs you'}`);
    updateStatusBar();
    syncPresence(); // new step / new state → heartbeat it (fire-and-forget, never awaited)
  });
  runner.on('step-started', (s) => post({ kind: 'step-started', ...s }));
  runner.on('step-done', (d) => { post({ kind: 'step-done', ...d }); updateStatusBar(); refreshLanes(); }); // PROGRESS.md advanced → refresh fraction + lanes
  runner.on('done', (d) => {
    post({ kind: 'done', ...d });
    runningStep = null; updateStatusBar();
    syncPresence(); // run over → drop back to the idle cadence
    // P20-S03: a run that ended on the OTHER driver's claim is the only thing that arms the handoff
    // signal. Read off the runner's own field on an event it already emits — never by a call into
    // the runner, which gains no presence reference (INV-4). syncPresence above created the loop.
    if (presence && runner._claim && runner._claim.verdict === 'held') presence.setRefused(runner._claim.step);
    stopWaitWatch();
    if (d.waitsOn) watchWait(d.waitsOn);
    postDigest(d.startedAtMs); // P09-S16: one "what did it do while I slept?" block at run end
    if (d.state === 'done') notify('done', 'info', `Plan Runner: ${d.detail || 'run complete'}`);
    else if (d.state === 'error') notify('error', 'warn', `Plan Runner: ${d.detail || 'run errored'}`);
  });
  runner.on('notice', (n) => post({ kind: 'info', text: n.text })); // §Kept warning: a chat row, not the status line
  // Mid-turn stall watchdog (P09-S05, D-030): one OS warning + panel line per silent window; the
  // turn is untouched. Dedupe via lastNotify so a re-armed stall on the same step won't spam.
  runner.on('stall', (s) => {
    const key = 'stall:' + s.step;
    if (key === lastNotify) return;
    notify(key, 'warn', `Plan Runner: ${s.step} — no output for ${s.seconds}s (still running).`);
    post({ kind: 'info', text: `⚠ No output from ${s.step} for ${s.seconds}s — the turn may be stalled.` });
  });
  // syncPresence here because 'paused' is the ONE transition with no status event behind it — the
  // gate and the manual hold both emit only this. 'resumed' needs none: a status(running) follows it.
  runner.on('paused', (d) => { post({ kind: 'paused', reason: d.reason }); postUsage(usage.snapshot()); syncPresence(); notify('paused', 'warn', `Plan Runner paused — ${d.reason}`); });
  runner.on('resumed', () => { post({ kind: 'resumed' }); postUsage(usage.snapshot()); lastNotify = null; });
  return runner;
}

// P09-S16: post the run digest (steps/tokens/wall) as one info block when a run ends. Reads the
// ledger best-effort (D-017) — a missing/garbled file or no in-window records → nothing posted,
// never an error at teardown.
function postDigest(sinceMs) {
  const p = project();
  if (!p || sinceMs == null) return;
  try {
    const line = buildDigest(readLedger(p.path), sinceMs);
    if (line) post({ kind: 'info', text: line });
  } catch { /* digest is best-effort — never break run teardown */ }
}

// ---- Webview message handling ----
async function onMessage(m) {
  const p = project();
  switch (m.type) {
    case 'ready':
      sendConfig();
      seedModels(); // fetch the versioned model catalog once so the picker shows versions pre-run (P10)
      notifyIfAutoReviewGated(); // panel opened already on an auto-review-incapable Codex
      if (usage) postUsage(usage.snapshot()); // paint whatever's been read so far
      if (skillNote) post({ kind: 'info', text: skillNote });
      postSplash(p);
      refreshLanes(); // panel open (P26-S06)
      break;
    case 'start': {
      if (!p) { const msg = 'Open a project folder first.'; post({ kind: 'info', text: msg }); vscode.window.showWarningMessage(msg); break; }
      if (!isMasterPlan(p.path)) {
        const msg = `No PROGRESS.md in ${p.name} — not a master-plan project. Run the master-plan skill here first.`;
        post({ kind: 'info', text: msg }); vscode.window.showWarningMessage(msg); break;
      }
      if (!state.enabled) {
        const pick = await vscode.window.showWarningMessage('Plan Runner is Off for this workspace.', 'Turn On & Start');
        if (pick !== 'Turn On & Start') { post({ kind: 'info', text: 'Toggle Plan Runner On (status bar, bottom-left) to start.' }); break; }
        setEnabled(true);
      }
      post({ kind: 'info', text: `Starting — NEXT: ${readPointer(p.path, p.lane)}` });
      stopWaitWatch();
      ensureRunner()?.start();
      break;
    }
    case 'stop':   // graceful: finish the current step, then halt (D-022)
      stopWaitWatch();
      runner?.stop();
      break;
    case 'abort':  // hard: tear the session down now, mid-step
      stopWaitWatch();
      runner?.abort();
      break;
    case 'pause':  // owner hold the live turn — either engine since P16-S09 (D-077)
      runner?.pauseManual();
      break;
    case 'resume': // continue the same step after a manual pause
      runner?.resumeManual();
      break;
    case 'retryUp': // needs-you Retry: a fresh session one tier up (P31-S04, D-153)
      runner?.retryUp();
      break;
    case 'send':
      if (!p) return;
      if (runner && runner.running) runner.answer(m.text);        // continues the live step
      else engine.provider(p.engine).chat({ id: p.id, cwd: p.path, prompt: m.text, // plain chat when not auto-running
        options: { model: p.model, effort: p.effort, permissionMode: p.mode } }); // p.* already mapped via effectiveModel/Effort
      break;
    case 'interrupt':
      // During a RUN this must go through the runner (interruptTurn → the manual-pause path): a raw
      // provider.interrupt() never tells the loop, and the turn-end it produces reads as a completed
      // turn — the loop advances past the step or retries it, and Stop then can't reach it. The
      // webview hides ✋ Interrupt while running; this is the host-side backstop. No run → plain
      // chat, where the raw interrupt is exactly right (there is no loop to desync).
      if (runner && runner.running) runner.interruptTurn();
      else if (p) engine.provider(p.engine).interrupt(p.id);
      break;
    // 'discard' (P06-S06) is GONE — D-059. Its modal promised "edits made since the step started",
    // but the checkpoint rewind was only reachable on Claude with a live session; every other case
    // (Codex, an errored turn that already tore the session down, canRewind:false) fell through to
    // `git checkout -- .` on the whole repo, which also threw away uncommitted work the owner did
    // before the run. Source Control does this properly, per file, with a diff you read first.
    case 'openFile': {   // P09-S12: clickable tool-row / diff paths open in the editor
      const raw = String(m.path || '');
      if (!raw) break;
      const abs = path.isAbsolute(raw) ? raw : (p ? path.join(p.path, raw) : raw);
      try { await vscode.window.showTextDocument(vscode.Uri.file(abs)); }   // rejects if missing → quiet info
      catch { post({ kind: 'info', text: `Could not open ${raw}.` }); }
      break;
    }
    case 'askAgent':   // P27-S04 (§Agent ask, D-120): a separate one-shot query — never the runner, run or not
      answerAsk(m, p && p.path, post).catch(logRejection('extension.answerAsk'));
      break;
    case 'permission':
      session.resolvePermission({ requestId: m.requestId, decision: m.decision });
      break;
    case 'dialog': // AskUserQuestion answer/skip (P06-S07)
      session.resolveDialog({ requestId: m.requestId, answers: m.answers, cancelled: m.cancelled });
      break;
    case 'setEngine': {
      if (runner && runner.running) {
        // Engine is run-scoped: switching mid-run would desync the poller/session. Refuse and
        // snap the dropdown back (the webview greys it too, this is the host-side backstop).
        post({ kind: 'info', text: 'Stop the run to switch engine.' });
        sendConfig();
        break;
      }
      const next = ENGINES.includes(m.value) ? m.value : 'claude';
      if (next === 'codex' && !require('./codex-path').findCodex()) {
        // Codex not installed: don't switch — tell the user and snap the dropdown back to Claude.
        post({ kind: 'info', text: 'Codex CLI not found. Install it and run `codex login`, then pick Codex again.' });
        sendConfig();
        break;
      }
      state.engine = next;
      ctx.workspaceState.update('planRunner.engine', state.engine);
      // Drop selections the new engine can't offer back to its default (first item).
      clampSelections();
      sendConfig(); // repopulate all four dropdowns for the new engine
      seedModels(); // switched to Claude with an empty cache → seed the versioned catalog (P10)
      notifyIfAutoReviewGated(); // explain the missing auto/acceptEdits on an old Codex CLI
      // Swap to the new engine's own service (P30-S03) — the panel can't paint Claude's numbers
      // as Codex's: they live on different instances. Never touches another window's poller.
      useUsage(state.engine);
      break;
    }
    case 'setModel': {
      const modelIds = engine.modelValues(caps().models);
      state.model = modelIds.includes(m.value) ? m.value : modelIds[0];
      ctx.workspaceState.update('planRunner.model', state.model);
      if (usage) postUsage(usage.snapshot()); // the per-model bar is scoped to the pick — repaint now, not next poll
      break;
    }
    case 'setEffort': {
      const efforts = caps().efforts;
      state.effort = efforts.includes(m.value) ? m.value : efforts[0];
      ctx.workspaceState.update('planRunner.effort', state.effort);
      break;
    }
    case 'setMode': {
      const modes = caps().permissionModes.map((pm) => pm.value);
      state.mode = modes.includes(m.value) ? m.value : modes[0];
      ctx.workspaceState.update('planRunner.mode', state.mode);
      break;
    }
    case 'getSettings':   // ⚙ popover opened — send current planRunner.* values (P08-S01)
      postSettings();
      break;
    case 'setSetting': {
      // Write one planRunner.* key to global config. Validate/clamp (src/settings-spec.js)
      // to the package.json contribution bounds, then echo the persisted values back to the popover.
      const v = clampSetting(m.key, m.value);
      if (v === undefined) break;             // unknown key / invalid value — ignore
      await vscode.workspace.getConfiguration('planRunner').update(m.key, v, vscode.ConfigurationTarget.Global);
      postSettings();                         // reflect the clamped/persisted value in the open popover
      break;
    }
    case 'attach': {
      // "Upload from computer": pick file(s); we hand Claude the path(s) as an @-reference
      // in the prompt — the agent Reads them with its filesystem tools (no upload needed
      // since the SDK runs locally with your files). Images work the same via Read.
      const picks = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach to prompt' });
      if (picks && picks.length) post({ kind: 'attached', paths: picks.map((u) => u.fsPath) });
      break;
    }
    case 'mcpList': {
      // In-panel MCP popover (P02-S07): the active engine's servers + statuses. No modal —
      // the webview renders the list and posts mcpAction for the buttons.
      post({ kind: 'mcp', engine: state.engine, servers: mcp.servers(state.engine, p ? session.mcpStatus(p.id) : {}) });
      break;
    }
    case 'mcpAction': {
      // Actions from the popover, routed to the active engine's CLI/terminal. reconnect tears
      // down the live session so the next turn/step re-inits and picks up config/auth changes.
      const eng = state.engine;
      if (m.action === 'reconnect') {
        if (p) { engine.provider(eng).stop(p.id); post({ kind: 'info', text: 'MCP: session reset — reconnects on the next run.' }); }
      } else if (m.action === 'open') mcp.openConfig(eng);
      else if (m.action === 'add') mcp.runCli(eng, 'add');
      else if (m.action === 'remove' && m.server) mcp.runCli(eng, 'remove', m.server);
      else if (m.action === 'get' && m.server) mcp.runCli(eng, 'get', m.server);
      break;
    }
  }
}

// ---- Webview view provider ----
class ChatViewProvider {
  resolveWebviewView(v) {
    view = v;
    v.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'src', 'webview')],
    };
    v.webview.html = html(v.webview);
    // SDK messages → panel; the model catalog is host-only (cached + repainted, never posted raw).
    // init.model is also captured host-side to keep the "default - <model>" label reliable (S0094).
    session.setSink((evt) => {
      if (evt.channel === 'session:models') return onModels(evt.payload);
      if (evt.channel === 'session:message' && evt.payload && evt.payload.msg && evt.payload.msg.type === 'init')
        onInitModel(evt.payload.msg.model);
      post(evt);
    });
    v.webview.onDidReceiveMessage((m) => onMessage(m).catch(logRejection(`extension.onMessage ${m && m.type}`)));
    // Presence timers exist only while the panel is visible (D-043): hiding it stops them.
    v.onDidChangeVisibility(syncPresence);
    syncPresence();
    // Other lanes (P26-S06): every 10 minutes while the panel is visible and no run is going.
    const laneTimer = setInterval(() => { if (v.visible && !runner?.running) refreshLanes(); }, LANE_REFRESH_MS);
    v.onDidDispose(() => { view = null; presence?.stop(); clearInterval(laneTimer); }); // don't post() into a torn-down webview
  }
}

function html(webview) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const uri = (f) => webview.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'src', 'webview', f));
  const csp = [
    `default-src 'none'`,
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  return `<!doctype html><html><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <link rel="stylesheet" href="${uri('chat.css')}">
  </head><body>
    <div id="app" data-logo="${uri('logo.png')}" data-logo-hacker="${uri('logo-hacker.png')}"></div>
    <script nonce="${nonce}" src="${uri('markdown.js')}"></script>
    <script nonce="${nonce}" src="${uri('presence-view.js')}"></script>
    <script nonce="${nonce}" src="${uri('tool-view.js')}"></script>
    <script nonce="${nonce}" src="${uri('chat.js')}"></script>
  </body></html>`;
}

// Install the skills the loop depends on (master-plan + next-step) into ~/.claude/skills
// if they're missing — same as the standalone app did. Never clobbers a customized copy.
// Returns a one-line note only when something was actually installed (else stays quiet).
function installSkills(force) {
  try {
    const results = skills.install({ force });
    const changed = results.filter((r) => r.action === 'installed' || r.action === 'updated');
    const names = [...new Set(changed.map((r) => r.name))]; // per-engine results → one line per skill name
    const stuck = [...new Set(results.filter((r) => r.action === 'backup-failed').map((r) => r.name))];
    const note = names.length ? `Skills ${force ? 'updated' : 'installed'}: ${names.join(', ')}` : null;
    if (!stuck.length) return note;
    // surfaced, not silent: these kept the on-disk copy because it couldn't be backed up
    return [note, `Skills left as-is (backup failed): ${stuck.join(', ')}`].filter(Boolean).join(' · ');
  } catch (e) {
    return `Could not install skills: ${String((e && e.message) || e)}`;
  }
}

function activate(context) {
  ctx = context;
  state.enabled = !!context.workspaceState.get('planRunner.enabled');
  state.engine = ENGINES.includes(context.workspaceState.get('planRunner.engine')) ? context.workspaceState.get('planRunner.engine') : 'claude';
  state.model = context.workspaceState.get('planRunner.model') || '(default)';
  state.effort = context.workspaceState.get('planRunner.effort') || '(default)';
  state.mode = context.workspaceState.get('planRunner.mode') || 'auto';
  clampSelections(); // drop a persisted mode the current engine can't honor (e.g. codex sans auto-review)
  // Refresh the skills once per extension version — install-if-missing alone meant an
  // update never delivered improved skills to anyone who already had a copy. Stamped in
  // globalState so it fires on an upgrade, not on every window. install() backs the old
  // copy up to <name>.bak before overwriting.
  const skillsFor = require('../package.json').version;
  const skillsStale = context.globalState.get('planRunner.skillsVersion') !== skillsFor;
  skillNote = installSkills(skillsStale);
  if (skillsStale) context.globalState.update('planRunner.skillsVersion', skillsFor);
  updater.start(context);           // poll GitHub Releases for a newer .vsix (D-003)

  // Account-wide usage poller, seeded from application-scoped §Config (D-004). The SOURCE is
  // picked by engine at construction (P16-S08) — Claude polls `/usage`, Codex reads its rollout.
  useUsage(state.engine);

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'planRunner.toggle';
  updateStatusBar();

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('planRunner.toggle', () => setEnabled(!state.enabled)),
    vscode.commands.registerCommand('planRunner.start', () => onMessage({ type: 'start' })),
    vscode.commands.registerCommand('planRunner.stop', () => onMessage({ type: 'stop' })),
    vscode.commands.registerCommand('planRunner.breakClaim', () => breakClaimCommand()),
    vscode.commands.registerCommand('planRunner.installSkills', () => {
      const note = installSkills(true) || 'Skills already up to date.';
      vscode.window.showInformationMessage(note); post({ kind: 'info', text: note });
    }),
    vscode.window.registerWebviewViewProvider('planRunner.chat', new ChatViewProvider(),
      { webviewOptions: { retainContextWhenHidden: true } }),
    // Config is application-scoped: a write in ANY window fires this in EVERY window.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (['pauseThresholdPct', 'pauseWeekThresholdPct', 'pauseFableThresholdPct', 'usagePollSeconds']
        .some((k) => e.affectsConfiguration('planRunner.' + k)))
        usage.setConfig(usageConfig()); // re-applies + emits 'update' → postUsage repaints
      if (e.affectsConfiguration('planRunner.finalizeQuietSeconds')) {
        if (runner) runner.finalizeMs = usageConfig().finalizeSec * 1000; // live-apply the settle window
        sendConfig();                                                     // and re-post it to the panel
      }
      if (e.affectsConfiguration('planRunner.stallNotifySeconds') && runner)
        runner.stallMs = vscode.workspace.getConfiguration('planRunner').get('stallNotifySeconds', 0) * 1000;
      if (e.affectsConfiguration('planRunner.autoSkipQuestionSeconds')) sendConfig(); // re-post so the webview picks up the new value
      if (e.affectsConfiguration('planRunner.presenceName')) stopWaitWatch(); // another lane now
      // Presence settings are read once per loop — dispose it so the edit takes effect without a reload.
      if (['presenceUrl', 'presenceToken', 'presenceName'].some((k) => e.affectsConfiguration('planRunner.' + k))) {
        presence?.stop(); presence = null; syncPresence();
      }
    }),
  );
}

function deactivate() { stopWaitWatch(); runner?.abort(); stopUsage(); presence?.stop(); } // shutdown = immediate teardown

module.exports = { activate, deactivate };
