// §Not before (P28-S07, D-128): a pointer ending `· not before <UTC>` holds the step — no session,
// no claim, no attempt record — until that time, then runs it on the bare pointer. Fake clock: the
// runner's `now` is stubbed and node:test's mock timers drive the re-entry timer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const { Runner, splitNotBefore, flush, tick } = require('./helpers/async-runner');
const { STEP_PROMPT } = require('../src/constants');
const MODEL_LINE = '\n\nPlan Runner: this session runs on model opus[1m] (engine claude).'; // D-150

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const H = 60 * 60 * 1000;
const BARE = 'P05-S03 — A step';

// A shared project (two drivers, a lane), so a claim WOULD be taken if anything asked.
function tempProject(suffix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'),
    `## ▶ NEXT STEP\nNEXT: ${BARE}${suffix}\n\n## Board\nDrivers: tyler · reno — relay.\n`);
  return { id: dir, path: dir, name: 'tmp', engine: 'claude', model: 'opus[1m]', effort: 'high', mode: 'auto',
    maxTurns: 50, lane: 'tyler' };
}

function harness(t, suffix) {
  const keys = ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend'];
  const saved = Object.fromEntries(keys.map((k) => [k, session[k]]));
  t.after(() => Object.assign(session, saved));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts = [], takes = [], statuses = [];
  Object.assign(session, { defaultSend() {}, interrupt() {}, stop() {}, chat() {}, currentSessionId: () => 'sess',
    start: (args) => { starts.push(args.prompt); return {}; } }); // stays live
  const r = new Runner(tempProject(suffix));
  r.clock = T0;
  r.now = () => r.clock;
  r.gitCheck = () => ({ clean: true, pushed: true, behind: false });
  r.headSha = () => 'abc1234';
  r.openDiagnostic = () => null;
  r.ledger = [];
  r.appendLedger = (_cwd, rec) => r.ledger.push(rec);
  r.readLedger = () => r.ledger;
  r.claims = { take: (_c, me) => { takes.push(me.step); return { verdict: 'taken' }; }, release() {}, holder() {} };
  r.on('status', (s) => statuses.push(s));
  // Advance the wall clock and the timers together.
  const pass = async (ms) => { r.clock += ms; await tick(t, ms); };
  return { r, starts, takes, statuses, pass };
}

const holdText = (at, raw) => `P05-S03 holds until ${new Date(at).toLocaleString()} (not before ${raw})`;

test('splitNotBefore: bare, well-formed, malformed, impossible dates', async () => {
  assert.deepEqual(splitNotBefore(BARE), { pointer: BARE, at: null, raw: null });
  assert.deepEqual(splitNotBefore(`${BARE} · not before 2026-12-01T13:00Z`),
    { pointer: BARE, at: T0 + H, raw: '2026-12-01T13:00Z' });
  assert.deepEqual(splitNotBefore(`${BARE} · not before tomorrow`), { pointer: BARE, at: null, raw: 'tomorrow' });
  assert.equal(splitNotBefore(`${BARE} · not before 2026-02-30T10:00Z`).at, null);
  assert.equal(splitNotBefore(`${BARE} · not before 2026-12-01T13:00`).at, null, 'the Z is required');
  assert.equal(splitNotBefore(null).pointer, null);
});

test('a future time holds: no session, no claim, no attempt record, status names the time', async (t) => {
  const h = harness(t, ' · not before 2026-12-01T13:00Z');
  h.r.start(); await flush();
  assert.equal(h.starts.length, 0);
  assert.equal(h.takes.length, 0, 'no claim');
  assert.equal(h.r.ledger.length, 0, 'no step-attempt record');
  assert.ok(h.r.running);
  assert.deepEqual(h.statuses.at(-1), { state: 'running', step: BARE, detail: holdText(T0 + H, '2026-12-01T13:00Z') });
});

test('the time reached → the step runs on the bare pointer, and its ledger stepId has no suffix', async (t) => {
  const h = harness(t, ' · not before 2026-12-01T13:00Z');
  h.r.start(); await flush();
  await h.pass(H - 1);
  assert.equal(h.starts.length, 0, 'a minute early is still early');
  await h.pass(1);
  assert.deepEqual(h.starts, [STEP_PROMPT + MODEL_LINE]);
  assert.deepEqual(h.takes, ['P05-S03']);
  assert.equal(h.r.ledger[0].kind, 'step-attempt');
  assert.equal(h.r.ledger[0].stepId, BARE);
  assert.equal(h.r.currentStep, BARE);
});

test('a hold longer than a day re-arms in chunks, then runs', async (t) => {
  const h = harness(t, ' · not before 2026-12-02T18:00Z'); // 30 h away
  h.r.start(); await flush();
  await h.pass(24 * H);
  assert.equal(h.starts.length, 0);
  assert.equal(h.statuses.at(-1).detail, holdText(T0 + 30 * H, '2026-12-02T18:00Z'), 'held again after one chunk');
  await h.pass(6 * H);
  assert.equal(h.starts.length, 1);
});

test('a past time runs at once, with no note', async (t) => {
  const h = harness(t, ' · not before 2026-12-01T11:00Z');
  h.r.start(); await flush();
  assert.deepEqual(h.starts, [STEP_PROMPT + MODEL_LINE]);
  assert.equal(h.r.ledger[0].stepId, BARE);
  assert.equal(h.statuses.at(-1).detail, `Running ${BARE}`);
});

test('a malformed time runs at once and the status says it was unreadable', async (t) => {
  const h = harness(t, ' · not before next tuesday');
  h.r.start(); await flush();
  assert.deepEqual(h.starts, [STEP_PROMPT + MODEL_LINE]);
  assert.equal(h.r.ledger[0].stepId, BARE);
  assert.equal(h.statuses.at(-1).detail, `Running ${BARE} · "not before next tuesday" unreadable — running now`);
});

test('Stop cancels the hold: the time passing starts nothing', async (t) => {
  const h = harness(t, ' · not before 2026-12-01T13:00Z');
  h.r.start(); await flush();
  h.r.stop();
  assert.equal(h.r.running, false);
  await h.pass(2 * H);
  assert.equal(h.starts.length, 0);
  assert.equal(h.r.ledger.length, 0);
});
