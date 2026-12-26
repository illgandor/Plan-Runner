// P23-S04 (F-05): PLAN-21 is entirely checker-side and this repo has no Python test harness, so its
// four parallel-lane FAIL rules (research 07 §4.1, F-a..F-d) were proven only by `--selftest`, whose
// row count is corpus-driven and cwd-dependent — a changed N is NOT a regression (PROGRESS.md Facts).
// So this asserts the rule NAMES, never a count.
//
// It reads the TRACKED vendored checker: that copy is the one that ships in the .vsix and the one CI
// runs. planning/tools/plan_check.py is gitignored, so asserting against it would prove nothing in a
// clean clone. A-P14-01: five copies must stay byte-identical, so pinning one pins all five.
//
// The names are sliced out of lane_rules()'s own body, not matched anywhere in the file — the
// --selftest table at the bottom names all four too, and matching that would let the rules be
// deleted while the test stayed green.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const CHECKER = path.join(
  __dirname, '..', 'resources', 'skills', 'master-plan', 'scripts', 'plan_check.py'
);

// F-a..F-d, in the order lane_rules() emits them.
const LANE_RULES = [
  'lane footprints are disjoint',              // F-a — two lanes touching one file
  "pointer lane is on the board's roster line", // F-b — a lane nobody declared
  'one step, one lane',                        // F-c — both drivers on one step
  'WAIT names a step in the plan',             // F-d — a lane that can never unblock
];

/** lane_rules()'s body: from its `def` to the next top-level `def`. */
function laneRulesBody(src) {
  const start = src.indexOf('def lane_rules(');
  assert.notStrictEqual(start, -1, 'lane_rules() is gone from the shipped checker');
  const end = src.indexOf('\ndef ', start + 1);
  return src.slice(start, end === -1 ? undefined : end);
}

test('the shipped checker still carries all four parallel-lane FAIL rules', () => {
  const body = laneRulesBody(fs.readFileSync(CHECKER, 'utf8'));
  for (const name of LANE_RULES) {
    assert.ok(body.includes(name), `lane_rules() no longer emits the FAIL "${name}"`);
  }
});

// P24-S06 (D-108): the three adaptive-effort tag FAILs, sliced out of tag_rules()'s body for the
// same reason as above — and its TIERS/EFFORTS must equal the runner's, or a plan the checker
// passes is one the runner silently runs untagged (Python/JS drift).
const TAG_RULES = ['adaptive tag value is known', 'adaptive tags come in pairs', 'adaptive plan tags every step'];

test('the shipped checker carries the three adaptive-tag FAILs, on the runner\'s own lists', () => {
  const src = fs.readFileSync(CHECKER, 'utf8');
  const start = src.indexOf('def tag_rules(');
  assert.notStrictEqual(start, -1, 'tag_rules() is gone from the shipped checker');
  const body = src.slice(start, src.indexOf('\ndef ', start + 1));
  for (const name of TAG_RULES) assert.ok(body.includes(name), `tag_rules() no longer emits "${name}"`);
  const { TIERS, EFFORTS } = require('../src/adaptive');
  const list = (name) => JSON.parse((new RegExp(`^${name} = (\\[.*\\])\\r?$`, 'm').exec(src) || [])[1] || 'null');
  assert.deepStrictEqual(list('TIERS'), TIERS);
  assert.deepStrictEqual(list('EFFORTS'), EFFORTS);
});

