// Adaptive effort in the runner (P24-S04, CONTRACTS §Adaptive effort, D-103/D-106/D-107). A step
// heading carrying BOTH tags runs every session of that step — start, retry, resume, answer — on its
// resolved model/effort, and the usage gate is asked about that model. An untagged step is today's
// behaviour exactly: that invariance is the never-cut test, so it runs FIRST, on both engines.
// Stdlib-only; stubs the provider module like runner-answer/runner-retry.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const session = require('../src/session');
const codex = require('../src/codex');
const { Runner, flush, tick } = require('./helpers/async-runner');

const HEAD = '#### [P05-S03] A step  `[M]`  `[deps: —]`  `[owner-gate: no]`';

function tempProject(engine, tags, ledger, head = HEAD) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S03\n');
  fs.mkdirSync(path.join(dir, 'planning', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'planning', 'plans', 'PLAN-05-x.md'), `# PLAN-05\n${head}${tags || ''}\nbody\n`);
  if (ledger) {
    fs.mkdirSync(path.join(dir, '.plan-runner'));
    fs.writeFileSync(path.join(dir, '.plan-runner', 'runs.jsonl'), ledger.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const model = engine === 'codex' ? 'gpt-5.6-sol' : 'opus[1m]';
  return { id: dir, path: dir, name: 'tmp', engine, model, effort: 'high', mode: 'auto', maxTurns: 50 };
}

const QUIT = 'P04-S38 is built and pushed, but it is not closed.\nBoth blind-critic rounds failed, so a third round waits for you.';

// Stub both providers' lifecycle. start() follows `script` (one entry per call: 'error' ends the turn
// errored, 'live' leaves it streaming, 'idle' ends it cleanly with the pointer unchanged, 'owner' ends
// it cleanly on a `NEEDS OWNER:` line — in the result text on Claude, in the last assistant text on
// Codex, whose result carries none — 'quit' ends it cleanly on QUIT with no prefix, and 'advance'
// moves NEXT on, then ends cleanly); chat() records and stays live. Every options object either receives is captured in call order.
function stubProviders(script) {
  const keys = ['start', 'chat', 'stop', 'interrupt', 'currentSessionId', 'defaultSend'];
  const saved = [session, codex].map((m) => Object.fromEntries(keys.map((k) => [k, m[k]])));
  const calls = [];
  for (const mod of [session, codex]) {
    mod.defaultSend = () => {};
    mod.interrupt = () => {};
    mod.stop = () => {};
    mod.currentSessionId = () => 'sess-1';
    mod.start = (args, hooks) => {
      calls.push({ kind: 'start', prompt: args.prompt, options: args.options });
      const what = script.shift() || 'live';
      if (what === 'error') hooks.send('session:message', { msg: { type: 'error' } });
      if (what === 'idle') hooks.send('session:message', { msg: { type: 'result', text: '' } });
      if (what === 'owner') {
        const line = 'Stopped here.\nNEEDS OWNER: a credential only the owner has';
        hooks.send('session:message', { msg: { type: 'assistant-text', text: mod === codex ? line : 'Stopped here.' } });
        hooks.send('session:message', { msg: { type: 'result', text: mod === codex ? '' : line } });
      }
      if (what === 'quit') { // a deliberate stop with no prefix — the P04-S38 field case (research 13 §3)
        hooks.send('session:message', { msg: { type: 'assistant-text', text: QUIT } });
        hooks.send('session:message', { msg: { type: 'result', text: mod === codex ? '' : QUIT } });
      }
      if (what === 'advance') {
        fs.writeFileSync(path.join(args.cwd, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S04\n');
        hooks.send('session:message', { msg: { type: 'result', text: '' } });
      }
      return {};
    };
    mod.chat = (args) => { calls.push({ kind: 'chat', options: args.options }); };
  }
  return { calls, restore: () => [session, codex].forEach((m, i) => Object.assign(m, saved[i])) };
}

function runner(p) {
  const r = new Runner(p);
  r.finalizeMs = 0;
  r.retryBackoffMs = 0;
  r.gitCheck = () => ({ clean: true, pushed: true, behind: false });
  r.headSha = () => 'abc1234';
  r.openDiagnostic = () => null;
  r.ledger = [];
  r.appendLedger = (_cwd, rec) => r.ledger.push(rec);
  r.gateModels = [];
  r.usageGate = { isOverThreshold: (m) => { r.gateModels.push(m); return false; },
    describe: (m) => { r.gateModels.push(m); return ''; } };
  return r;
}

// start → errored → retry (live) → pause → resume (ends on NEEDS OWNER = needs-you) → answer. The
// resume ends on NEEDS OWNER so a tagged step stops there too — a bare clean end would step it up (S05).
async function driveEveryPath(t, p) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const stub = stubProviders(['error', 'live', 'owner']);
  try {
    const r = runner(p);
    const statuses = [];
    r.on('status', (s) => statuses.push(s));
    r.start(); await flush();
    await tick(t, 0);        // the retry's backoff (0ms)
    r.onUsageUpdate(); await flush();            // a poll mid-turn asks the gate too
    r.pauseManual();
    r.resumeManual(); await flush();
    assert.ok(r.needsYou, 'the resumed turn ended with the pointer unchanged → needs-you');
    r.answer('carry on'); await flush();
    return { r, calls: stub.calls, statuses };
  } finally { stub.restore(); }
}

const today = (p, extra) => ({ model: p.model, effort: p.effort, permissionMode: p.mode, maxTurns: p.maxTurns, ...extra });

for (const engine of ['claude', 'codex']) {
  test(`untagged (${engine}): every session's options and the gate argument are today's, exactly`, async (t) => {
    const p = tempProject(engine);
    const { r, calls, statuses } = await driveEveryPath(t, p);
    assert.deepEqual(calls.map((c) => c.kind), ['start', 'start', 'start', 'chat'], 'start, retry, resume, answer');
    assert.deepEqual(calls[0].options, today(p), 'start');
    assert.deepEqual(calls[1].options, today(p), 'retry');
    assert.deepEqual(calls[2].options, today(p, { resume: 'sess-1' }), 'resume');
    assert.deepEqual(calls[3].options, today(p, { resume: 'sess-1' }), 'answer');
    assert.ok(r.gateModels.length >= 2 && r.gateModels.every((m) => m === p.model), 'gate asked about project.model');
    assert.equal(r.gateModel(), p.model);
    assert.ok(statuses.some((s) => s.detail === 'Running P05-S03'), 'status detail unchanged');
  });

  test(`a half-tagged heading (${engine}) is untagged — the dropdown runs it`, async (t) => {
    const p = tempProject(engine, '  `[model: sonnet]`');
    const { calls } = await driveEveryPath(t, p);
    assert.deepEqual(calls[0].options, today(p));
  });
}

// P26-S03: the step's heading in two same-numbered plan files → untagged (the dropdown runs it), and
// the one Running status line names both files instead of falling back without a word.
test('heading in two PLAN-05 files: the dropdown runs it and the status names both files', async (t) => {
  const p = tempProject('claude', '  `[model: sonnet]`  `[effort: medium]`');
  fs.writeFileSync(path.join(p.path, 'planning', 'plans', 'PLAN-05-y.md'), `# PLAN-05
${HEAD}
body
`);
  const { calls, statuses } = await driveEveryPath(t, p);
  assert.deepEqual(calls[0].options, today(p));
  assert.ok(statuses.some((s) => s.detail === 'Running P05-S03 · tags not read: the step is in PLAN-05-x.md and PLAN-05-y.md'),
    statuses.map((s) => s.detail).join(' | '));
});

const TAGGED = [
  { engine: 'claude', tags: '  `[model: sonnet]`  `[effort: medium]`', model: 'sonnet', effort: 'medium' },
  { engine: 'codex', tags: '  `[model: sonnet]`  `[effort: medium]`', model: 'gpt-5.6-terra', effort: 'medium' },
  { engine: 'codex', tags: '  `[model: haiku]`  `[effort: max]`', model: 'gpt-5.6-luna', effort: 'xhigh' },
];
for (const c of TAGGED) {
  test(`tagged (${c.engine}, ${c.model}/${c.effort}): start, retry, resume and answer all carry it`, async (t) => {
    const p = tempProject(c.engine, c.tags);
    const { r, calls, statuses } = await driveEveryPath(t, p);
    const want = { model: c.model, effort: c.effort, permissionMode: p.mode, maxTurns: p.maxTurns };
    assert.deepEqual(calls.map((x) => x.options), [want, want, { ...want, resume: 'sess-1' }, { ...want, resume: 'sess-1' }]);
    assert.ok(r.gateModels.length >= 2 && r.gateModels.every((m) => m === c.model), 'gate asked about the step\'s model');
    assert.equal(r.gateModel(), c.model, 'postUsage reads this while the run is live');
    const tier = c.tags.match(/model: (\w+)/)[1];
    assert.ok(statuses.some((s) => s.detail === `Running P05-S03 · ${tier} / ${c.effort} (adaptive)`), 'status names the tier');
  });
}

// A-P24-03: every real PROGRESS.md writes `NEXT: <id> — <title>`, and the bare `NEXT: P05-S03` above
// hid that the runner passes the whole pointer to stepTags. The owner's S08b smoke ran both tagged
// fixture steps on the dropdown because of it.
test('a titled pointer (the real PROGRESS.md form) still runs the step on its tags', async (t) => {
  const p = tempProject('claude', '  `[model: sonnet]`  `[effort: medium]`');
  fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S03 — A step\n');
  const { calls } = await driveEveryPath(t, p);
  assert.equal(calls[0].options.model, 'sonnet');
  assert.equal(calls[0].options.effort, 'medium');
});

test('a restart starts at the tier the ledger says it already reached (effort raised to high)', async (t) => {
  const p = tempProject('claude', '  `[model: haiku]`  `[effort: low]`',
    [{ kind: 'escalation', stepId: 'P05-S03', from: 'haiku', to: 'opus', reason: 'errored', at: 'x' }]);
  const { calls } = await driveEveryPath(t, p);
  assert.equal(calls[0].options.model, 'opus[1m]');
  assert.equal(calls[0].options.effort, 'high');
});

test('the done record carries the model it ran on plus adaptive/escalations; PLAN COMPLETE uses the dropdown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const p = tempProject('claude', '  `[model: sonnet]`  `[effort: low]`');
  const stub = stubProviders([]);
  // The step's session advances the pointer to PLAN COMPLETE; master-plan's ends cleanly → done.
  let n = 0;
  session.start = (args, hooks) => {
    stub.calls.push({ kind: 'start', options: args.options });
    if (n++ === 0) fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: PLAN COMPLETE\n');
    hooks.send('session:message', { msg: { type: 'result' } });
    return {};
  };
  try {
    const r = runner(p);
    r.start(); await flush();
    for (let i = 0; i < 5; i++) await tick(t, 0);
    const done = r.ledger.find((x) => x.outcome === 'done');
    assert.equal(done.model, 'sonnet');
    assert.equal(done.effort, 'low');
    assert.equal(done.adaptive, true);
    assert.equal(done.escalations, 0, 'escalation is S05');
    assert.equal(stub.calls.length, 2, 'the step, then master-plan');
    assert.deepEqual(stub.calls[1].options, today(p), 'master-plan runs on the dropdown');
    assert.equal(r.gateModel(), p.model, 'cleared once the run finished');
  } finally { stub.restore(); }
});

// ---- P24-S05: step up one tier before stopping (D-105, §Adaptive effort "The three triggers") ----

// Run `script` to rest (every retry backoff is 0ms under mocked timers) and return what happened.
async function drive(t, p, script) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const stub = stubProviders(script);
  try {
    const r = runner(p);
    const statuses = [];
    r.on('status', (s) => statuses.push(s));
    r.start(); await flush();
    for (let i = 0; i < 40; i++) await tick(t, 0);
    const ups = r.ledger.filter((x) => x.kind === 'escalation');
    const nudges = r.ledger.filter((x) => x.kind === 'nudge');
    return { r, calls: stub.calls, statuses, ups, nudges };
  } finally { stub.restore(); t.mock.timers.reset(); }
}

