'use strict';
// Self-update on Orca (PLAN-30 S20, D-136): the state machine of research 24 §4 with research 25
// Q7's corrections. Pure — the clock, the release fetch, the running projects, the CLI spawn and
// storage are all injected; S21 wires them. The one rule: never UPDATING while a step is mid-flight.
//
//   IDLE → CHECKING → (none) IDLE | (newer) AVAILABLE
//   AVAILABLE → notify: OFFERED → updateNow() → UPDATING
//             → auto: nothing mid-step → UPDATING | else PENDING → all at boundary → UPDATING
//   UPDATING → exit 3 → BLOCKED · other failure → AVAILABLE · success → worker replaced (no exit)
//   new worker: resume() → RESUMING → IDLE
//   BLOCKED → a check that finds nothing newer → IDLE
const { execFile, spawn } = require('child_process');
const { semverGt, ghGetJson } = require('../../src/updater');
const { resolveOrcaCli } = require('./orca-cli');

const NOTE_KEY = 'update:resume';
const NOTE_MAX_AGE_MS = 30 * 60 * 1000;
const SLUG = 'illgandor/Plan-Runner'; // §5 Publish: same release tags as the VS Code build

async function latestRelease() {
  const rel = await ghGetJson(`/repos/${SLUG}/releases/latest`);
  return String(rel.tag_name || '').replace(/^v/, '') || null;
}

// version   — the running manifest's version
// mode()    — 'auto' | 'notify' (the updateMode setting, read each time)
// runs()    — [{ path, engine, midStep }] for every project with a live run; needs-you is midStep
// fetchLatest() → latest release version (or null); spawnUpdate() → exit code (never settles on
//   success: the worker is replaced first, Q7); storage { get, set, delete }; now() → ms
// stopAtBoundary(entries) — graceful "Stop after step" on each; restart(entries) — run them again
//   on this version after a failed update; onState(state, info); log(line) for `info` lines
function createUpdater({
  version, mode = () => 'auto', runs = () => [], fetchLatest = latestRelease, spawnUpdate,
  storage, now = Date.now, stopAtBoundary = () => {}, restart = () => {}, onState = () => {},
  log = () => {},
}) {
  let state = 'IDLE', target = null, resumeList = [];

  function go(s, info = {}) { state = s; onState(s, { to: target, ...info }); }
  const midStep = () => runs().filter((r) => r.midStep);

  // Hourly and on activate. Busy states ignore it; a fetch error is a silent no-op (BLOCKED stays).
  async function check() {
    if (!['IDLE', 'AVAILABLE', 'OFFERED', 'BLOCKED'].includes(state)) return state;
    const was = state;
    go('CHECKING');
    let latest;
    try { latest = await fetchLatest(); } catch (e) { log(`update check failed: ${e.message}`); go(was === 'BLOCKED' ? 'BLOCKED' : 'IDLE'); return state; }
    if (!latest || !semverGt(latest, version)) { target = null; go('IDLE'); return state; }
    if (was === 'BLOCKED') { go('BLOCKED'); return state; } // never self-approves; waits for the owner
    target = latest;
    go('AVAILABLE');
    return advance();
  }

  // AVAILABLE → OFFERED (notify) or on toward UPDATING (auto).
  async function advance() {
    if (mode() === 'notify') { go('OFFERED'); return state; }
    const live = runs();
    if (!live.length) return update([]);
    // A run its owner already asked to stop (`resume: false`) still blocks UPDATING, but is not restarted.
    resumeList = live.filter((r) => r.resume !== false).map(({ path, engine }) => ({ path, engine }));
    go('PENDING', { waiting: live.filter((r) => r.midStep).map((r) => r.path) });
    stopAtBoundary(resumeList);
    return midStep().length ? state : update(resumeList);
  }

  // PENDING re-evaluates whenever a run's state changes; UPDATING only once nothing is mid-step.
  async function poke() {
    if (state !== 'PENDING') return state;
    const busy = midStep();
    if (busy.length) { go('PENDING', { waiting: busy.map((r) => r.path) }); return state; }
    return update(resumeList);
  }

  // The notify banner's Update now — refused (false) while any project runs.
  async function updateNow() {
    if (state !== 'OFFERED' || runs().length) return false;
    await update([]);
    return true;
  }

  // The single door into UPDATING: write the note, then spawn the CLI attached. A step mid-flight
  // turns it back to PENDING, whichever path got here.
  async function update(resume) {
    if (state === 'UPDATING') return state; // a stop that lands synchronously pokes us back in here
    if (midStep().length) {
      resumeList = resume;
      go('PENDING', { waiting: midStep().map((r) => r.path) });
      return state;
    }
    go('UPDATING'); // before any await, so a second poke() can't spawn twice
    const note = { v: 1, from: version, to: target, at: new Date(now()).toISOString(), resume };
    let code;
    try { await storage.set(NOTE_KEY, note); code = await spawnUpdate(); } catch (e) { log(`update failed: ${e.message}`); code = 1; }
    if (code === 0) return state; // the install landed; the replacement worker is on its way
    await storage.delete(NOTE_KEY);
    resumeList = [];
    go(code === 3 ? 'BLOCKED' : 'AVAILABLE', { code });
    if (resume.length) restart(resume);
    return state;
  }

  // A new worker's activate: read and delete the note; act only on a fresh one meant for us.
  // start(entry) restarts one project's runner from its NEXT pointer. Returns the entries resumed.
  async function resume(start = () => {}) {
    const note = await storage.get(NOTE_KEY);
    if (!note) return [];
    await storage.delete(NOTE_KEY);
    const age = now() - Date.parse(note.at);
    if (!(age <= NOTE_MAX_AGE_MS) || note.to !== version) {
      log(`info: update note discarded (to ${note.to}, running ${version}, age ${Math.round(age / 1000)} s)`);
      return [];
    }
    const list = note.resume || [];
    go('RESUMING', { to: note.to, count: list.length });
    for (const entry of list) await start(entry);
    go('IDLE', { resumed: list.length });
    return list;
  }

  return { check, poke, updateNow, resume, state: () => state, target: () => target };
}

