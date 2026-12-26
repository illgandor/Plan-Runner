'use strict';
// One worker, many projects (PLAN-30 §5, research 24 §1). Orca runs ONE worker for every workspace
// in the window, so everything VS Code keeps per window is kept here per project PATH. The engine
// already keys sessions by path (project().id === path), so routing is a lookup, not a translation.
// Focus never carries a path (research 22 H9): workspace.changed gives an id, workspace.list joins it.
const path = require('path');
const { guard } = require('./guard');
const { createReplay } = require('./replay');
const { runState, claimStep } = require('../../src/presence');
const { waitOverText } = require('../../src/wait-watch');
const { DEFAULTS } = require('./settings');

// Runner events the panel renders, as VS Code's ensureRunner() posts them.
const RUNNER_EVENTS = {
  status: (s) => ({ kind: 'status', ...s }),
  'step-started': (s) => ({ kind: 'step-started', ...s }),
  'step-done': (d) => ({ kind: 'step-done', ...d }),
  done: (d) => ({ kind: 'done', ...d }),
  paused: (d) => ({ kind: 'paused', reason: d.reason }),
  resumed: () => ({ kind: 'resumed' }),
  notice: (n) => ({ kind: 'info', text: n.text }), // §Kept warning: a chat row, not the status line
};
const REQUESTS = new Set(['session:permission-request', 'session:dialog-request']);

