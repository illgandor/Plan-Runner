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
