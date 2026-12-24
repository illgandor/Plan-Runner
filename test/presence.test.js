// The presence client cannot throw or hang into its caller (P10-S04, CONTRACTS §Presence, D-038/39).
// Every case here is a failure mode the run must survive: 401, a hung server, a refused port — all
// resolve to null, none reject. The unconfigured case must not open a socket at all.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  heartbeat, peers, reportUsage, displayName, startPresence, runState, claimStep,
  claimFree, handoffOpen, TIMEOUT_MS, RUNNING_MS, IDLE_MS,
} = require('../src/presence');
const { readPointer, isLaned } = require('../src/progress');

// projectId + `git config user.name` both go through exec; stub it so tests never depend on git.
const exec = (_cmd, args) =>
  (args[0] === 'config' ? 'Tyler\n' : 'git@github.com:illgandor/Plan-Runner.git\n');
const opts = (url, extra = {}) => ({
  settings: { url, token: 'sekret', name: '' }, cwd: '.', exec, ...extra,
});

function serve(handler) {
  const server = http.createServer(handler);
  return new Promise((res) =>
    server.listen(0, '127.0.0.1', () =>
      res({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

test('happy path: heartbeat posts the contract body and peers filters us out', async () => {
  let seen = null;
  const { server, url } = await serve((rq, rs) => {
    if (rq.url === '/heartbeat') {
      let body = '';
      rq.on('data', (c) => { body += c; });
      rq.on('end', () => { seen = { auth: rq.headers.authorization, body: JSON.parse(body) }; rs.writeHead(204).end(); });
      return;
    }
    rs.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ peers: [{ user: 'Tyler', state: 'idle' }, { user: 'Reno', step: 'P10-S05', state: 'running' }] }));
  });
  try {
    assert.strictEqual(await heartbeat({ state: 'running', step: 'P10-S04' }, opts(url)), true);
    assert.strictEqual(seen.auth, 'Bearer sekret');
    assert.strictEqual(seen.body.project, 'github.com/illgandor/plan-runner');
    assert.strictEqual(seen.body.user, 'Tyler', 'name falls back to git config user.name');
    assert.deepStrictEqual([seen.body.state, seen.body.step], ['running', 'P10-S04']);
    assert.strictEqual(typeof seen.body.ts, 'number');

    assert.deepStrictEqual(await peers(opts(url)), [{ user: 'Reno', step: 'P10-S05', state: 'running' }],
      'the caller filters ITSELF out by user');
  } finally { server.close(); }
});

// P19-S04 / D-087: ONE string is the lane, the claim's `driver` and the presence `user`. Were they
// allowed to differ, the dashboard would name a person the pointer has never heard of and the claim
// would be attributed to a third. The claim third is asserted in runner-lane.test.js ("the lane is
// the driver"); the other two are asserted here, off the same string.
test('one identity: the lane reads the pointer AND is what presence reports as the user', async () => {
  const LANE = 'reno';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-identity-'));
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'),
    `## ▶ NEXT STEP\nNEXT[tyler]: P19-S03\nNEXT[${LANE}]: P19-S04\n`);
  assert.strictEqual(readPointer(dir, LANE), 'P19-S04', 'the lane is what resolves the pointer');
  assert.strictEqual(isLaned(dir), true, 'the pointer form IS the mode — no setting is consulted');

  const bodies = [];
  const { server, url } = await serve((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { bodies.push(JSON.parse(body)); rs.writeHead(204).end(); });
  });
  try {
    await heartbeat({ state: 'running', step: 'P19-S04' },
      opts(url, { settings: { url, token: 'sekret', name: LANE } }));
    assert.strictEqual(bodies[0].user, LANE, 'non-solo reports the LANE, never git config user.name');
    // ...and the solo chain below it is untouched: no name set still falls back exactly as D-042 says.
    await heartbeat({ state: 'idle' }, opts(url));
    assert.strictEqual(bodies[1].user, 'Tyler', 'solo still falls back to git config user.name (D-042)');
  } finally { server.close(); }
});