const SONNET = '  `[model: sonnet]`  `[effort: medium]`';
const OPUS = { claude: 'opus[1m]', codex: 'gpt-5.6-sol' };
const { STEP_PROMPT } = require('../src/constants');
const { NUDGE_PROMPT } = require('../src/adaptive');
const ERR3 = ['error', 'error', 'error'];
const hops = (ups) => ups.map(({ from, to, reason }) => [from, to, reason]);

for (const engine of ['claude', 'codex']) {
  test(`errored (${engine}): a spent retry budget steps up one tier into a FRESH session, budget reset`, async (t) => {
    const { r, calls, statuses, ups } = await drive(t, tempProject(engine, SONNET), [...ERR3, 'live']);
    assert.equal(calls.length, 4, 'start + 2 retries on sonnet, then one fresh start on opus');
    assert.equal(calls[3].options.model, OPUS[engine]);
    assert.equal(calls[3].options.effort, 'high', 'effort raised to at least high');
    assert.equal(calls[3].options.resume, undefined, 'fresh, not resumed');
    assert.ok(calls[3].prompt.startsWith(STEP_PROMPT), 'the normal step prompt');
    assert.deepEqual(hops(ups), [['sonnet', 'opus', 'errored']]);
    assert.equal(r._retries, 0, 'the retry budget resets on the new tier');
    assert.equal(r.gateModel(), OPUS[engine], 'the gate sees the new model at once');
    assert.ok(statuses.some((s) => s.detail === 'P05-S03 did not finish on sonnet — stepping up to opus'));
    assert.equal(r.needsYou, false);
  });

  // ---- P28-S02: a clean stop gets one nudge, then waits (D-126, CONTRACTS §Clean-stop nudge) ----
  test(`nudge (${engine}): the first clean end RESUMES the same session on the SAME tier with NUDGE_PROMPT`, async (t) => {
    const { r, calls, ups, nudges } = await drive(t, tempProject(engine, SONNET), ['idle', 'live']);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].options, { ...calls[0].options, resume: 'sess-1' }, 'same session id, same tier');
    assert.equal(calls[1].prompt, NUDGE_PROMPT);
    assert.equal(ups.length, 0, 'no escalation record');
    assert.deepEqual(nudges.map(({ kind, stepId }) => [kind, stepId]), [['nudge', 'P05-S03']]);
    assert.equal(typeof nudges[0].at, 'string');
    assert.equal(r.needsYou, false);
  });

  test(`nudge (${engine}): the second clean end waits on the owner with today's text`, async (t) => {
    const { r, calls, statuses, ups, nudges } = await drive(t, tempProject(engine, SONNET), ['idle', 'idle']);
    assert.equal(calls.length, 2);
    assert.equal(nudges.length, 1);
    assert.equal(ups.length, 0);
    assert.ok(r.needsYou);
    assert.equal(statuses[statuses.length - 1].detail, 'P05-S03: waiting on you — answer in the panel');
  });

  test(`nudge (${engine}): the status says it is nudging and what the turn last said`, async (t) => {
    const { statuses } = await drive(t, tempProject(engine, SONNET), ['quit', 'live']);
    const flat = QUIT.replace(/\s+/g, ' ');
    assert.ok(statuses.some((s) => s.detail === 'P05-S03 ended without advancing NEXT — nudging it once to '
      + `finish: "${flat.slice(0, 100)}…"`), statuses.map((s) => s.detail).join('\n'));
  });

  test(`NEEDS OWNER (${engine}): a turn ending on it is never nudged or escalated — needs-you as today`, async (t) => {
    const { r, calls, ups, nudges } = await drive(t, tempProject(engine, SONNET), ['owner']);
    assert.equal(calls.length, 1);
    assert.equal(ups.length, 0);
    assert.equal(nudges.length, 0);
    assert.ok(r.needsYou);
  });

  test(`stuck (${engine}): diagnosis firing at step start steps up once before the session starts`, async (t) => {
    const seen = [1, 2, 3].map(() => ({ kind: 'step-attempt', stepId: 'P05-S03', head: 'abc1234', at: 'x' }));
    const { calls, statuses, ups } = await drive(t, tempProject(engine, SONNET, seen), ['live']);
    assert.equal(calls.length, 1, 'no session ever ran on the old tier');
    assert.equal(calls[0].options.model, OPUS[engine]);
    assert.deepEqual(hops(ups), [['sonnet', 'opus', 'stuck']]);
    assert.equal(statuses[statuses.length - 1].state, 'diagnosing', 'diagnosis mode still owns the state');
  });

  test(`owner-gated (${engine}): a tagged [owner-gate: yes] step never steps up`, async (t) => {
    // §Owner steps (P28-S06): it holds with no session first; the owner's answer starts it.
    const head = HEAD.replace('owner-gate: no', 'owner-gate: yes');
    t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
    const stub = stubProviders([...ERR3]);
    try {
      const r = runner(tempProject(engine, SONNET, null, head));
      r.start(); await flush();
      assert.equal(stub.calls.length, 0, 'held: no session yet');
      r.answer('done it'); await flush();
      for (let i = 0; i < 40; i++) await tick(t, 0);
      assert.equal(stub.calls.length, 3);
      assert.equal(r.ledger.filter((x) => x.kind === 'escalation').length, 0);
      assert.ok(r.needsYou);
    } finally { stub.restore(); t.mock.timers.reset(); }
  });

  test(`untagged (${engine}): every failure path is exactly as before — no escalation, no record`, async (t) => {
    const p = tempProject(engine);
    const err = await drive(t, p, [...ERR3]);
    assert.equal(err.calls.length, 3);
    assert.equal(err.statuses[err.statuses.length - 1].detail,
      'P05-S03: errored (retried 2×) — answer in the panel to continue, or Stop');
    const idle = await drive(t, tempProject(engine), ['idle']);
    assert.equal(idle.calls.length, 1);
    assert.equal(idle.statuses[idle.statuses.length - 1].detail, 'P05-S03: waiting on you — answer in the panel');
    for (const run of [err, idle]) {
      assert.equal(run.ups.length, 0);
      assert.equal(run.nudges.length, 0, 'an untagged step is never nudged');
      assert.ok(run.calls.every((c) => c.options.model === p.model));
    }
  });

  // ---- P31-S01: every fresh step prompt names its model (D-150, §Adaptive effort "Model line") ----
  const line = (model) => `\n\nPlan Runner: this session runs on model ${model} (engine ${engine}).`;
  test(`model line (${engine}): untagged names the dropdown's model; tagged names its tier`, async (t) => {
    const untagged = await drive(t, tempProject(engine), ['live']);
    assert.ok(untagged.calls[0].prompt.endsWith(line(OPUS[engine])), untagged.calls[0].prompt);
    const tagged = await drive(t, tempProject(engine, SONNET), ['live']);
    const sonnet = { claude: 'sonnet', codex: 'gpt-5.6-terra' }[engine];
    assert.equal(tagged.calls[0].options.model, sonnet, 'the same value the engine gets');
    assert.ok(tagged.calls[0].prompt.endsWith(line(sonnet)));
  });

  test(`model line (${engine}): a step-up's fresh session names the new tier`, async (t) => {
    const { calls } = await drive(t, tempProject(engine, SONNET), [...ERR3, 'live']);
    assert.ok(calls[3].prompt.endsWith(line(OPUS[engine])));
    assert.equal(calls[3].prompt.split('Plan Runner: this session runs on').length, 2, 'one line, not stacked');
  });
}