function createProjects({
  orca,
  post,                                   // the batcher's push: worker → panel, already rate-safe
  isMasterPlan = require('../../src/progress').isMasterPlan,
  readPointer = require('../../src/progress').readPointer,
  usageFor = require('../../src/usage').usageFor,
  makeRunner = (project, usageGate) => new (require('../../src/runner').Runner)(project, { usageGate }),
  pendingFor = (p) => require('../../src/session').pending(p), // cards open before the record existed
  settings = { get: (k) => DEFAULTS[k], token: () => '' },     // settings.js (S15); defaults keep presence dark (D-039)
  state = null,                                                // state.js (S15); null = memory only
  makePresence = (rec, onPeers, onHandoff) => require('../../src/presence').startPresence({ cwd: rec.path, onPeers, onHandoff,
    settings: { url: settings.get('presenceUrl'), token: settings.token(), name: settings.get('presenceName') } }),
  startWaitWatch = require('../../src/wait-watch').startWaitWatch,
  notify = null,                  // notify.js (S17): every project's OS notifications
  onStatus = () => {},            // (focusedRecord|null, othersRunning) → status.js (S17)
  log = console.error,
}) {
  const records = new Map();    // path → record
  const workspaces = new Map(); // workspace id → path
  const requests = new Map();   // open card requestId → path (fallback for a cancel with no id)
  const listening = new Set();  // engines whose UsageService already fans out to us
  let focused = null;
  let visible = false;          // the panel heartbeat (S14, visibility.js) — one panel, so one flag for every loop

  function record(p) {
    let rec = records.get(p);
    if (!rec) {
      rec = {
        path: p, name: path.basename(p), runner: null, presence: null, waitWatch: null, step: null, status: null,
        replay: createReplay({ seed: pendingFor(p) }),
        state: { enabled: false, engine: 'claude', model: '(default)', effort: '(default)', mode: 'auto' }, // hydrate() persists it
        workspaceIds: new Set([...workspaces].filter(([, wp]) => wp === p).map(([id]) => id)),
      };
      records.set(p, rec);
    }
    return rec;
  }

  // Once per path: swap the memory default for the stored `ws:<path>:*` fields (S15), and bring an
  // enabled project's presence loop back as VS Code's window reload would.
  async function hydrate(p) {
    const rec = record(p);
    if (!state || rec.hydrated) return;
    rec.hydrated = true;
    rec.state = await state.load(p);
    if (rec.state.enabled && !rec.presence) setEnabled(p, true);
    // D-141: `running` outlived its worker and no update:resume note planned the stop (S21 writes
    // one) → the step died mid-turn. Say so and stop at needs-you; never retry on our own.
    const step = rec.state.running;
    if (!step) return;
    const note = await orca.storage.get('update:resume');
    if (note && (note.resume || []).some((r) => r.path === p)) return;
    rec.state.running = false;
    rec.status = { state: 'needs-you', step, detail: `${step}: the worker restarted mid-step — press Start to run it again` };
    postFor(p, { kind: 'status', ...rec.status });
    notify?.say(rec, 'needs-you:' + step, `Plan Runner: ${rec.status.detail}`);
    changed();
  }

  // The status bar follows the focused project; `+N` counts the others with a run going.
  function changed() {
    let others = 0;
    for (const rec of records.values()) if (rec.path !== focused && rec.step) others++;
    onStatus(focused ? record(focused) : null, others);
  }

  // Worker → panel for ONE project: every item lands in that project's replay buffer, and only the
  // focused one posts. The rest run at full speed silently. No project (nothing focused) → just post.
  function postFor(p, item) {
    if (p) record(p).replay.add(item);
    if (p === focused) post(item);
  }

  // A freshly loaded page for `p` (S11): `fresh` items refresh the snapshot, then snapshot, log and
  // the still-open cards go out through the batcher. Only the focused project's page asks.
  function replay(p, fresh = []) {
    const rb = record(p).replay;
    for (const item of fresh) rb.add(item);
    if (p === focused) for (const item of rb.items()) post(item);
  }

  // The panel answered a card (router permission/dialog): the session emits nothing for that. Every
  // buffer is asked — a card seeded from session.pending never passed the sink, so `requests` lacks it.
  function answered(requestId) {
    requests.delete(requestId);
    for (const rec of records.values()) rec.replay.answer(requestId);
  }

  // The single sink (session.setSink — codex sends through session's sink too, so one covers both).
  function sink(evt) {
    const pl = (evt && evt.payload) || {};
    if (REQUESTS.has(evt.channel)) requests.set(pl.requestId, pl.id);
    let p = pl.id;
    if (evt.channel === 'session:request-cancelled') { p = p || requests.get(pl.requestId); requests.delete(pl.requestId); }
    if (p) postFor(p, evt);
  }

  // The engine's account-wide meter (S03). One listener per service, fanned out to every project
  // on that engine — a usage pause still holds every Claude project together.
  function usage(engine) {
    const u = usageFor(engine);
    if (!listening.has(engine)) {
      listening.add(engine);
      u.on('update', guard((s) => {
        for (const rec of records.values()) {
          if (rec.state.engine !== engine) continue;
          rec.presence?.setUsage(s);
          rec.runner?.onUsageUpdate();
        }
      }, 'usage.update', log));
      u.start();
    }
    return u;
  }

  // Plan Runner's OWN Claude default (extension.js effectiveModel/Effort, S0093): the picker keeps
  // '(default)', the engine gets opus[1m] + high. Codex keeps its own default.
  function project(rec) {
    const s = rec.state;
    const pr = s.engine === 'claude';
    const model = pr && s.model === '(default)' ? 'opus[1m]' : s.model;
    const effort = pr && s.effort === '(default)' ? 'high' : s.effort;
    return { id: rec.path, path: rec.path, name: rec.name, engine: s.engine, model, effort, mode: s.mode,
      lane: settings.get('presenceName'), maxTurns: settings.get('maxTurns'),
      maxStepsPerRun: settings.get('maxStepsPerRun'), stopAtTime: settings.get('stopAtTime') };
  }
  const timing = (r) => {
    r.finalizeMs = settings.get('finalizeQuietSeconds') * 1000;
    r.stallMs = settings.get('stallNotifySeconds') * 1000;
  };

  // extension.js syncPresence() per project: `step` is runningStep (set by any status carrying one,
  // cleared by done); the runner's live flags say what that step is doing. Fire-and-forget (D-038).
  function syncPresence(rec) {
    if (!rec.presence) return;
    const r = rec.runner;
    rec.presence.update({ visible, step: rec.step, lane: project(rec).lane || null, claim: claimStep(r?._claim),
      state: runState({ step: rec.step, paused: r?.paused, needsYou: r?.needsYou }) });
  }
  // The panel showed or hid: every enabled loop switches cadence, as onDidChangeVisibility does.
  function setVisible(v) {
    visible = !!v;
    for (const rec of records.values()) syncPresence(rec);
  }

  // §Wait over (P33-S05), one watch per project: like every notification here it outlives a focus
  // change (A-P33-03). It only tells — Start stays the owner's (D-171).
  function stopWaitWatch(p) {
    const rec = records.get(p);
    if (rec) { rec.waitWatch?.stop(); rec.waitWatch = null; }
  }
  function watchWait(rec, step) {
    const { lane } = rec.runner.project;
    rec.waitWatch = startWaitWatch({ cwd: rec.path, lane, step, onOver: guard(() => {
      const text = waitOverText(step, lane);
      postFor(rec.path, { kind: 'info', text });
      notify?.say(rec, 'wait-over:' + step, `Plan Runner: ${text}`);
    }, 'waitWatch.onOver', log) });
  }

  // Lazy, one per path, never two — and never for a folder that is not a master-plan project.
  function runnerFor(p) {
    const rec = record(p);
    if (rec.runner) { rec.runner.project = project(rec); return rec.runner; }
    if (!isMasterPlan(p)) return null;
    rec.runner = makeRunner(project(rec), usage(rec.state.engine));
    timing(rec.runner);
    for (const [ev, toItem] of Object.entries(RUNNER_EVENTS))
      rec.runner.on(ev, guard((d) => postFor(p, toItem(d || {})), `runner.${ev}`, log));
    // Presence rides runner EVENTS (P10-S05): status/done/paused are the transitions, as on VS Code.
    rec.runner.on('status', guard((s) => {
      if (s && s.step) rec.step = s.step;
      // Cleared BEFORE the sync: that beats at once, and would announce the step this Start is taking.
      if (s && (s.state === 'running' || s.state === 'finalizing')) rec.presence?.setRefused(null);
      syncPresence(rec);
    }, 'presence.status', log));
    // A run that ended on the OTHER driver's claim arms the "step is free" notice (P20-S03); working clears it.
    rec.runner.on('done', guard(() => {
      rec.step = null; syncPresence(rec);
      const c = rec.runner._claim;
      if (c && c.verdict === 'held') rec.presence?.setRefused(c.step);
    }, 'presence.done', log));
    rec.runner.on('paused', guard(() => syncPresence(rec), 'presence.paused', log));
    // S17: `ws:<path>:running` brackets a step, so the next activate can tell it died mid-turn.
    const on = (ev, fn) => rec.runner.on(ev, guard(fn, `status.${ev}`, log));
    on('step-started', (s) => { rec.state.running = s.step; });
    on('step-done', () => { rec.state.running = false; });
    on('status', (s) => { rec.status = s; changed(); });
    on('paused', (d) => { rec.status = { state: 'paused', step: rec.step, detail: d.reason }; changed(); });
    on('done', (d) => { rec.state.running = false; rec.status = { state: d.state, detail: d.detail }; changed(); });
    on('done', (d) => { stopWaitWatch(p); if (d.waitsOn) watchWait(rec, d.waitsOn); });
    if (notify) notify.wire(rec, rec.runner, on);
    return rec.runner;
  }

  // One presence loop per ENABLED path; disabling stops it and tears the run down now.
  function setEnabled(p, v) {
    const rec = record(p);
    rec.state.enabled = !!v;
    if (v && !rec.presence) {
      rec.presence = makePresence(rec, (peers) => postFor(p, { kind: 'presence', peers }),
        (step) => notify?.handoff(rec, step));
      rec.presence.setUsage(usage(rec.state.engine).snapshot());
      syncPresence(rec);
    } else if (!v) {
      rec.presence?.stop(); rec.presence = null;
      stopWaitWatch(p);
      rec.runner?.abort();
    }
    postFor(p, { kind: 'enabled', value: rec.state.enabled });
    changed();
  }

  // deactivate (S17): the sessions are about to be killed. Silence every runner first, so their
  // dying turns neither clear a `running` marker (the next activate needs it) nor notify.
  function freeze() {
    for (const rec of records.values()) { stopWaitWatch(rec.path); rec.runner?.removeAllListeners(); }
  }

  // A setting changed (settings.js onChange) — what extension.js onDidChangeConfiguration re-applies
  // per window, re-applied here per project. Usage thresholds and the config re-post are main.mjs's.
  function applySetting(key) {
    if (key === 'finalizeQuietSeconds' || key === 'stallNotifySeconds')
      for (const rec of records.values()) if (rec.runner) timing(rec.runner);
    if (key === 'presenceName') for (const p of records.keys()) stopWaitWatch(p); // another lane now
    // Presence settings are read once per loop — restart every enabled loop so the edit takes effect.
    if (['presenceUrl', 'presenceToken', 'presenceName'].includes(key))
      for (const rec of records.values()) {
        if (!rec.presence) continue;
        rec.presence.stop(); rec.presence = null;
        setEnabled(rec.path, true);
      }
  }

  // What a freshly loaded panel shows for the focused project: run controls, or the splash
  // (research 20 gap 4 — `isMasterPlan` per focus replaces workspaceContains:PROGRESS.md).
  function opening() {
    if (!focused) return [{ kind: 'splash', text: 'Open a master-plan project folder to begin.' }];
    const rec = record(focused);
    if (!isMasterPlan(focused))
      return [{ kind: 'splash', text: `No PROGRESS.md in ${rec.name} — not a master-plan project. Run the master-plan skill here first.` }];
    return [{ kind: 'enabled', value: rec.state.enabled },
      { kind: 'splash', text: `Workspace: ${rec.name} — NEXT: ${readPointer(focused, project(rec).lane) || '(none)'}` }];
  }

  function add(id, p) {
    if (!id || !p) return;
    workspaces.set(id, p);
    records.get(p)?.workspaceIds.add(id);
  }
  function remove(id) {
    const p = workspaces.get(id);
    workspaces.delete(id);
    const rec = records.get(p);
    rec?.workspaceIds.delete(id);
    if (rec && !rec.workspaceIds.size) stopWaitWatch(p);
  }
  async function refresh() {
    const r = await orca.host.call('workspace.list', {});
    workspaces.clear();
    for (const rec of records.values()) rec.workspaceIds.clear();
    for (const w of (r && r.workspaces) || []) add(w.id, w.path);
  }

  async function onChanged(e) {
    const id = e && e.context && e.context.workspaceId;
    let p = (id && workspaces.get(id)) || null;
    if (id && !p) { await refresh(); p = workspaces.get(id) || null; }
    if (p === focused) return;
    if (p) await hydrate(p);
    focused = p;
    if (p) record(p);
    changed();
    post({ kind: '__reload' }); // host-shim reloads; the fresh page's `ready` gets the new project
  }

  // Subscribe to Orca. The list is read BEFORE the focus listener, so the first changed event
  // (Orca sends the current context to every new subscriber) can already be joined.
  async function attach() {
    await refresh();
    for (const p of new Set(workspaces.values())) await hydrate(p);
    const ev = orca.events;
    ev.on('workspace.created', guard((e) => add(e.workspaceListId || e.workspaceId, e.path), 'workspace.created', log));
    ev.on('workspace.removed', guard((e) => remove(e.workspaceListId || e.workspaceId), 'workspace.removed', log));
    ev.on('workspace.changed', guard(onChanged, 'workspace.changed', log));
  }

  return {
    attach, refresh, onChanged, sink, record, hydrate, runnerFor, stopWaitWatch, setEnabled, setVisible, applySetting, opening,
    postFor, replay, answered, changed, freeze,
    project, usage, records, workspaces, focused: () => focused, visible: () => visible,
  };
}

module.exports = { createProjects };