// A-P10-09. The bug: `running` was "this window has a step id", so a step waiting on an answer or
// held on the usage gate beat `running` until the window closed — for days, on the dashboard.
test('runState reads the runner flags, not merely the presence of a step', () => {
  assert.strictEqual(runState({ step: null }), 'idle');
  assert.strictEqual(runState({ step: 'P03-S10' }), 'running');
  assert.strictEqual(runState({ step: 'P03-S10', needsYou: true }), 'waiting');
  assert.strictEqual(runState({ step: 'P03-S10', paused: true }), 'paused');
  assert.strictEqual(runState({ step: 'P03-S10', paused: true, needsYou: true }), 'paused',
    'a hold outranks a question — a paused window is not going to answer it');
  assert.strictEqual(runState({ step: null, paused: true, needsYou: true }), 'idle',
    'no step is idle whatever the flags say');
  assert.strictEqual(runState(), 'idle');
});

test('a heartbeat carries the new states, and an unknown one degrades to idle', async () => {
  const bodies = [];
  const { server, url } = await serve((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { bodies.push(JSON.parse(body).state); rs.writeHead(204).end(); });
  });
  try {
    for (const s of ['waiting', 'paused', 'running', 'idle']) await heartbeat({ state: s, step: 'P03-S10' }, opts(url));
    // Never post a value the server would 400 — a rejected beat drops the person off the dashboard.
    await heartbeat({ state: 'stalled?', step: 'P03-S10' }, opts(url));
    assert.deepStrictEqual(bodies, ['waiting', 'paused', 'running', 'idle', 'idle']);
  } finally { server.close(); }
});

test('401 resolves to null, never a rejection', async () => {
  const { server, url } = await serve((_rq, rs) => rs.writeHead(401).end());
  try {
    assert.strictEqual(await heartbeat({ state: 'idle' }, opts(url)), null);
    assert.strictEqual(await peers(opts(url)), null);
  } finally { server.close(); }
});

test('a server that never replies trips the timeout instead of hanging', async () => {
  const sockets = [];
  const { server, url } = await serve(() => { /* deliberately no response, ever */ });
  server.on('connection', (s) => sockets.push(s));
  // Only this test waits a timeout out; as the shared default, 200ms lost to a cold first fetch.
  const short = opts(url, { timeoutMs: 200 });
  try {
    const t0 = Date.now();
    assert.strictEqual(await heartbeat({ state: 'running', step: 'P10-S04' }, short), null);
    assert.strictEqual(await peers(short), null);
    assert.ok(Date.now() - t0 < 10000, 'both timed out well under 10s');
  } finally { sockets.forEach((s) => s.destroy()); server.close(); }
});

test('a refused port resolves to null', async () => {
  const { server, url } = await serve(() => {});
  await new Promise((res) => server.close(res)); // free the port, then aim at it
  assert.strictEqual(await heartbeat({ state: 'idle' }, opts(url)), null);
  assert.strictEqual(await peers(opts(url)), null);
});

// D-039: dark unless configured. If this regresses, presence starts talking to a server nobody set.
test('unconfigured opens no socket at all', async () => {
  const boom = () => { throw new Error('fetch must not be called when presence is unconfigured'); };
  for (const settings of [undefined, {}, { url: 'http://pi:8787' }, { token: 'abc' }]) {
    assert.strictEqual(await heartbeat({ state: 'idle' }, { settings, cwd: '.', exec, fetch: boom }), null);
    assert.strictEqual(await peers({ settings, cwd: '.', exec, fetch: boom }), null);
  }
});

test('configured but no git remote also stays dark', async () => {
  const boom = () => { throw new Error('fetch must not be called without a project identity'); };
  const noRemote = () => { throw new Error('fatal: No such remote'); };
  const cfg = { settings: { url: 'http://pi:8787', token: 'abc' }, cwd: '.', exec: noRemote, fetch: boom };
  assert.strictEqual(await heartbeat({ state: 'running', step: 'P10-S04' }, cfg), null);
  assert.strictEqual(await peers(cfg), null);
});

