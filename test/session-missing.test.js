// P30-S01: "Claude Code not found" is one-time PER PROJECT, not per process — in Orca's one worker a
// second project must still hear it once. findClaude is stubbed before session.js loads (it
// destructures it at require time) so the test never depends on the real install.
const test = require('node:test');
const assert = require('node:assert');
const cp = require.resolve('../src/claude-path');
require.cache[cp] = { id: cp, filename: cp, loaded: true, exports: { findClaude: () => null } };
const session = require('../src/session');

test('the missing-claude notice fires once per project id', () => {
  const events = [];
  session.setSink((e) => events.push(e));
  let done = 0;
  for (const id of ['A', 'A', 'B', 'B']) {
    assert.strictEqual(session.start({ id, cwd: '/x', prompt: 'go', options: {} }, { onDone: () => done++ }), null);
  }
  const notices = events.filter((e) => e.channel === 'session:message' && /not found/.test(e.payload.msg.message));
  assert.deepStrictEqual(notices.map((e) => e.payload.id), ['A', 'B']);
  assert.strictEqual(done, 4, 'every refused start still ends');
  session.setSink(null);
});
