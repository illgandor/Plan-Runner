// Settle window: after a step's turn ends AND the NEXT pointer advanced, the runner holds
// finalizeMs of quiet before teardown+advance (so close-out isn't cut off and the summary
// stays on screen). Restored from the standalone's pty FINALIZE_IDLE_MS. Stdlib-only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const { Runner, flush, tick } = require('./helpers/async-runner');

function tempProject(step) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${step}\n`);
  return { id: dir, path: dir, name: 'tmp', model: '(default)', effort: '(default)', mode: 'auto' };
}

// Fake session: on start it advances the pointer (simulating the step's close-out) then ends
// the turn with a `result`, driving the runner into the finalize path. Returns spy counters.
function fakeAdvancing(dir, to) {
  const calls = { start: 0, stop: 0 };
  const orig = {};
  for (const k of ['start', 'stop', 'interrupt', 'currentSessionId', 'defaultSend']) orig[k] = session[k];
  session.defaultSend = () => {};
  session.interrupt = () => {};
  session.currentSessionId = () => 'sess';
  session.stop = () => { calls.stop++; };
  session.start = (args, hooks) => {
    calls.start++;
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${to}\n`);
    hooks.send('session:message', { msg: { type: 'result' } });
    return {};
  };
  return { calls, restore: () => { for (const k of Object.keys(orig)) session[k] = orig[k]; } };
}

test('pointer advanced → holds for finalizeMs, then tears down + emits step-done', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const { calls, restore } = fakeAdvancing(p.path, 'S2');
  try {
    const r = new Runner(p);
    r.finalizeMs = 1000;
    r.gitCheck = () => ({ clean: true, pushed: true }); // temp dir isn't a repo; assert the window, not git
    const events = [];
    for (const e of ['status', 'step-done']) r.on(e, (d) => events.push({ e, ...d }));

    r.start(); await flush(); // runs S1 → close-out advances pointer to S2 → enter settle window
    assert.equal(r.finalizing, true, 'should be settling, not advanced');
    assert.equal(calls.stop, 0, 'no teardown during the window');
    assert.ok(events.some((x) => x.e === 'status' && x.state === 'finalizing'), 'emits finalizing status');

    await tick(t, 1000); // window elapses
    assert.equal(r.finalizing, false, 'window done');
    assert.equal(calls.stop, 1, 'torn down exactly once after the window');
    assert.ok(events.some((x) => x.e === 'step-done' && x.from === 'S1' && x.to === 'S2'), 'step-done fired');
  } finally { restore(); }
});

test('Codex step prompt gets the CODEX_STEP_SUFFIX; Claude does not', async () => {
  const grab = async (engine) => {
    const r = new Runner({ id: 'x', path: '.', engine, model: '(default)', effort: '(default)', mode: 'auto' });
    let prompt = '';
    r._startSession = (_step, p) => { prompt = p; }; // capture, don't spawn
    await r._runStep('P01-S01');
    return prompt;
  };
  assert.match(await grab('codex'), /Complete the ENTIRE step/, 'Codex gets the run-to-completion suffix');
  assert.doesNotMatch(await grab('claude'), /Complete the ENTIRE step/, 'Claude keeps the plain step prompt');
});

// P16-S08 RETIRED this test's old claim ("inert on Codex"). It was right only while no Codex usage
// source existed: the gate read Claude's account, so applying it to Codex would have paused on a
// number from the wrong subscription. Now the poller reads whichever engine is selected, so the
// gate is engine-agnostic — see test/usage-engine.test.js for the release path that makes it safe.
test('the usage gate applies to BOTH engines — it reads the selected engine s own account', async () => {
  const over = { isOverThreshold: () => true };
  for (const engine of ['codex', 'claude']) {
    const r = new Runner({ id: engine, path: '.', engine, model: '(default)', effort: '(default)', mode: 'auto' });
    r.usageGate = over;
    assert.equal(r._over(), true, `${engine} gates on its own usage`);
  }
});

test('finalizeMs=0 disables the window — advances immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const { calls, restore } = fakeAdvancing(p.path, 'S2');
  try {
    const r = new Runner(p);
    r.finalizeMs = 0;
    r.gitCheck = () => ({ clean: true, pushed: true });
    r.start(); await flush();
    assert.equal(r.finalizing, false, 'never enters a window');
    assert.equal(calls.stop, 1, 'torn down immediately');
  } finally { restore(); }
});

test('finalize window is 0 for Codex, configured for Claude', async () => {
  // Codex `exec` is synchronous → the settle window is pure idle; skip it (0). The `finalizeMs=0
  // disables the window` test above proves 0 ⇒ immediate teardown+advance, so this covers Codex.
  const codex = new Runner({ id: 'c', path: '.', engine: 'codex', model: '(default)', effort: '(default)', mode: 'auto' });
  codex.finalizeMs = 120000;
  assert.equal(codex._finalizeWindowMs, 0, 'Codex skips the settle window regardless of finalizeMs');
  const claude = new Runner({ id: 'd', path: '.', engine: 'claude', model: '(default)', effort: '(default)', mode: 'auto' });
  claude.finalizeMs = 120000;
  assert.equal(claude._finalizeWindowMs, 120000, 'Claude keeps the configured window');
});

// The panel reskins itself on one particular value of this setting. That is a webview concern:
// the Runner must treat every value in the 0-600 range identically — hold exactly that long, then
// tear down and advance. Guards against anyone ever "helping" by special-casing the number here.
test('69s is an ordinary settle window — the panel-side skin never reaches the loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const { calls, restore } = fakeAdvancing(p.path, 'S2');
  try {
    const r = new Runner(p);
    r.finalizeMs = 69000;
    r.gitCheck = () => ({ clean: true, pushed: true });
    const events = [];
    for (const e of ['status', 'step-done']) r.on(e, (d) => events.push({ e, ...d }));

    r.start(); await flush();
    assert.equal(r._finalizeWindowMs, 69000, 'the window is exactly what was configured');
    assert.equal(r.finalizing, true, 'settles like any other value');
    await tick(t, 68999);
    assert.equal(calls.stop, 0, 'still settling one ms before the window closes');
    await tick(t, 1);
    assert.equal(calls.stop, 1, 'torn down exactly once, on time');
    assert.ok(events.some((x) => x.e === 'step-done' && x.from === 'S1' && x.to === 'S2'), 'advances normally');
  } finally { restore(); }
});

test('handoff guard: dirty tree blocks the advance → needs-you, session kept alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const { calls, restore } = fakeAdvancing(p.path, 'S2');
  try {
    const r = new Runner(p);
    r.finalizeMs = 0; // advance immediately → straight to the guard
    r.gitCheck = () => ({ clean: false, pushed: true }); // step left uncommitted work (the S05 failure)
    const events = [];
    r.on('status', (d) => events.push(d));
    r.start(); await flush();
    assert.equal(calls.stop, 0, 'not torn down — work would be stranded');
    assert.equal(r.needsYou, true, 'hands back to the owner');
    assert.ok(events.some((x) => x.state === 'needs-you' && /close-out is incomplete/.test(x.detail)), 'explains why');
  } finally { restore(); }
});