// ---- S21: the updater on the real worker ----
const PLUGIN_ID = 'plan-runner';
const HOUR_MS = 60 * 60 * 1000;

// §5 Publish: our key is the installed (non-dev) row ending `.plan-runner`. A dev load has none,
// so it never updates itself.
function ownKey(cli) {
  return new Promise((res) => execFile(cli, ['plugin', 'list', '--json'], { windowsHide: true, timeout: 60_000 }, (_e, out) => {
    let rows = [];
    try { rows = JSON.parse(out).result.plugins || []; } catch { /* no CLI or no JSON → no key */ }
    res((rows.find((p) => !p.isDev && String(p.pluginKey).endsWith(`.${PLUGIN_ID}`)) || {}).pluginKey || null);
  }));
}

// Attached (Q7): exit 3/1 come back to this worker; on success it is replaced before `close` fires.
function runUpdate(cli, key) {
  return new Promise((res) => {
    const c = spawn(cli, ['plugin', 'update', key, '--json'], { windowsHide: true, stdio: 'ignore' });
    c.on('error', () => res(1));
    c.on('close', (code) => res(code ?? 1));
  });
}

// Every project with a live run. A run stays mid-step until its runner stops: after stopAtBoundary
// an idle run halts at once, a live step finishes first, a needs-you step waits for its owner.
function liveRuns(projects) {
  return [...projects.records.values()].filter((r) => r.runner && r.runner.running)
    .map((r) => ({ path: r.path, engine: r.state.engine, midStep: true, resume: !r.runner.stopRequested }));
}

// Research 24 §4's PENDING → runner.stop() ("Stop after step"). A second stop() would escalate to
// "Stopped now" (D-057), so a run already stopping is left alone; a needs-you run only gets the
// flag — stop() would tear its live session down — and halts at the boundary once answered.
function stopAtBoundary(projects, entries) {
  for (const { path: p } of entries) {
    const r = projects.record(p).runner;
    if (!r || r.stopRequested) continue;
    if (r.needsYou) r.stopRequested = true;
    else r.stop();
  }
}

