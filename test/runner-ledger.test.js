// Per-step run ledger (P05-S07): when a step's pointer advances, the runner appends exactly one
// well-formed JSONL record (§Result event + run ledger) with the step's engine/model/tokens/cost.
// The write is best-effort (D-017) — a throwing appendLedger never blocks or delays the loop.
// Stdlib-only; stubs the session provider like runner-advance/runner-finalize.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const { Runner, appendLedger, flush, tick } = require('./helpers/async-runner');
const { STEP_PROMPT } = require('../src/constants');

function tempProject(step, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${step}\n`);
  return { id: dir, path: dir, name: 'tmp', model: 'opus', effort: 'high', mode: 'auto', ...extra };
}

// Fake session: on start, advance the pointer to `to`, then end the turn with a rich `result`
// msg carrying the ledger inputs (turnTokens/numTurns/costUsd). Returns restore().
function fakeSession(dir, to, resultMsg) {
  const orig = {};
  for (const k of ['start', 'stop', 'interrupt', 'currentSessionId', 'defaultSend']) orig[k] = session[k];
  session.defaultSend = () => {};
  session.interrupt = () => {};
  session.currentSessionId = () => 'sess';
  session.stop = () => {};
  session.start = (args, hooks) => {
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${to}\n`);
    hooks.send('session:message', { msg: { type: 'result', ...resultMsg } });
    return {};
  };
  return () => { for (const k of Object.keys(orig)) session[k] = orig[k]; };
}

test('completed step appends exactly one well-formed ledger record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const restore = fakeSession(p.path, 'none', { turnTokens: 4200, numTurns: 7, costUsd: 0.12 });
  try {
    const r = new Runner(p);
    r.finalizeMs = 0;
    r.gitCheck = () => ({ clean: true, pushed: true });
    const rows = [];
    r.appendLedger = (cwd, rec) => rows.push({ cwd, rec });
    r.start(); await flush();
    await tick(t, 0);

    // P22-S02 added a `step-attempt` record at every step START (A-P22-01), so the completed-step
    // record is no longer the only line — but it is still exactly one per completed step.
    assert.deepEqual(rows.map((r) => r.rec.kind), ['step-attempt', undefined], 'attempt, then the done record');
    const dones = rows.filter((r) => r.rec.outcome === 'done');
    assert.equal(dones.length, 1, 'exactly one record for the one completed step');
    assert.equal(dones[0].cwd, p.path);
    const rec = dones[0].rec;
    assert.deepEqual(Object.keys(rec).sort(),
      ['costUsd', 'effort', 'endedAt', 'engine', 'model', 'numTurns', 'outcome', 'startedAt', 'stepId', 'tokens'],
      'record has exactly the contract fields');
    assert.equal(rec.stepId, 'S1');
    assert.equal(rec.engine, 'claude');   // default engine
    assert.equal(rec.model, 'opus');
    assert.equal(rec.effort, 'high');
    assert.equal(rec.numTurns, 7);
    assert.equal(rec.tokens, 4200);
    assert.equal(rec.costUsd, 0.12);
    assert.equal(rec.outcome, 'done');
    assert.ok(!Number.isNaN(Date.parse(rec.startedAt)) && !Number.isNaN(Date.parse(rec.endedAt)), 'ISO timestamps');
  } finally { restore(); }
});

test('a throwing appendLedger never blocks the run (step still advances)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const restore = fakeSession(p.path, 'none', {});
  try {
    const r = new Runner(p);
    r.finalizeMs = 0;
    r.gitCheck = () => ({ clean: true, pushed: true });
    r.appendLedger = () => { throw new Error('disk full'); };
    let done = null;
    r.on('done', (d) => { done = d; });
    // _recordStep calls appendLedger directly; a raw throw would propagate, so it MUST be caught
    // inside appendLedger. The default writer swallows; assert the run still finishes.
    r.appendLedger = appendLedger; // real writer, but point it at a path that can't be created
    // Force a write failure: make .plan-runner a file so mkdir/append throw, then confirm no crash.
    fs.writeFileSync(path.join(p.path, '.plan-runner'), 'x');
    r.start(); await flush();
    await tick(t, 0);
    assert.equal(done && done.state, 'done', 'run finished despite the ledger write failing');
  } finally { restore(); }
});