test('the Codex ladder stops at opus: sonnet → sol once, then needs-you', async (t) => {
  const { r, calls, ups } = await drive(t, tempProject('codex', SONNET), [...ERR3, ...ERR3]);
  assert.equal(calls.length, 6);
  assert.deepEqual(ups.map((u) => u.to), ['opus']);
  assert.ok(r.needsYou);
});

test('the Claude ladder climbs one tier per trigger to fable, then needs-you exactly as before', async (t) => {
  const { r, calls, statuses, ups } = await drive(t, tempProject('claude', SONNET), [...ERR3, ...ERR3, ...ERR3]);
  assert.deepEqual(calls.map((c) => c.options.model), [...Array(3).fill('sonnet'), ...Array(3).fill('opus[1m]'),
    ...Array(3).fill('fable')]);
  assert.deepEqual(ups.map((u) => `${u.from}>${u.to}`), ['sonnet>opus', 'opus>fable']);
  assert.ok(r.needsYou);
  assert.equal(statuses[statuses.length - 1].detail,
    'P05-S03: errored (retried 2×) — answer in the panel to continue, or Stop');
});

test('top tier: a tagged fable step that stops clean is nudged once on fable, then needs-you', async (t) => {
  const FABLE = '  `[model: fable]`  `[effort: high]`';
  const { r, calls, ups, nudges } = await drive(t, tempProject('claude', FABLE), ['idle', 'idle']);
  assert.deepEqual(calls.map((c) => c.options.model), ['fable', 'fable']);
  assert.equal(ups.length, 0);
  assert.equal(nudges.length, 1);
  assert.ok(r.needsYou);
});

