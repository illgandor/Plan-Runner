// Plan Runner's Orca shell (PLAN-30 §5). Orca calls the DEFAULT export (22 W16); a named
// `activate` is never called. Bundled by `npm run build:orca` to orca/dist/main.mjs.
import guardLib from './lib/guard.js';
import batcherLib from './lib/batcher.js';
import projectsLib from './lib/projects.js';
import routerLib from './lib/router.js';
import visibilityLib from './lib/visibility.js';
import settingsLib from './lib/settings.js';
import stateLib from './lib/state.js';
import importLib from './lib/import-vscode.js';
import statusLib from './lib/status.js';
import notifyLib from './lib/notify.js';
import updaterLib from './lib/updater.js';
import session from '../src/session.js';
import codex from '../src/codex.js';
import usageLib from '../src/usage.js';

const { guard } = guardLib;
const { createBatcher } = batcherLib;
const { createProjects } = projectsLib;
const { createRouter, refreshSkills } = routerLib;
const { createVisibility } = visibilityLib;
const { createSettings } = settingsLib;
const { createState } = stateLib;
const { importVscode, importLine } = importLib;
const { createStatus } = statusLib;
const { createNotify } = notifyLib;
const { wireUpdater } = updaterLib;
const { usageFor } = usageLib;
const USAGE_KEYS = ['pauseThresholdPct', 'pauseWeekThresholdPct', 'pauseFableThresholdPct', 'usagePollSeconds'];
// Stamped by scripts/build-orca.js from package.json (esbuild `define`).
const VERSION = __PLAN_RUNNER_VERSION__;
const runtime = () => (process.versions.bun ? 'bun' : 'node');

let shell = null; // this worker life's projects, for deactivate

