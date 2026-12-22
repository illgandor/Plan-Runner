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
const { semverGt, ghGetJson } = require('../../src/updater');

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
    resumeList = live.map(({ path, engine }) => ({ path, engine }));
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

module.exports = { createUpdater, latestRelease, NOTE_KEY, NOTE_MAX_AGE_MS };