test('a nudged step that then advances: done on its own tier, no escalation counted', async (t) => {
  const { r } = await drive(t, tempProject('claude', SONNET), ['idle', 'advance', 'live']);
  const done = r.ledger.find((x) => x.outcome === 'done');
  assert.equal(done.model, 'sonnet');
  assert.equal(done.escalations, 0);
});

test('the next step can be nudged again — the flag resets per step', async (t) => {
  const p = tempProject('claude', SONNET);
  fs.appendFileSync(path.join(p.path, 'planning', 'plans', 'PLAN-05-x.md'),
    `${HEAD.replace('P05-S03', 'P05-S04')}${SONNET}\nbody\n`);
  const { r, calls, nudges } = await drive(t, p, ['idle', 'advance', 'idle', 'live']);
  assert.deepEqual(nudges.map((n) => n.stepId), ['P05-S03', 'P05-S04']);
  assert.equal(calls[calls.length - 1].prompt, NUDGE_PROMPT);
  assert.equal(r.needsYou, false);
});

test('an error retry inside the step keeps the nudge flag: one nudge per step, not per session', async (t) => {
  const { r, calls, nudges } = await drive(t, tempProject('claude', SONNET), ['idle', 'error', 'idle']);
  assert.equal(calls.length, 3, 'start, the nudge (errors), a fresh retry (stops clean)');
  assert.equal(nudges.length, 1);
  assert.ok(r.needsYou);
});