// P30-S01: no cwd means no identity — never the process's own folder (Orca's worker runs in its
// install folder, which would report the wrong project). exec is the full-identity stub, so only
// the missing cwd can make this stay dark.
test('configured with a remote but no cwd stays dark', async () => {
  const boom = () => { throw new Error('fetch must not be called without a cwd'); };
  const asked = [];
  const spy = (cmd, args, o) => { asked.push(o.cwd); return exec(cmd, args); };
  const cfg = { settings: { url: 'http://pi:8787', token: 'abc' }, exec: spy, fetch: boom };
  assert.strictEqual(await heartbeat({ state: 'idle' }, cfg), null);
  assert.strictEqual(await peers(cfg), null);
  assert.deepStrictEqual(asked, [], 'git is never run without a cwd');
});

test('a 200 with garbage instead of {peers:[...]} is null, not a throw', async () => {
  const { server, url } = await serve((_rq, rs) =>
    rs.writeHead(200, { 'content-type': 'application/json' }).end('not json at all'));
  try { assert.strictEqual(await peers(opts(url)), null); } finally { server.close(); }
});

// ---- The cadence loop (P10-S05) ----
// A fake clock + a recording client: no sockets, no real timers. `calls` is every request the loop
// would have made, so "no presence call on any code path" is an assertion, not a hope.
function loop(extra = {}) {
  const calls = [];
  const timers = [];
  const client = {
    heartbeat: (body) => { calls.push({ fn: 'heartbeat', ...body }); return Promise.resolve(true); },
    peers: () => { calls.push({ fn: 'peers' }); return Promise.resolve([]); },
    reportUsage: (snap) => { calls.push({ fn: 'usage', ...snap }); return Promise.resolve(true); },
  };
  const l = startPresence({
    settings: { url: 'http://pi:8787', token: 'abc', name: 'Tyler' }, cwd: '.', exec, client,
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { t.live = false; },
    ...extra,
  });
  return { l, calls, timers, live: () => timers.filter((t) => t.live) };
}

test('the cadence follows D-043: 60s running, 300s idle-visible, no timer when hidden', () => {
  const { l, calls, live } = loop();
  l.update({ visible: true, state: 'idle', step: null });
  assert.deepStrictEqual(live().map((t) => t.ms), [IDLE_MS]);
  assert.deepStrictEqual(calls.map((c) => c.fn), ['heartbeat', 'peers'], 'a transition reports now, not one interval late');
  assert.deepStrictEqual([calls[0].state, calls[0].step], ['idle', null]);

  l.update({ visible: true, state: 'running', step: 'P10-S05' });
  assert.deepStrictEqual(live().map((t) => t.ms), [RUNNING_MS], 'the idle timer was cleared, not left running');
  assert.deepStrictEqual([calls[2].state, calls[2].step], ['running', 'P10-S05']);

  l.update({ visible: true, state: 'running', step: 'P10-S05' });
  assert.strictEqual(calls.length, 4, 'an unchanged state does not re-arm or re-send');
  l.update({ visible: true, state: 'running', step: 'P10-S06' });
  assert.strictEqual(calls[4].step, 'P10-S06', 'a new step heartbeats immediately at the same cadence');

  // A-P10-09: a step that stops to ask something is no longer a live run — it drops to the idle
  // cadence and says so on the very next beat, not five minutes later.
  l.update({ visible: true, state: 'waiting', step: 'P10-S06' });
  assert.deepStrictEqual(live().map((t) => t.ms), [IDLE_MS], 'waiting spends nothing — idle cadence');
  assert.deepStrictEqual([calls[6].state, calls[6].step], ['waiting', 'P10-S06']);

  l.update({ visible: false, state: 'running', step: 'P10-S06' });
  assert.deepStrictEqual(live(), [], 'hiding the panel stops every timer');
  l.stop();
  assert.deepStrictEqual(live(), []);
});