test('appendLedger writes one parseable JSON line to .plan-runner/runs.jsonl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  appendLedger(dir, { stepId: 'S1', outcome: 'done' });
  appendLedger(dir, { stepId: 'S2', outcome: 'done' });
  const lines = fs.readFileSync(path.join(dir, '.plan-runner', 'runs.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'one append-only line per call');
  assert.deepEqual(JSON.parse(lines[0]), { stepId: 'S1', outcome: 'done' });
  assert.deepEqual(JSON.parse(lines[1]), { stepId: 'S2', outcome: 'done' });
});

// §Ledger truth "Once per start" (P28-S03, research 17 §2.2): however many results a done session
// sends, its step gets one row. Both duplicate sources are replayed against a held settle window.
function heldSession(dir, to) {
  const orig = {};
  for (const k of ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend']) orig[k] = session[k];
  const s = { send: null, starts: 0 };
  session.defaultSend = () => {};
  session.interrupt = () => {};
  session.currentSessionId = () => 'sess';
  session.stop = () => {};
  session.start = (args, hooks) => {
    s.starts++;
    s.send = hooks.send;
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), `## ▶ NEXT STEP\nNEXT: ${to}\n`);
    hooks.send('session:message', { msg: { type: 'result' } });
  };
  session.chat = (args, hooks) => { s.send = hooks.send; hooks.send('session:message', { msg: { type: 'result' } }); };
  s.restore = () => { for (const k of Object.keys(orig)) session[k] = orig[k]; };
  return s;
}

function heldRunner(p) {
  const r = new Runner(p);
  r.finalizeMs = 1000;
  r.gitCheck = () => ({ clean: true, pushed: true });
  r.rows = [];
  r.appendLedger = (cwd, rec) => r.rows.push(rec);
  return r;
}
const dones = (r) => r.rows.filter((rec) => rec.outcome === 'done');

test('a second result in the settle window (background job) writes no second row', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const s = heldSession(p.path, 'none');
  try {
    const r = heldRunner(p);
    r.start(); await flush();
    await tick(t, 0);
    assert.equal(r.finalizing, true, 'settling');
    s.send('session:message', { msg: { type: 'result' } }); // the background job's hand-back turn
    assert.equal(r.finalizing, true, 'the settle is re-armed, not ended');
    await tick(t, 1000);
    assert.equal(dones(r).length, 1, 'one row for the one start');
  } finally { s.restore(); }
});

test('an owner message to a step whose pointer already moved writes no second row', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const s = heldSession(p.path, 'none');
  try {
    const r = heldRunner(p);
    r.start(); await flush();
    await tick(t, 0);
    r.answer('thanks'); await flush(); // its result comes back with the pointer still advanced
    await tick(t, 1000);
    assert.equal(dones(r).length, 1, 'one row for the one start');
  } finally { s.restore(); }
});

test('a later start of the same step writes its own row', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const s = heldSession(p.path, 'none');
  try {
    const r = heldRunner(p);
    r.now = () => 0; // same clock both runs: the guard must not key on time alone
    r.start(); await flush();
    await tick(t, 1000);
    fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: S1\n'); // a later run
    r.start(); await flush();
    await tick(t, 1000);
    assert.equal(s.starts, 2, 'two real starts');
    assert.deepEqual(dones(r).map((rec) => rec.stepId), ['S1', 'S1'], 'one row per start');
  } finally { s.restore(); }
});

// §Ledger truth "New fields" (P28-S05, research 15 §2): the row says which model the tag named and
// how long the start sat in needs-you or paused. Each field is written only when it applies.
const { MAX_RETRIES } = require('../src/runner');
const T0 = Date.UTC(2026, 11, 1);
const HOUR = 3600 * 1000;

