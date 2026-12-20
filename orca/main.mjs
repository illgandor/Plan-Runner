// Plan Runner's Orca shell (PLAN-30 §5). Orca calls the DEFAULT export (22 W16); a named
// `activate` is never called. Bundled by `npm run build:orca` to orca/dist/main.mjs.
import guardLib from './lib/guard.js';
import batcherLib from './lib/batcher.js';
import projectsLib from './lib/projects.js';
import routerLib from './lib/router.js';
import visibilityLib from './lib/visibility.js';
import session from '../src/session.js';

const { guard } = guardLib;
const { createBatcher } = batcherLib;
const { createProjects } = projectsLib;
const { createRouter } = routerLib;
const { createVisibility } = visibilityLib;
// Stamped by scripts/build-orca.js from package.json (esbuild `define`).
const VERSION = __PLAN_RUNNER_VERSION__;
const runtime = () => (process.versions.bun ? 'bun' : 'node');

export default function activate(orca) {
  // A status bar update lasts only until Orca restarts (22 H5), so set it on every activate.
  // The item itself is what keeps this worker resident (22 W2) — never remove it.
  guard(() => orca.host.call('statusBar.update', { id: 'status', text: 'Plan Runner' }),
    'statusBar.update')();
  orca.panels.handle('diag.ping', guard(async () => ({ ok: true, version: VERSION, runtime: runtime() }),
    'diag.ping'));
  // The ONLY worker → panel path (§5): every item goes batcher.push(item), never a direct post.
  const batcher = createBatcher({
    post: (items) => orca.panels.post('batch', items),
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(guard(fn, 'batcher.flush'), ms),
  });
  orca.panels.handle('diag.batcher', guard(async () => ({ ok: true, ...batcher.stats() }), 'diag.batcher'));
  // One record per project path; the one engine sink routes by payload.id to the focused project.
  const projects = createProjects({ orca, post: (item) => batcher.push(item) });
  session.setSink(guard(projects.sink, 'session.sink'));
  guard(projects.attach, 'projects.attach')();
  // D-043 on Orca (S14): the shown page pings `panel.ping` every 20 s; 45 s of silence = hidden.
  const visibility = createVisibility({
    onChange: guard(projects.setVisible, 'visibility.change'),
    setTimer: (fn, ms) => setTimeout(guard(fn, 'visibility.hide'), ms),
  });
  orca.panels.handle('panel.ping', guard(async () => { visibility.ping(); return { ok: true }; }, 'panel.ping'));
  orca.panels.handle('diag.projects', guard(async () => ({
    ok: true, focused: projects.focused(), workspaces: projects.workspaces.size, records: projects.records.size,
    visible: visibility.visible(),
  }), 'diag.projects'));
  // Panel → worker: every webview message arrives as one `msg` request (§5), routed for the
  // focused project; the 5 manifest commands act on the focused project too. What the router posts
  // lands in the focused project's replay buffer (S11); `send` is for what a reload re-derives.
  const router = createRouter({ orca, projects, version: VERSION,
    post: (item) => projects.postFor(projects.focused(), item), send: (item) => batcher.push(item) });
  orca.panels.handle('msg', guard(async (m) => { await router.route(projects.focused(), m); return { ok: true }; }, 'msg'));
  router.register();
  orca.panels.handle('diag.router', guard(async () => ({
    ok: true, cases: Object.keys(router.handlers).length, commands: Object.keys(router.commands).length,
  }), 'diag.router'));
  orca.panels.handle('diag.replay', guard(async () => {
    const p = projects.focused();
    return { ok: true, focused: p, ...(p ? projects.record(p).replay.stats() : {}) };
  }, 'diag.replay'));
}

// S17 fills this: stop every live session before the 2 s grace runs out (22 W7).
export async function deactivate() {}