test('unconfigured presence opens no timer and makes no call on any path (D-039)', () => {
  const noRemote = () => { throw new Error('fatal: No such remote'); };
  for (const extra of [{ settings: { url: '', token: '' } }, { exec: noRemote }]) {
    const { l, calls, live } = loop(extra);
    for (const state of ['idle', 'running']) l.update({ visible: true, state, step: 'P10-S05' });
    assert.deepStrictEqual(live(), [], 'no timer');
    assert.deepStrictEqual(calls, [], 'no request');
  }
});

test('a presence client that always rejects never reaches the caller', async () => {
  const reject = () => Promise.reject(new Error('server on fire'));
  const { l, live } = loop({ client: { heartbeat: reject, peers: reject, reportUsage: reject },
    onPeers: () => { throw new Error('onPeers must not run on a failed poll'); } });
  l.setUsage({ session: 42, week: 17, threshold: 90, checked: 1 });
  assert.doesNotThrow(() => l.update({ visible: true, state: 'running', step: 'P10-S05' }));
  assert.strictEqual(live().length, 1, 'a rejecting server does not kill the cadence');
  await new Promise(setImmediate); // let the rejections settle — an unhandled one fails the run
  l.stop();
});

// P12-S05 / D-053. The whole point of the cadence answer: usage rides the tick that already exists.
test('usage rides the tick, and a new reading alone never re-arms the interval', () => {
  const { l, calls, live, timers } = loop();
  l.update({ visible: true, state: 'running', step: 'P12-S05' });
  assert.deepStrictEqual(calls.map((c) => c.fn), ['heartbeat', 'peers'], 'no reading yet, no usage call');

  l.setUsage({ session: 42, week: 17, threshold: 90, checked: 1 });
  assert.strictEqual(calls.length, 2, 'setUsage does not fire a request of its own');
  assert.strictEqual(timers.length, 1, 'and it does not create a timer');
  assert.deepStrictEqual(live().map((t) => t.ms), [RUNNING_MS], 'the armed interval is untouched');

  live()[0].fn();                                   // the next already-scheduled tick
  assert.deepStrictEqual(calls.slice(2).map((c) => c.fn), ['heartbeat', 'peers', 'usage']);
  assert.strictEqual(calls[4].session, 42);

  // A fresh reading every poll must never touch the timer — that is the thrash D-053 forbids.
  for (const session of [43, 44, 45]) l.setUsage({ session, week: 17, threshold: 90, checked: 1 });
  assert.strictEqual(timers.length, 1, 'still exactly one timer ever created');
  live()[0].fn();
  assert.strictEqual(calls[calls.length - 1].session, 45, 'the tick carries the newest reading');
  l.stop();
});

test('reportUsage posts the §Account usage body, and elapsed ms — never a timestamp', async () => {
  let seen = null;
  const { server, url } = await serve((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { seen = { url: rq.url, body: JSON.parse(body) }; rs.writeHead(204).end(); });
  });
  try {
    const snap = { session: 42, week: null, threshold: 90, checked: Date.now() - 5000 };
    assert.strictEqual(await reportUsage(snap, opts(url)), true);
    assert.strictEqual(seen.url, '/usage');
    assert.strictEqual(seen.body.user, 'Tyler');
    assert.deepStrictEqual([seen.body.session, seen.body.week, seen.body.threshold], [42, null, 90]);
    assert.ok(seen.body.checkedAgeMs >= 5000 && seen.body.checkedAgeMs < 10000,
      `elapsed ms, not an epoch: ${seen.body.checkedAgeMs}`);

    // Never read anything → no socket at all, so no row is ever created for a window with no meter.
    seen = null;
    assert.strictEqual(await reportUsage({ session: null, week: null, threshold: 90 }, opts(url)), null);
    assert.strictEqual(await reportUsage(null, opts(url)), null);
    assert.strictEqual(seen, null, 'nothing was sent');

    // Unconfigured stays dark here too (D-039), and a never-checked reading sends a null age.
    assert.strictEqual(await reportUsage(snap, opts('', { settings: { url: '', token: '' } })), null);
    assert.strictEqual(await reportUsage({ session: 1, week: null, checked: null }, opts(url)), true);
    assert.strictEqual(seen.body.checkedAgeMs, null);
  } finally { server.close(); }
});