test('the done record names the tier it finished on and counts the escalation', async (t) => {
  const { r } = await drive(t, tempProject('claude', SONNET), [...ERR3, 'advance', 'live']);
  const done = r.ledger.find((x) => x.outcome === 'done');
  assert.equal(done.model, 'opus[1m]');
  assert.equal(done.effort, 'high');
  assert.equal(done.adaptive, true);
  assert.equal(done.escalations, 1);
});

test('a restart resumes at reachedTier and still counts the escalations already in the ledger', async (t) => {
  const prior = [{ kind: 'escalation', stepId: 'P05-S03', from: 'sonnet', to: 'opus', reason: 'unfinished', at: 'x' }];
  const { r, calls } = await drive(t, tempProject('claude', SONNET, prior), ['advance', 'live']);
  assert.equal(calls[0].options.model, 'opus[1m]');
  assert.equal(r.ledger.find((x) => x.outcome === 'done').escalations, 1);
});

// ---- P27-S01: an owner reply holds the step (D-119, CONTRACTS §Owner reply, research 14 §1) ----

// Like drive(), but the owner replies once the first turn has come to rest. `reply` scripts the reply
// turn: 'idle' ends it clean with the pointer unchanged, 'error' errors it, 'advance' moves NEXT on.
async function driveReply(t, p, script, reply) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const stub = stubProviders(script);
  for (const mod of [session, codex]) {
    mod.chat = (args, hooks) => {
      stub.calls.push({ kind: 'chat', prompt: args.prompt, options: args.options });
      if (reply === 'advance') fs.writeFileSync(path.join(p.path, 'PROGRESS.md'), '## ▶ NEXT STEP\nNEXT: P05-S04\n');
      hooks.send('session:message', { msg: reply === 'error' ? { type: 'error' } : { type: 'result', text: '' } });
    };
  }
  try {
    const r = runner(p);
    const statuses = [];
    r.on('status', (s) => statuses.push(s));
    r.start(); await flush();
    for (let i = 0; i < 40; i++) await tick(t, 0);
    assert.ok(r.needsYou, 'the first turn stopped for the owner');
    r.answer('explain the issues to me so I can decide'); await flush();
    for (let i = 0; i < 40; i++) await tick(t, 0);
    const ups = r.ledger.filter((x) => x.kind === 'escalation');
    const nudges = r.ledger.filter((x) => x.kind === 'nudge');
    return { r, calls: stub.calls, statuses, ups, nudges };
  } finally { stub.restore(); t.mock.timers.reset(); }
}