// P28-S08 (D-129, CONTRACTS §Lane ids): a parallel lane mints `A-P05-T01` and `### S0136-T`; the
// checker takes both forms, and WARNs a tagged id off a parallel roster or two lanes on one initial.
// Run against the smoke fixture (scripts/adaptive-smoke.js), with its PROGRESS.md rewritten per case.
test('the shipped checker accepts lane-tagged ids only where §Lane ids says', () => {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const { make } = require('../scripts/adaptive-smoke');
  const dir = make(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-laneid-')), 'fixture'));
  const prog = path.join(dir, 'PROGRESS.md');
  const solo = fs.readFileSync(prog, 'utf8');
  const check = (roster, tagged = true) => {
    let t = solo;
    if (roster) t = t.replace('## Board — PLAN-01 (active)\n', `$&Drivers: ${roster}\n`);
    if (tagged) {
      t = t.replace('## Amendments — active plan\n(none)',
        '## Amendments — active plan\n- A-P01-T01 (2026-12-01, affects P01-S01): a tagged amendment.')
        .replace('### S0001 ', ['### S0136-T — 2026-12-01 — a tagged session', '- Did: x.',
          '- Verified: x.', '- Decisions: none.', '- Handoff: x.', '- Next: P01-S01 — x.',
          '- Notes: none.', '### S0001 '].join('\n'));
    }
    fs.writeFileSync(prog, t);
    const r = spawnSync('python', ['planning/tools/plan_check.py'], { cwd: dir, encoding: 'utf8' });
    return { status: r.status, out: r.stdout, warns: r.stdout.split(/\r?\n/).filter((l) => l.startsWith('WARN')) };
  };
  try {
    const before = check(null, false);
    assert.match(before.out, /PASS: 0 failure\(s\), 0 warning\(s\)/, 'a solo PROGRESS.md gives today\'s result');

    const par = check('tyler · reno — parallel.');
    assert.strictEqual(par.status, 0, par.out);
    assert.deepStrictEqual(par.warns, [], 'tagged ids on a parallel roster are clean');
    assert.doesNotMatch(par.out, /amendment ID grammar/);

    const relay = check('tyler · reno — relay.');
    assert.strictEqual(relay.status, 0, relay.out);
    assert.strictEqual(relay.warns.length, 1, relay.out);
    assert.match(relay.warns[0], /lane-tagged ids only on a parallel roster +\| A-P01-T01, S0136-T — the roster is relay/);

    assert.match(check(null).warns.join('\n'), /lane-tagged ids only on a parallel roster/);

    const twins = check('tyler · tom — parallel.');
    assert.strictEqual(twins.status, 0, twins.out);
    assert.strictEqual(twins.warns.length, 1, twins.out);
    assert.match(twins.warns[0], /parallel lanes have distinct initials.*T/);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

// P33-S08 (D-167, CONTRACTS §plan_check rules): a lane's WAIT that is over, or that nobody can end,
// fails, and so does one lane's unreadable line beside a good one. Same fixture, two steps, two lanes.
const WAIT_FAILS = {
  over: 'WAIT names an unfinished step',
  own: "WAIT names another lane's step",
  circle: 'lanes do not wait on each other',
  line: '▶ NEXT STEP lane line format',
};

/** Runs the shipped checker on the two pointers. Returns its exit code, its output and its FAIL names. */
function checkLanes(t, ann, bo, { done = [], roster = 'ann · bo — relay.', board = (b) => b } = {}) {
  const { spawnSync } = require('child_process');
  const { make } = require('../scripts/adaptive-smoke');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pr-wait-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = make(path.join(tmp, 'fixture'));
  const prog = path.join(dir, 'PROGRESS.md');
  let text = fs.readFileSync(prog, 'utf8')
    .replace(/^NEXT: .*$/m, `NEXT[ann]: ${ann}\nNEXT[bo]:${bo && ' ' + bo}`)
    .replace('## Board — PLAN-01 (active)\n', `$&Drivers: ${roster}\n`);
  for (const id of done) {
    text = text.replace(new RegExp(`^(\\| ${id} .*\\| )⬜ \\| \\|$`, 'm'), '$1✅ | 2026-12-26 · abc1234 |');
  }
  fs.writeFileSync(prog, board(text));
  const r = spawnSync('python', ['planning/tools/plan_check.py'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  const fails = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('FAIL |')).map((l) => l.split('|')[1].trim());
  return { status: r.status, out: r.stdout, fails };
}
const waitFails = (r) => r.fails.filter((f) => Object.values(WAIT_FAILS).includes(f));

test('a WAIT on an unfinished step of the other lane passes', (t) => {
  const r = checkLanes(t, 'P01-S01', 'WAIT P01-S01 — then P01-S02');
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /PASS: 0 failure\(s\)/);
  const split = 'ann · bo — parallel.  Lanes: ann = S01 (tier.txt) · bo = S02 (done.txt)';
  assert.strictEqual(checkLanes(t, 'P01-S01', 'WAIT P01-S01', { roster: split }).status, 0);
});

test('a WAIT on a finished step fails, and a split step is finished only with its last part', (t) => {
  const r = checkLanes(t, 'P01-S02', 'WAIT P01-S01', { done: ['P01-S01'] });
  assert.strictEqual(r.status, 1);
  assert.deepStrictEqual(waitFails(r), [WAIT_FAILS.over], r.out);
  // With no live step the checker reads no plan; the board alone is enough.
  assert.deepStrictEqual(waitFails(checkLanes(t, 'none', 'WAIT P01-S01', { done: ['P01-S01'] })), [WAIT_FAILS.over]);

  const parts = (b) => (text) => text.replace(/^\| P01-S01 .*$/m,
    `| P01-S01a | One | M1 | ✅ | 2026-12-26 · abc1234 |\n| P01-S01b | Two | M1 | ${b} | |`);
  const wait = (glyph) => waitFails(checkLanes(t, 'P01-S01b', 'WAIT P01-S01', { board: parts(glyph) }));
  assert.deepStrictEqual(wait('⬜'), []);
  assert.deepStrictEqual(wait('👤✅'), [WAIT_FAILS.over]);
});

test('a lane that waits on its own step fails, and so do two lanes that wait on each other', (t) => {
  const roster = 'ann · bo — parallel.  Lanes: ann = S01 (tier.txt)\n· bo = S02 (done.txt)';
  const own = checkLanes(t, 'P01-S01', 'WAIT P01-S02', { roster });
  assert.strictEqual(own.status, 1);
  assert.deepStrictEqual(waitFails(own), [WAIT_FAILS.own], own.out);

  const circle = checkLanes(t, 'WAIT P01-S02', 'WAIT P01-S01');
  assert.strictEqual(circle.status, 1);
  assert.deepStrictEqual(waitFails(circle), [WAIT_FAILS.circle], circle.out);
});

test('a malformed lane line fails by itself, beside a good one', (t) => {
  for (const bad of ['', 'WAIT', 'WAIT S01', 'wait P01-S01', 'WAIT on P01-S01']) {
    const r = checkLanes(t, 'P01-S01', bad);
    assert.strictEqual(r.status, 1, bad);
    assert.deepStrictEqual(r.fails, [WAIT_FAILS.line], r.out);
  }
});

// P33-S09 (D-167, CONTRACTS §plan_check rules): an id minted on two entries fails; naming one again
// does not. Same fixture, with entries put in its log, amendments and decisions.
const ID_FAILS = ['session id is used once', 'amendment id is used once', 'decision id is used once'];
const entry = (id, title = 'a session') => [`### ${id} — 2026-12-26 — ${title}`, '- Did: x.', '- Verified: x.',
  '- Decisions: none.', '- Handoff: x.', '- Next: P01-S01 — x.', '- Notes: none.', ''].join('\n');

/** Runs the shipped checker on the fixture with those entries added. `shard` is an archived session log. */
function checkIds(t, { sessions = '', amendments = '(none)', decisions = '', shard, roster } = {}) {
  const { spawnSync } = require('child_process');
  const { make } = require('../scripts/adaptive-smoke');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pr-ids-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = make(path.join(tmp, 'fixture'));
  const prog = path.join(dir, 'PROGRESS.md');
  const put = (text, re, add) => {
    assert.match(text, re, 'the fixture moved');
    return text.replace(re, add);
  };
  let text = fs.readFileSync(prog, 'utf8');
  text = put(text, /(## Amendments — active plan\r?\n)\(none\)/, (_, h) => h + amendments);
  text = put(text, /^## Decisions.*\r?\n/m, (h) => h + decisions);
  text = put(text, /^(?=### S0001 )/m, () => sessions);
  if (roster) text = put(text, /^## Board — PLAN-01 \(active\)\r?\n/m, (h) => `${h}Drivers: ${roster}\n`);
  fs.writeFileSync(prog, text);
  if (shard) {
    fs.mkdirSync(path.join(dir, 'planning', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'planning', 'archive', 'SESSIONS-0126-0150.md'),
      `<!-- PLANDOC:ARCHIVE v1 -->\n${shard}`);
  }
  const r = spawnSync('python', ['planning/tools/plan_check.py'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  const fails = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('FAIL |')).map((l) => l.split('|')[1].trim());
  return { status: r.status, out: r.stdout, fails };
}

test('a session id on two headings fails, in one log, in two drivers\' logs, or in the archive', (t) => {
  const twice = checkIds(t, { sessions: entry('S0136') + entry('S0136', 'another session') });
  assert.strictEqual(twice.status, 1);
  assert.deepStrictEqual(twice.fails, [ID_FAILS[0]], twice.out);
  assert.match(twice.out, /S0136 on line \d+ is already on line \d+/);

  const perDriver = checkIds(t, { sessions: `${entry('S0136')}\n## Session log — bo\n${entry('S0136')}` });
  assert.ok(perDriver.fails.includes(ID_FAILS[0]), perDriver.out);

  const rotated = checkIds(t, { sessions: entry('S0136'), shard: entry('S0136', 'the other lane') });
  assert.deepStrictEqual(rotated.fails, [ID_FAILS[0]], rotated.out);
  assert.match(rotated.out, /already in SESSIONS-0126-0150\.md/);
});

test('an amendment id minted twice fails', (t) => {
  const r = checkIds(t, { amendments: '- A-P01-01 (2026-12-26, affects P01-S01): one.\n'
    + '- A-P01-02 (2026-12-26, affects P01-S01): two.\n- A-P01-01 (2026-12-26, affects P01-S02): three.' });
  assert.strictEqual(r.status, 1);
  assert.deepStrictEqual(r.fails, [ID_FAILS[1]], r.out);
});

test('a decision id minted twice fails', (t) => {
  const r = checkIds(t, { decisions: '- D-077 (2026-12-26): one.\n- D-077 (2026-12-26): another.\n' });
  assert.strictEqual(r.status, 1);
  assert.deepStrictEqual(r.fails, [ID_FAILS[2]], r.out);
});

test('naming an id again is not a second use', (t) => {
  const r = checkIds(t, {
    sessions: entry('S0136', 'after S0135, with A-P01-01 and D-077'),
    amendments: '- A-P01-01 (2026-12-26, affects P01-S01): see D-077 and S0136.\n  A-P01-01 also moves a file.\n'
      + '- A-P01-02 (2026-12-26, affects P01-S02): narrows A-P01-01.\n(A-P01-01 closes with PLAN-01.)',
    decisions: '- D-077 (2026-12-26): a ruling.\n- D-078 (2026-12-26): retires D-077.\n(D-077 is the id A-P01-01 names.)\n',
    shard: `${entry('S0135', 'before S0136')}- A-P01-01 (2026-12-26, affects P01-S01): copied at a park.\n`,
  });
  assert.strictEqual(r.status, 0, r.out);
  assert.deepStrictEqual(r.fails, []);
});

test('two lanes\' tagged ids with one number are two ids, and one lane\'s own repeat fails', (t) => {
  const roster = 'tyler · reno — parallel.';
  const amend = (id) => `- ${id} (2026-12-26, affects P01-S01): x.`;
  const good = checkIds(t, { roster, sessions: entry('S0136-T') + entry('S0136-R'),
    amendments: `${amend('A-P01-T01')}\n${amend('A-P01-R01')}` });
  assert.strictEqual(good.status, 0, good.out);
  const bad = checkIds(t, { roster, sessions: entry('S0136-T') + entry('S0136-T'),
    amendments: `${amend('A-P01-T01')}\n${amend('A-P01-T01')}` });
  assert.deepStrictEqual(bad.fails, ID_FAILS.slice(0, 2), bad.out);
});