// The architectural rule of P10-S05, locked: the heartbeat rides extension.js's runner EVENTS, so
// the runner's own step path gains no presence call and cannot be delayed by one (D-038).
// P19-S04 narrowed the pattern from the bare word to the import and the call: the runner must now
// NAME the planRunner.presenceName setting in a stop reason (D-087), and a rule that a file may not
// mention a setting is not the rule D-038 locked. It cannot require the module, so it cannot call it.
test('runner.js contains no presence call', () => {
  const src = fs.readFileSync(require.resolve('../src/runner.js'), 'utf8');
  assert.ok(!/require\(['"][^'"]*presence/i.test(src), 'the runner may not import presence at all');
  assert.ok(!/\bpresence\w*\s*\.\s*\w+\s*\(/i.test(src), 'nor call one through any other handle');
});

// ---- P20-S02: the two optional fields, client side ----
// Both are OPTIONAL forever (§Presence, D-089): an unlaned project must beat exactly the body it
// beats today, and absent must stay ABSENT — a `lane: null` key asserts "no lane" where the truth
// is "this client never said", which is the one thing D-090 forbids.
test('the beat carries lane and claim when laned, and neither key at all without a lane', async () => {
  const bodies = [];
  const { server, url } = await serve((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { bodies.push(JSON.parse(body)); rs.writeHead(204).end(); });
  });
  const laned = opts(url, { settings: { url, token: 'sekret', name: 'reno' } });
  try {
    await heartbeat({ state: 'running', step: 'P20-S02', lane: 'reno', claim: 'P20-S02' }, laned);
    assert.deepStrictEqual([bodies[0].lane, bodies[0].claim], ['reno', 'P20-S02']);
    assert.strictEqual(bodies[0].user, 'reno', 'one identity (D-079): the lane IS the reported user');

    await heartbeat({ state: 'running', step: 'P20-S02', lane: 'reno' }, laned);
    assert.strictEqual(bodies[1].lane, 'reno');
    assert.ok(!('claim' in bodies[1]), 'a lane holding nothing says nothing about a claim');

    await heartbeat({ state: 'running', step: 'P20-S02', lane: '', claim: null }, opts(url));
    assert.deepStrictEqual(Object.keys(bodies[2]).sort(), ['project', 'state', 'step', 'ts', 'user'],
      'no lane → today\'s body exactly; claims are inert without one (D-084), so neither key ships');
  } finally { server.close(); }
});

// P28-S11 (§Lane count): the combined count rides the beat only when known and within the server's 60.
test('the beat carries plan when known, and no plan key at all when not (or when over 60)', async () => {
  const bodies = [];
  const { server, url } = await serve((rq, rs) => {
    let body = '';
    rq.on('data', (c) => { body += c; });
    rq.on('end', () => { bodies.push(JSON.parse(body)); rs.writeHead(204).end(); });
  });
  try {
    await heartbeat({ state: 'running', step: 'P05-S50', lane: 'reno', plan: 'PLAN-05: 49/90 across all lanes' },
      opts(url, { settings: { url, token: 'sekret', name: 'reno' } }));
    assert.strictEqual(bodies[0].plan, 'PLAN-05: 49/90 across all lanes');
    await heartbeat({ state: 'idle', plan: null }, opts(url));
    assert.ok(!('plan' in bodies[1]), 'unknown → absent (D-090)');
    await heartbeat({ state: 'idle', plan: 'X'.repeat(61) }, opts(url));
    assert.ok(!('plan' in bodies[2]), 'over 60 would 400 the whole beat — drop the field, keep the row');
  } finally { server.close(); }
});

test('a plan count rides the next tick without re-keying the cadence', () => {
  const { l, calls, live } = loop();
  const beat = (plan) => l.update({ visible: true, state: 'running', step: 'P05-S50', lane: 'tyler', plan });
  beat(null);
  assert.ok(!('plan' in calls[0]));
  beat('PLAN-05: 49/90 across all lanes');
  assert.strictEqual(calls.length, 2, 'a count change alone does not re-arm or re-send');
  live()[0].fn();
  assert.strictEqual(calls[2].plan, 'PLAN-05: 49/90 across all lanes');
});

test('only a TAKEN claim is beaten as ours', () => {
  assert.strictEqual(claimStep({ step: 'P20-S02', verdict: 'taken' }), 'P20-S02');
  assert.strictEqual(claimStep({ step: 'P20-S02', verdict: 'held' }), null, 'that one is the other driver\'s');
  assert.strictEqual(claimStep({ step: 'P20-S02', verdict: 'unreachable' }), null,
    'the fail-open runs the step UNCLAIMED (INV-7) — never paint a lock git does not have');
  assert.strictEqual(claimStep(null), null);
  assert.strictEqual(claimStep(), null);
});

test('a claim change re-keys the cadence; an unchanged one does not', () => {
  const { l, calls } = loop();
  const beat = (claim) => l.update({ visible: true, state: 'running', step: 'P20-S02', lane: 'tyler', claim });
  beat('P20-S02');
  assert.deepStrictEqual([calls[0].lane, calls[0].claim], ['tyler', 'P20-S02']);
  beat('P20-S02');
  assert.strictEqual(calls.length, 2, 'an unchanged claim does not re-arm or re-send');
  beat(null);
  assert.strictEqual(calls.length, 4, 'releasing it is a real transition — reported now, not 5m late');
  assert.strictEqual(calls[2].claim, null);
});

// ---- The handoff signal (P20-S03) ----
// Everything below is about what the signal REFUSES to say. The failure that matters is not a
// missed notification, it is a false one: "your step is free" is acted on by a human.
test('handoffOpen speaks only about a runnable step that is provably free', () => {
  const open = (o = {}) => handoffOpen({
    cwd: '.', lane: 'tyler', refused: 'P20-S03', pointer: () => 'P20-S04', free: () => true, ...o,
  });
  assert.strictEqual(open(), 'P20-S04',
    'the pointer moved on — the step free NOW is the one to name, not the one refused then');
  assert.strictEqual(open({ refused: null }), null, 'nobody was refused, so nobody is waiting');
  assert.strictEqual(open({ lane: '' }), null, 'no lane, no claims, no check (INV-5, D-084)');
  assert.strictEqual(open({ free: () => null }), null, 'a claim read that FAILED is not a free step');
  assert.strictEqual(open({ free: () => false }), null, 'still held');
  for (const p of [null, 'none', 'WAIT P20-S04 (lane reno)', 'PLAN COMPLETE — run the master-plan skill'])
    assert.strictEqual(open({ pointer: () => p }), null, `${p} is not a runnable step`);
});

test('handoffOpen checks the bare step id of a titled pointer (P28-S01, §Claim scope)', () => {
  const asked = [];
  const got = handoffOpen({ cwd: '.', lane: 'tyler', refused: 'P05-S70',
    pointer: () => 'P05-S71 — Pick the model', free: (cwd, step) => { asked.push(step); return true; } });
  assert.deepStrictEqual(asked, ['P05-S71'], 'the ref is the bare id, never the title');
  assert.strictEqual(got, 'P05-S71 — Pick the model', 'the human still reads the titled pointer');
});

test('claimFree is three-valued: an unreadable remote is not a free step', () => {
  assert.strictEqual(claimFree('.', 'P20-S04', { exec: () => '' }), true);
  assert.strictEqual(claimFree('.', 'P20-S04', { exec: () => 'sha\trefs/claims/P20-S04\n' }), false);
  assert.strictEqual(claimFree('.', 'P20-S04', { exec: () => { throw new Error('offline'); } }), null);
});

test('the idle tick tells a refused driver ONCE, and says nothing before the refusal', () => {
  const seen = [], reads = [];
  const { l, timers } = loop({
    onHandoff: (s) => seen.push(s),
    handoff: { pointer: (cwd, lane) => { reads.push(lane); return 'P20-S04'; }, free: () => true },
  });
  const fire = () => timers.filter((t) => t.live).forEach((t) => t.fn());
  l.update({ visible: true, state: 'idle', step: null, lane: 'tyler' });
  fire();
  assert.deepStrictEqual([seen, reads], [[], []], 'nobody refused → the pointer is not even read');
  l.setRefused('P20-S04');
  fire();
  assert.deepStrictEqual(seen, ['P20-S04'], 'the step opened — say so, on the tick that already runs');
  fire();
  assert.deepStrictEqual(seen, ['P20-S04'], 'a second tick on the same transition says nothing');
});

test('with no lane configured the handoff check never runs at all (INV-5, D-084)', () => {
  const boom = () => { throw new Error('an unlaned project must pay nothing for claims'); };
  const { l, timers } = loop({ onHandoff: boom, handoff: { pointer: boom, free: boom } });
  l.update({ visible: true, state: 'idle', step: null }); // no lane
  l.setRefused('P20-S04');
  assert.doesNotThrow(() => timers.filter((t) => t.live).forEach((t) => t.fn()));
});

// doc 05 §4.3: being told is the feature. Starting the step is not — an idle window may not begin
// working on its own, so the notification path can reach the runner through nothing at all.
test('nothing auto-starts: presence.js never reaches the runner, and onHandoff only notifies', () => {
  const src = fs.readFileSync(require.resolve('../src/presence.js'), 'utf8');
  assert.ok(!/require\(['"][^'"]*runner/i.test(src), 'presence may not import the runner');
  assert.ok(!/\brunner\w*\s*\.\s*\w+\s*\(/i.test(src), 'nor call one through any other handle');
  assert.match(fs.readFileSync(require.resolve('../src/extension.js'), 'utf8'),
    /onHandoff: \(step\) => notify\(/, 'the host wires the signal to a notification and nothing else');
});

// doc 05 §3.2, enforcement point 2. `null` survives JSON.stringify intact, which is the only reason
// the renderer still gets three values. One `peers || []` on that hop turns unknown into alone
// silently — one character, and the panel starts asserting the one thing it cannot know.
test('the host→webview hop keeps peers three-valued: no `peers || []` anywhere in src/', () => {
  const root = path.join(__dirname, '..', 'src');
  for (const f of fs.readdirSync(root, { recursive: true })) {
    if (!String(f).endsWith('.js')) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(root, String(f)), 'utf8'), /peers\s*\|\|\s*\[\]/,
      `${f} collapses "unknown" into "alone"`);
  }
  assert.match(fs.readFileSync(path.join(root, 'extension.js'), 'utf8'),
    /post\(\{ kind: 'presence', peers \}\)/, 'the host posts the raw, unmassaged peers value');
});

test('the display name follows the §Presence precedence and the timeout obeys the contract', () => {
  assert.strictEqual(displayName('Tyler', '.', exec), 'Tyler', 'the setting wins');
  assert.strictEqual(displayName('', '.', exec), 'Tyler', 'else git config user.name');
  assert.strictEqual(displayName('', '.', () => '  \n'), 'someone', 'else "someone"');
  assert.strictEqual(displayName('', '.', () => { throw new Error('no git'); }), 'someone');
  assert.ok(TIMEOUT_MS <= 5000, '§Presence caps every request at 5s');
});
