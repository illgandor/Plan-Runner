// P33-S13: two projects in one repo, and one at a repo's top, end to end. The rows live in scripts/subfolder-smoke.js:
// real git, a local bare remote, the real src/, a stub for the agent session, no network. A row marked `open` is
// not about src/ and is left to the script.
const test = require('node:test');
const assert = require('node:assert');
const { measure, ROWS } = require('../scripts/subfolder-smoke');

const rows = ROWS.filter((r) => !r.open);

test('the proof still holds its three claims: one step id twice, a dirty neighbour, two presence ids, and the control', () => {
  for (const n of ['2a', '2b', '2c', '3', '4a', '4b', '4c', '4d', '5a', '5b', '5c', 'top']) assert.ok(rows.some((r) => r.n === n), n);
  assert.deepStrictEqual(ROWS.filter((r) => r.open).map((r) => r.n), ['6', '7b', '8']);
});

for (const row of rows) {
  test(`${row.n} ${row.name}`, async () => {
    const [r] = await measure([row]);
    assert.ok(r.ok, r.error || r.saw);
  });
}