test('an untagged, unpaused, unanswered row is byte-identical to the pre-P28-S05 row', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const restore = fakeSession(p.path, 'none', { turnTokens: 4200, numTurns: 7, costUsd: 0.12 });
  try {
    const r = heldRunner(p);
    r.finalizeMs = 0;
    r.now = () => T0;
    r.start(); await flush();
    await tick(t, 0);
    assert.equal(JSON.stringify(dones(r)[0]), '{"stepId":"S1","engine":"claude","model":"opus","effort":"high",'
      + '"startedAt":"2026-12-01T00:00:00.000Z","endedAt":"2026-12-01T00:00:00.000Z","numTurns":7,"tokens":4200,'
      + '"costUsd":0.12,"outcome":"done"}');
  } finally { restore(); }
});

// One provider stub for the three runs below: each start()/chat() takes the next script entry —
// 'error' errors the turn, 'idle' ends it clean with NEXT unchanged, 'advance' moves NEXT to none,
// 'live' leaves it streaming.
function scriptedSession(dir, script) {
  const orig = {};
  for (const k of ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend']) orig[k] = session[k];
  session.defaultSend = () => {};
  session.interrupt = () => {};
  session.currentSessionId = () => 'sess';
  session.stop = () => {};
  session.start = session.chat = (args, hooks) => {
    const what = script.shift() || 'live';
    if (what === 'error') hooks.send('session:message', { msg: { type: 'error' } });
    if (what === 'advance') fs.writeFileSync(path.join(dir, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: none\n');
    if (what === 'idle' || what === 'advance') hooks.send('session:message', { msg: { type: 'result', text: '' } });
    return {};
  };
  return () => { for (const k of Object.keys(orig)) session[k] = orig[k]; };
}

test('an escalated step\'s row has the tag\'s model and the model it ended on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('P05-S03');
  fs.mkdirSync(path.join(p.path, 'planning', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(p.path, 'planning', 'plans', 'PLAN-05-x.md'),
    '#### [P05-S03] A step  `[M]`  `[deps: —]`  `[owner-gate: no]`  `[model: sonnet]`  `[effort: low]`\n');
  const restore = scriptedSession(p.path, [...Array(MAX_RETRIES + 1).fill('error'), 'advance']);
  try {
    const r = heldRunner(p);
    r.finalizeMs = 0;
    r.retryBackoffMs = 0;
    r.start(); await flush();
    for (let i = 0; i < 10; i++) await tick(t, 0);
    const done = dones(r)[0];
    assert.equal(done.escalations, 1, 'it stepped up once');
    assert.equal(done.taggedModel, 'sonnet');
    assert.equal(done.taggedEffort, 'low');
    assert.equal(done.model, 'opus[1m]', 'model stays what the step ended on');
    assert.equal(done.effort, 'high');
  } finally { restore(); }
});

test('two hours in needs-you, then an answer → ownerWaitMs is the two hours', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const restore = scriptedSession(p.path, ['idle', 'advance']);
  try {
    const r = heldRunner(p);
    r.finalizeMs = 0;
    let clock = T0;
    r.now = () => clock;
    r.start(); await flush();
    await tick(t, 0);
    assert.equal(r.needsYou, true, 'waiting on the owner');
    clock += 2 * HOUR;
    r.answer('go on'); await flush();
    clock += 5000; // the answered turn's own work is not owner wait
    await tick(t, 0);
    const done = dones(r)[0];
    assert.equal(done.ownerWaitMs, 2 * HOUR);
    assert.equal('pausedMs' in done, false, 'never paused → no field');
  } finally { restore(); }
});

test('a usage pause mid-step → pausedMs is the time it was held', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('S1');
  const restore = scriptedSession(p.path, ['live', 'advance']);
  try {
    const r = heldRunner(p);
    r.finalizeMs = 0;
    let clock = T0, over = false;
    r.now = () => clock;
    r.usageGate = { isOverThreshold: () => over };
    r.start(); await flush();
    await tick(t, 0);
    over = true; r.onUsageUpdate();
    assert.equal(r.paused, true, 'held on the usage gate');
    clock += 30 * 60 * 1000;
    over = false; r.onUsageUpdate(); // resumes the same session, which advances
    await tick(t, 0);
    const done = dones(r)[0];
    assert.equal(done.pausedMs, 30 * 60 * 1000);
    assert.equal('ownerWaitMs' in done, false, 'never in needs-you → no field');
  } finally { restore(); }
});
