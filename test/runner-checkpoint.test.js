// P28-S12 (CONTRACTS §Checkpoint, D-130): a clean turn end on a `CHECKPOINT:` line restarts the SAME
// step in a FRESH window on the same tier — one checkpoint record, no step-attempt, no escalation, no
// nudge, startedAt unchanged — at most 10 times; the 11th waits on the owner. Stdlib-only; stubs both
// providers like runner-adaptive/runner-background.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const codex = require('../src/codex');
const { Runner, flush, tick } = require('./helpers/async-runner');
const { CHECKPOINT_PROMPT, NUDGE_PROMPT } = require('../src/adaptive');
const { STEP_PROMPT } = require('../src/constants');

const SONNET = '  `[model: sonnet]`  `[effort: medium]`';

function tempProject(engine, tags) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S50 — Critic rounds\n');
  fs.mkdirSync(path.join(dir, 'planning', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'planning', 'plans', 'PLAN-05-x.md'),
    `# PLAN-05\n#### [P05-S50] Critic rounds  \`[M]\`  \`[deps: —]\`  \`[owner-gate: no]\`${tags || ''}\nbody\n`);
  const model = engine === 'codex' ? 'gpt-5.6-sol' : 'opus[1m]';
  return { id: dir, path: dir, name: 'tmp', engine, model, effort: 'high', mode: 'auto', maxTurns: 50 };
}

// start/chat record their call and keep the hooks, so each test pushes messages as the SDK would.
function stubProviders() {
  const keys = ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend'];
  const saved = [session, codex].map((m) => Object.fromEntries(keys.map((k) => [k, m[k]])));
  const calls = [];
  let send = null;
  for (const mod of [session, codex]) {
    mod.defaultSend = () => {};
    mod.interrupt = () => {};
    mod.currentSessionId = () => 'sess-1';
    mod.stop = () => calls.push({ kind: 'stop' });
    mod.start = (args, hooks) => { calls.push({ kind: 'start', prompt: args.prompt, options: args.options }); send = hooks.send; };
    mod.chat = (args, hooks) => { calls.push({ kind: 'chat', prompt: args.prompt }); send = hooks.send; };
  }
  const push = (...msgs) => msgs.forEach((msg) => send('session:message', { msg }));
  return { calls, push, restore: () => [session, codex].forEach((m, i) => Object.assign(m, saved[i])) };
}

function runner(p) {
  const r = new Runner(p);
  r.finalizeMs = 0;
  r.retryBackoffMs = 0;
  let clock = 1000;
  r.now = () => (clock += 1000); // every read moves on, so an overwritten startedAt would show
  r.gitCheck = () => ({ clean: true, pushed: true, behind: false });
  r.headSha = () => 'abc1234';
  r.openDiagnostic = () => null;
  r.ledger = [];
  r.readLedger = () => r.ledger;
  r.appendLedger = (_cwd, rec) => r.ledger.push(rec);
  r.usageGate = { isOverThreshold: () => false, describe: () => '' };
  r.statuses = [];
  r.on('status', (s) => r.statuses.push(s));
  return r;
}

// The turn's final text as each engine carries it: Claude in the result, Codex in the last
// assistant text (its result has none).
const end = (engine, t) => engine === 'codex'
  ? [{ type: 'assistant-text', text: t }, { type: 'result', text: '' }]
  : [{ type: 'assistant-text', text: 'Round done.' }, { type: 'result', text: t }];
const CP = 'Round 4 committed.\nCHECKPOINT: rounds 1–4 done, two critic findings left';
const kinds = (r, k) => r.ledger.filter((x) => x.kind === k);
const starts = (calls) => calls.filter((c) => c.kind === 'start');
const advance = (p) => fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S51\n');