const info = (text) => ({ kind: 'info', text });
const offer = (to, why) => ({ kind: 'form', form: 'updateNow',
  text: why || `v${to} is ready. Update now installs it and restarts Plan Runner (only while nothing runs).` });

// The panel banner for a state (research 24 §4). undefined = keep the current one; null = clear it.
// `needy` = names of the waiting projects that sit in needs-you.
function bannerFor(state, { to, code, resumed } = {}, { version, needy = [] } = {}) {
  switch (state) {
    case 'PENDING': return info(needy.length ? `v${to} ready — waiting for ${needy.join(', ')} (needs you)`
      : `v${to} ready — installs after the current step`);
    case 'OFFERED': return offer(to);
    case 'UPDATING': return info(`Updating to v${to}…`);
    case 'BLOCKED': return info(`v${to} needs your OK in Orca → Settings → Plugins — runs continue on v${version}`);
    case 'AVAILABLE': return code == null ? undefined
      : info(`Update to v${to} failed (exit ${code}) — runs continue; it retries at the next check`);
    case 'IDLE': return resumed == null ? null : info(`Updated to v${version} — resumed ${resumed} run(s)`);
    default: return undefined; // CHECKING, RESUMING
  }
}

// The worker's wiring. say(item|null) sets the panel banner (called only on a change); note(text)
// is a one-shot line (the resumed-runs line). begin() resumes a note's runs, checks once, then
// hourly. poke() on every run change; updateNow() is the notify banner's button.
function wireUpdater({
  version, projects, storage, settings, say, note = () => {}, log = console.error,
  resolveCli = resolveOrcaCli, findKey = ownKey, fetchLatest = latestRelease, spawnUpdate = runUpdate,
  now = Date.now, every = (fn, ms) => setInterval(fn, ms),
}) {
  let cli = null, key = null, banner = null;
  const name = (p) => projects.record(p).name;
  const start = ({ path: p }) => { if (projects.record(p).state.enabled) projects.runnerFor(p)?.start(); };
  function show(item) {
    if (item === undefined || JSON.stringify(item) === JSON.stringify(banner)) return;
    banner = item;
    say(item);
  }
  const updater = createUpdater({
    version, storage, now, log,
    mode: () => settings.get('updateMode'),
    runs: () => liveRuns(projects),
    fetchLatest: async () => {
      if (!key) { cli = resolveCli().cli; key = await findKey(cli); }
      if (!key) { log('info: no installed plan-runner in `orca plugin list` (a dev load?) — not updating'); return null; }
      return fetchLatest();
    },
    spawnUpdate: () => spawnUpdate(cli, key),
    stopAtBoundary: (entries) => stopAtBoundary(projects, entries),
    restart: (entries) => entries.forEach(start),
    onState: (s, i) => {
      const needy = (i.waiting || []).filter((p) => projects.record(p).runner?.needsYou).map(name);
      const item = bannerFor(s, i, { version, needy });
      if (s === 'IDLE' && i.resumed != null) { note(item.text); return show(null); }
      show(item);
    },
  });
  const check = () => updater.check().catch((e) => log(`update check failed: ${e.message}`));
  return {
    updater, poke: () => updater.poke(), banner: () => banner,
    async begin() {
      await updater.resume(start);
      check();
      every(check, HOUR_MS);
    },
    async updateNow() {
      if (await updater.updateNow() || updater.state() !== 'OFFERED') return;
      banner = null; // the panel closed the form on click — say it again, with the reason
      show(offer(updater.target(), `v${updater.target()} is ready — stop the running project(s) first, then Update now.`));
    },
  };
}

module.exports = { createUpdater, latestRelease, wireUpdater, bannerFor, liveRuns, stopAtBoundary, NOTE_KEY, NOTE_MAX_AGE_MS, HOUR_MS };