for (const engine of ['claude', 'codex']) {
  test(`(a) owner reply (${engine}): NEEDS OWNER, a reply, a clean end → needs-you, no escalation`, async (t) => {
    const { r, calls, statuses, ups, nudges } = await driveReply(t, tempProject(engine, SONNET), ['owner'], 'idle');
    assert.deepEqual(calls.map((c) => c.kind), ['start', 'chat'], 'no resume, no nudge');
    assert.equal(ups.length, 0, 'no escalation record');
    assert.equal(nudges.length, 0, 'no nudge record');
    assert.ok(r.needsYou);
    assert.equal(r.ownerReplied, true);
    assert.equal(statuses[statuses.length - 1].detail, 'P05-S03: waiting on you — answer in the panel');
  });
}

test('(b) no reply: a clean end with the pointer unchanged is nudged (P28-S02 replaced the step-up)', async (t) => {
  const { r, ups, nudges } = await drive(t, tempProject('claude', SONNET), ['idle', 'live']);
  assert.equal(r.ownerReplied, false);
  assert.equal(ups.length, 0);
  assert.equal(nudges.length, 1);
});

test('(c) the step after a replied one is nudged again — the flag resets per step', async (t) => {
  const p = tempProject('claude', SONNET);
  fs.appendFileSync(path.join(p.path, 'planning', 'plans', 'PLAN-05-x.md'),
    `${HEAD.replace('P05-S03', 'P05-S04')}${SONNET}\nbody\n`);
  const { r, calls, ups, nudges } = await driveReply(t, p, ['owner', 'idle', 'live'], 'advance');
  assert.equal(r.ownerReplied, false);
  assert.equal(ups.length, 0);
  assert.deepEqual(nudges.map((n) => n.stepId), ['P05-S04']);
  assert.equal(calls[calls.length - 1].prompt, NUDGE_PROMPT);
});

