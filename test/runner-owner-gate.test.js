// §Owner steps (P28-S06, D-127): an `[owner-gate: yes]` NEXT step starts no session, writes no
// attempt record and takes no claim — the run waits in needs-you until the owner's answer starts the
// step with their report at the end of its prompt. Stdlib-only; stubs the provider like its siblings.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const { Runner, flush, tick } = require('./helpers/async-runner');
const { STEP_PROMPT } = require('../src/constants');
const MODEL_LINE = '\n\nPlan Runner: this session runs on model opus[1m] (engine claude).'; // D-150

const HEAD = (gate) => `#### [P05-S03] A step  \`[M]\`  \`[deps: —]\`  \`[owner-gate: ${gate}]\``;
const HELD = 'P05-S03 is yours — do it (see OWNER_TODO.md), then answer here with what you saw';

// A shared project (two drivers on the roster, a lane), so a claim WOULD be taken if anything asked.
function tempProject(heads) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'),
    '## ▶ NEXT STEP\nNEXT: P05-S03 — A step\n\n## Board\nDrivers: tyler · reno — relay.\n');
  fs.mkdirSync(path.join(dir, 'planning', 'plans'), { recursive: true });
  heads.forEach((h, i) => fs.writeFileSync(path.join(dir, 'planning', 'plans', `PLAN-05-${i}.md`), `# PLAN-05\n${h}\nbody\n`));
  return { id: dir, path: dir, name: 'tmp', engine: 'claude', model: 'opus[1m]', effort: 'high', mode: 'auto',
    maxTurns: 50, lane: 'tyler' };
}

function harness(t, p) {
  const keys = ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend'];
  const saved = Object.fromEntries(keys.map((k) => [k, session[k]]));
  t.after(() => Object.assign(session, saved));
  const starts = [], takes = [], statuses = [];
  Object.assign(session, { defaultSend() {}, interrupt() {}, stop() {}, chat() {}, currentSessionId: () => 'sess',
    start: (args) => { starts.push(args.prompt); return {}; } }); // stays live
  const r = new Runner(p);
  r.gitCheck = () => ({ clean: true, pushed: true, behind: false });
  r.headSha = () => 'abc1234';
  r.openDiagnostic = () => null;
  r.ledger = [];
  r.appendLedger = (_cwd, rec) => r.ledger.push(rec);
  r.readLedger = () => r.ledger;
  r.claims = { take: (_c, me) => { takes.push(me.step); return { verdict: 'taken' }; }, release() {}, holder() {} };
  r.on('status', (s) => statuses.push(s));
  return { r, starts, takes, statuses };
}

test('an owner-gated untagged step holds: no session, no attempt record, no claim, needs-you', async (t) => {
  const h = harness(t, tempProject([HEAD('yes')]));
  h.r.start(); await flush();
  assert.equal(h.starts.length, 0);
  assert.equal(h.r.ledger.length, 0, 'no step-attempt record');
  assert.equal(h.takes.length, 0, 'no claim');
  assert.ok(h.r.needsYou && h.r.running);
  assert.deepEqual(h.statuses.at(-1), { state: 'needs-you', step: 'P05-S03 — A step', detail: HELD });
});

test('the answer starts ONE session whose prompt ends with the report', async (t) => {
  const h = harness(t, tempProject([HEAD('yes')]));
  h.r.start(); await flush();
  h.r.answer('the box booted and the panel showed both lanes'); await flush();
  assert.equal(h.starts.length, 1);
  assert.ok(h.starts[0].startsWith(STEP_PROMPT));
  assert.ok(h.starts[0].endsWith("The owner's report for P05-S03: the box booted and the panel showed both lanes" + MODEL_LINE));
  assert.equal(h.r.needsYou, false);
  assert.deepEqual(h.r.ledger.map((x) => x.kind), ['step-attempt'], 'the start is the answer');
});

test('Stop, then Start on the same pointer → held again, still no session', async (t) => {
  const h = harness(t, tempProject([HEAD('yes')]));
  h.r.start(); await flush();
  h.r.stop();
  assert.equal(h.r.running, false);
  h.r.start(); await flush();
  assert.equal(h.starts.length, 0);
  assert.equal(h.statuses.at(-1).detail, HELD);
  h.r.answer('ok'); await flush();
  assert.equal(h.starts.length, 1, 'the second hold still answers into a step');
});

test('a not-gated step runs exactly as today', async (t) => {
  const h = harness(t, tempProject([HEAD('no')]));
  h.r.start(); await flush();
  assert.deepEqual(h.starts, [STEP_PROMPT + MODEL_LINE]);
  assert.deepEqual(h.takes, ['P05-S03']);
  assert.equal(h.r.ledger[0].kind, 'step-attempt');
});

test('a step whose heading is in two plan files runs as today', async (t) => {
  const h = harness(t, tempProject([HEAD('yes'), HEAD('yes')]));
  h.r.start(); await flush();
  assert.deepEqual(h.starts, [STEP_PROMPT + MODEL_LINE]);
  assert.equal(h.r.needsYou, false);
});