for (const engine of ['claude', 'codex']) {
  for (const [label, tags] of [['tagged', SONNET], ['untagged', '']]) {
    test(`${label} (${engine}): a CHECKPOINT: line → a FRESH session, same step and tier, checkpoint record only`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
      const s = stubProviders();
      try {
        const p = tempProject(engine, tags);
        const r = runner(p);
        r.start(); await flush();
        s.push(...end(engine, CP)); await flush();
        const st = starts(s.calls);
        assert.equal(st.length, 2);
        assert.ok(st[0].prompt.startsWith(STEP_PROMPT));
        assert.equal(st[1].prompt, CHECKPOINT_PROMPT);
        assert.deepEqual(st[1].options, st[0].options, 'same model and effort, no resume id = fresh');
        assert.equal(st[1].options.resume, undefined);
        assert.ok(s.calls.some((c) => c.kind === 'stop'), 'the old session is torn down');
        assert.deepEqual(kinds(r, 'checkpoint').map(({ stepId }) => stepId), ['P05-S50 — Critic rounds']);
        assert.equal(typeof kinds(r, 'checkpoint')[0].at, 'string');
        assert.equal(kinds(r, 'step-attempt').length, 1, 'not a restart for §Stuck count');
        assert.equal(kinds(r, 'escalation').length, 0);
        assert.equal(kinds(r, 'nudge').length, 0);
        assert.equal(r.needsYou, false);
        // The fresh window finishes the step: one done row, startedAt the ORIGINAL start.
        const startedAt = r._stepStartedAtMs;
        advance(p);
        s.push({ type: 'result', text: '' }); await flush();
        const done = r.ledger.filter((x) => x.outcome === 'done');
        assert.equal(done.length, 1);
        assert.equal(done[0].startedAt, new Date(startedAt).toISOString());
        if (tags) assert.equal(done[0].model, engine === 'codex' ? 'gpt-5.6-terra' : 'sonnet');
      } finally { s.restore(); t.mock.timers.reset(); }
    });
  }
}

test('ten checkpoints restart; the eleventh waits on the owner with the §Checkpoint text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const s = stubProviders();
  try {
    const r = runner(tempProject('claude', SONNET));
    r.start(); await flush();
    for (let i = 0; i < 10; i++) s.push(...end('claude', CP)); await flush();
    assert.equal(starts(s.calls).length, 11);
    assert.equal(r.needsYou, false);
    s.push(...end('claude', CP)); await flush();
    assert.equal(starts(s.calls).length, 11, 'no twelfth session');
    assert.equal(kinds(r, 'checkpoint').length, 10);
    assert.equal(r.needsYou, true);
    assert.equal(r.statuses.at(-1).state, 'needs-you');
    assert.equal(r.statuses.at(-1).detail, 'P05-S50 — Critic rounds: checkpointed 10 times — answer in the panel to continue');
  } finally { s.restore(); t.mock.timers.reset(); }
});

test('background tasks live → waits first; the hand-back turn\'s CHECKPOINT: line then restarts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const s = stubProviders();
  try {
    const r = runner(tempProject('claude', SONNET));
    r.start(); await flush();
    s.push({ type: 'background-tasks', taskIds: ['k1'] }, ...end('claude', CP)); await flush();
    assert.equal(starts(s.calls).length, 1, 'still the first session');
    assert.equal(kinds(r, 'checkpoint').length, 0);
    assert.ok(r.statuses.at(-1).detail.includes('waiting on 1 background agent'));
    s.push({ type: 'background-tasks', taskIds: [] }, ...end('claude', CP)); await flush();
    assert.equal(starts(s.calls).length, 2);
    assert.equal(starts(s.calls)[1].prompt, CHECKPOINT_PROMPT);
    assert.equal(kinds(r, 'checkpoint').length, 1);
  } finally { s.restore(); t.mock.timers.reset(); }
});

test('a CHECKPOINT: line with the pointer advanced is an ordinary advance', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const s = stubProviders();
  try {
    const p = tempProject('claude', SONNET);
    const r = runner(p);
    r.start(); await flush();
    advance(p);
    s.push(...end('claude', CP)); await flush();
    assert.equal(kinds(r, 'checkpoint').length, 0);
    assert.equal(r.ledger.filter((x) => x.outcome === 'done').length, 1);
    assert.equal(starts(s.calls).length, 1, 'no fresh window on the old step');
  } finally { s.restore(); t.mock.timers.reset(); }
});

test('the nudge flag carries over a checkpoint: nudged, checkpointed, then a clean stop waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const s = stubProviders();
  try {
    const r = runner(tempProject('claude', SONNET));
    r.start(); await flush();
    s.push(...end('claude', 'Stopped.')); await flush();
    assert.equal(starts(s.calls)[1].prompt, NUDGE_PROMPT);
    s.push(...end('claude', CP)); await flush();
    assert.equal(starts(s.calls)[2].prompt, CHECKPOINT_PROMPT);
    s.push(...end('claude', 'Stopped again.')); await flush();
    assert.equal(starts(s.calls).length, 3, 'no second nudge');
    assert.equal(kinds(r, 'nudge').length, 1);
    assert.equal(r.needsYou, true);
  } finally { s.restore(); t.mock.timers.reset(); }
});
