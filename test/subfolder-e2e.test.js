// P33-S13: two projects in one repo, and one at a repo's top, end to end. The rows live in scripts/subfolder-smoke.js:
// real git, a local bare remote, the real src/, a stub for the agent session, no network.
const test = require('node:test');
const assert = require('node:assert');
const { measure, ROWS: rows } = require('../scripts/subfolder-smoke');

test('the proof still holds its three claims: one step id twice, a dirty neighbour, two presence ids, and the control', () => {
  for (const n of ['2a', '2b', '2c', '3', '4a', '4b', '4c', '4d', '5a', '5b', '5c', '6', '7b', '8', 'top']) assert.ok(rows.some((r) => r.n === n), n);
});

for (const row of rows) {
  test(`${row.n} ${row.name}`, async () => {
    const [r] = await measure([row]);
    assert.ok(r.ok, r.error || r.saw);
  });
}
