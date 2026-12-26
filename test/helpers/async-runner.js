// Async-seam kit for the runner tests (P30-S04). gitState, headSha and every claim call are
// awaited now, so a test that drove the loop synchronously must let the microtasks between its
// steps run. Not a *.test.js file, so `npm test`'s glob never runs it on its own.
'use strict';
const fs = require('fs');
const path = require('path');
const runner = require('../../src/runner');

// Run every pending microtask chain (sync stubs resolve in a handful of ticks; 50 is headroom).
async function flush(n = 50) { for (let i = 0; i < n; i++) await Promise.resolve(); }

// The old `t.mock.timers.tick(ms)`, async-aware: an awaited git call between two timers puts the
// next timer AFTER the tick that fired the first, so keep ticking 0 until the chain is drained.
async function tick(t, ms = 0) {
  await flush();
  t.mock.timers.tick(ms);
  for (let i = 0; i < 10; i++) { await flush(); t.mock.timers.tick(0); }
}

// A plain temp dir is not a repo, where real git answers clean/pushed/not-behind and no HEAD —
// so answer exactly that without a child process, which no microtask flush could wait for.
// A test that builds a real repo (.git present) still gets the real calls.
class Runner extends runner.Runner {
  constructor(project, opts) {
    super(project, opts);
    if (project && project.path && !fs.existsSync(path.join(project.path, '.git'))) {
      this.gitCheck = (_cwd, { laned = false } = {}) => (laned
        ? { clean: true, pushed: true, behind: false, upstream: true, branch: '', trunk: 'origin/main', behindTrunk: 0 }
        : { clean: true, pushed: true, behind: false });
      this.headSha = () => null;
    }
  }
}

module.exports = { ...runner, Runner, flush, tick };