test('(d) errored with the budget spent after a reply → today\'s `errored` step-up, flag kept', async (t) => {
  const { r, calls, ups } = await driveReply(t, tempProject('claude', SONNET), ['owner', 'error', 'error', 'live'], 'error');
  assert.deepEqual(hops(ups), [['sonnet', 'opus', 'errored']]);
  const last = calls[calls.length - 1];
  assert.equal(last.options.model, 'opus[1m]');
  assert.equal(last.options.resume, undefined, 'a fresh session, as today');
  assert.equal(r.ownerReplied, true, 'an error retry or escalation inside the step keeps the flag');
});

// ---- P31-S04: needs-you says its cause; a tagged clean stop offers Retry one tier up (D-153) ----
// Like drive(), but `then(r)` runs inside the stub (retryUp starts a session) before the rest settles.
async function driveThen(t, p, script, then) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate'] });
  const stub = stubProviders(script);
  try {
    const r = runner(p);
    const statuses = [];
    r.on('status', (s) => statuses.push(s));
    r.start(); await flush();
    for (let i = 0; i < 40; i++) await tick(t, 0);
    if (then) { await then(r); for (let i = 0; i < 40; i++) await tick(t, 0); }
    return { r, calls: stub.calls, statuses, ups: r.ledger.filter((x) => x.kind === 'escalation') };
  } finally { stub.restore(); t.mock.timers.reset(); }
}
const lastNeeds = (statuses) => statuses.filter((s) => s.state === 'needs-you').at(-1);

