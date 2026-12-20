// Plan Runner's Orca shell (PLAN-30 §5). Orca calls the DEFAULT export (22 W16); a named
// `activate` is never called. Bundled by `npm run build:orca` to orca/dist/main.mjs.
import guardLib from './lib/guard.js';
import batcherLib from './lib/batcher.js';

const { guard } = guardLib;
const { createBatcher } = batcherLib;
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
}

// S17 fills this: stop every live session before the 2 s grace runs out (22 W7).
export async function deactivate() {}