export default function activate(orca) {
  // A status bar update lasts only until Orca restarts (22 H5), so set it on every activate.
  // The item itself is what keeps this worker resident (22 W2) — never remove it.
  const bar = createStatus({ update: guard((item) => orca.host.call('statusBar.update', item), 'statusBar.update') });
  bar.show(null, 0);
  // Every project is heard (S17): `notifications.show` is fire-and-forget, a failure only logged.
  const notify = createNotify({ show: guard((n) => orca.host.call('notifications.show', n), 'notifications.show') });
  orca.panels.handle('diag.ping', guard(async () => ({ ok: true, version: VERSION, runtime: runtime() }),
    'diag.ping'));
  // The ONLY worker → panel path (§5): every item goes batcher.push(item), never a direct post.
  const batcher = createBatcher({
    post: (items) => orca.panels.post('batch', items),
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(guard(fn, 'batcher.flush'), ms),
  });
  orca.panels.handle('diag.batcher', guard(async () => ({ ok: true, ...batcher.stats() }), 'diag.batcher'));
  // S15: settings are cached (settings.js), per-project picks live in storage (state.js).
  const settings = createSettings({ orca });
  // One record per project path; the one engine sink routes by payload.id to the focused project.
  const projects = createProjects({ orca, post: (item) => batcher.push(item), settings, notify,
    state: createState({ storage: orca.storage }),
    // Every run change also re-evaluates a pending self-update (S21): the boundary is a run ending.
    onStatus: (rec, others) => { bar.show(rec, others); guard(() => update?.poke(), 'update.poke')(); } });
  shell = projects;
  session.setSink(guard(projects.sink, 'session.sink'));
  // extension.js usageConfig(): both engines' meters read the same three limits and poll cadence.
  const applyUsage = () => {
    const cfg = { threshold: settings.get('pauseThresholdPct'), weekThreshold: settings.get('pauseWeekThresholdPct'),
      fableThreshold: settings.get('pauseFableThresholdPct'), pollSec: settings.get('usagePollSeconds') };
    for (const e of ['claude', 'codex']) usageFor(e).setConfig(cfg);
  };
  // One-time lines ("Imported N settings", "Skills updated: …", "Updated to vX — resumed N run(s)")
  // said on the next panel `ready`; the self-update banner is re-said on every `ready` until its state moves on (S21).
  const notes = [];
  let banner = null;
  let update = null;
  // Settings first (everything reads them), then the once-only import, then projects + their state.
  // Each part is guarded alone: a failed import must not leave the projects unattached.
  const init = (async () => {
    await guard(settings.load, 'settings.load')();
    const imported = importLine(await guard(() => importVscode({ orca, settings }), 'import:vscode')());
    if (imported) notes.push(imported);
    // Before any run can resume below: its step reads the skills this version ships.
    const refreshed = await guard(() => refreshSkills({ storage: orca.storage, version: VERSION }), 'skills.refresh')();
    if (typeof refreshed === 'string') notes.push(refreshed); // guard answers a failure with an object
    guard(applyUsage, 'usage.setConfig')();
    await guard(projects.attach, 'projects.attach')();
    // Self-update (S21, research 24 §4): after attach, because hydrate() reads the resume note
    // that begin() then acts on and deletes. Only the resume is awaited; checks run in the background.
    update = wireUpdater({ version: VERSION, projects, storage: orca.storage, settings,
      say: (item) => { banner = item; if (item) batcher.push(item); },
      note: (text) => { notes.push(text); batcher.push({ kind: 'info', text }); },
      every: (fn, ms) => setInterval(guard(fn, 'update.check'), ms) });
    await guard(update.begin, 'update.begin')();
  })();
  // D-043 on Orca (S14): the shown page pings `panel.ping` every 20 s; 45 s of silence = hidden.
  const visibility = createVisibility({
    onChange: guard(projects.setVisible, 'visibility.change'),
    setTimer: (fn, ms) => setTimeout(guard(fn, 'visibility.hide'), ms),
  });
  orca.panels.handle('panel.ping', guard(async () => { visibility.ping(); return { ok: true }; }, 'panel.ping'));
  orca.panels.handle('diag.settings', guard(async () => {
    await init;
    return { ok: true, keyring: settings.keyring(), needsToken: settings.needsToken(),
      import: await orca.storage.get('import:vscode') };
  }, 'diag.settings'));
  orca.panels.handle('diag.projects', guard(async () => ({
    ok: true, focused: projects.focused(), workspaces: projects.workspaces.size, records: projects.records.size,
    visible: visibility.visible(),
  }), 'diag.projects'));
  // Panel → worker: every webview message arrives as one `msg` request (§5), routed for the
  // focused project; the 6 manifest commands act on the focused project too. What the router posts
  // lands in the focused project's replay buffer (S11); `send` is for what a reload re-derives.
  const router = createRouter({ orca, projects, settings, version: VERSION,
    // Fire-and-forget: a successful update never returns (Q7), so the panel's `msg` must not wait on it.
    updateNow: () => { guard(() => update?.updateNow(), 'update.now')(); },
    post: (item) => projects.postFor(projects.focused(), item), send: (item) => batcher.push(item) });
  orca.panels.handle('msg', guard(async (m) => {
    await init;
    const p = projects.focused();
    await router.route(p, m);
    if (m && m.type === 'ready') {
      for (const text of notes.splice(0)) projects.postFor(p, { kind: 'info', text });
      if (banner) batcher.push(banner);
      // Re-asked on every load until answered (S16 renders the form and hands the answer to setToken).
      if (settings.needsToken()) batcher.push({ kind: 'form', form: 'presenceToken', text: settings.tokenWhy() });
    }
    return { ok: true };
  }, 'msg'));
  router.register();
  // extension.js onDidChangeConfiguration, for a change from Orca's Settings or our own settings.set.
  settings.onChange((key) => {
    if (USAGE_KEYS.includes(key)) applyUsage();
    projects.applySetting(key);
    const p = projects.focused();
    if (p && (key === 'finalizeQuietSeconds' || key === 'autoSkipQuestionSeconds')) router.sendConfig(projects.record(p));
  });
  orca.panels.handle('diag.router', guard(async () => ({
    ok: true, cases: Object.keys(router.handlers).length, commands: Object.keys(router.commands).length,
  }), 'diag.router'));
  orca.panels.handle('diag.replay', guard(async () => {
    const p = projects.focused();
    return { ok: true, focused: p, ...(p ? projects.record(p).replay.stats() : {}) };
  }, 'diag.replay'));
}

// Orca gives this 2 s, then SIGKILLs the worker (22 W7) — and a killed worker orphans the Bash
// tool's tree (research 25 Q3). So: silence the runners (their `running` markers must survive for
// the next activate, D-141), then tree-kill every session of both engines at once.
export async function deactivate() {
  shell?.freeze();
  await Promise.allSettled([session.stopAll({ kill: true }), codex.stopAll({ kill: true })]);
}