for (const engine of ['claude', 'codex']) {
  test(`cause (${engine}): asked carries the NEEDS OWNER line; errored and an untagged stop carry no Retry`, async (t) => {
    const asked = lastNeeds((await drive(t, tempProject(engine, SONNET), ['owner'])).statuses);
    assert.equal(asked.cause, 'asked');
    assert.equal(asked.question, 'NEEDS OWNER: a credential only the owner has');
    assert.equal(asked.retryTier, undefined);
    const errored = lastNeeds((await drive(t, tempProject(engine), [...ERR3])).statuses);
    assert.equal(errored.cause, 'errored');
    assert.equal(errored.detail, 'P05-S03: errored (retried 2×) — answer in the panel to continue, or Stop');
    const untagged = lastNeeds((await drive(t, tempProject(engine), ['idle'])).statuses);
    assert.equal(untagged.cause, 'stopped');
    assert.equal(untagged.retryTier, undefined, 'untagged: nothing to climb');
  });

  test(`cause (${engine}): a tagged clean stop offers retryTier and still never climbs by itself`, async (t) => {
    const { r, ups, statuses } = await drive(t, tempProject(engine, SONNET), ['idle', 'idle']);
    const s = lastNeeds(statuses);
    assert.deepEqual([s.cause, s.tier, s.retryTier], ['stopped', 'sonnet', 'opus']);
    assert.equal(ups.length, 0, 'no escalation until the owner clicks');
    assert.ok(r.needsYou);
  });

  test(`retryUp (${engine}): one owner-retry record, then a FRESH session one tier up`, async (t) => {
    const { r, calls, ups } = await driveThen(t, tempProject(engine, SONNET), ['idle', 'idle', 'live'],
      (run) => run.retryUp());
    assert.equal(calls.length, 3);
    assert.equal(calls[2].options.model, OPUS[engine]);
    assert.equal(calls[2].options.effort, 'high');
    assert.equal(calls[2].options.resume, undefined, 'fresh, not resumed');
    assert.ok(calls[2].prompt.startsWith(STEP_PROMPT));
    assert.deepEqual(hops(ups), [['sonnet', 'opus', 'owner-retry']]);
    assert.equal(r.needsYou, false);
  });
}

test('Retry is absent at the top tier, and retryUp there does nothing', async (t) => {
  const FABLE = '  `[model: fable]`  `[effort: high]`';
  const { r, calls, ups, statuses } = await driveThen(t, tempProject('claude', FABLE), ['idle', 'idle'],
    (run) => run.retryUp());
  assert.equal(lastNeeds(statuses).cause, 'stopped');
  assert.equal(lastNeeds(statuses).retryTier, undefined);
  assert.equal(calls.length, 2, 'no session started');
  assert.equal(ups.length, 0);
  assert.ok(r.needsYou);
});

test('Retry is absent on an owner-gated step; an answer ends any offer', async (t) => {
  const head = HEAD.replace('owner-gate: no', 'owner-gate: yes');
  const gated = await driveThen(t, tempProject('claude', SONNET, null, head), ['idle'],
    async (run) => { run.answer('done it'); await flush(); });
  const s = lastNeeds(gated.statuses);
  assert.deepEqual([s.cause, s.retryTier], ['stopped', undefined]);
  const answered = await driveThen(t, tempProject('claude', SONNET), ['idle', 'idle'], (run) => {
    run.answer('carry on'); run.retryUp();
  });
  assert.equal(answered.ups.length, 0, 'the answer withdrew the Retry');
});
