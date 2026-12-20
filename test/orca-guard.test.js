// P30-S07: orca/lib/guard.js — no Orca entry point may let a throw or rejection escape.
const test = require('node:test');
const assert = require('node:assert');
const { guard } = require('../orca/lib/guard.js');

test('guard passes values through and keeps `this`', async () => {
  assert.strictEqual(guard((a, b) => a + b, 'sum')(2, 3), 5);
  assert.strictEqual(await guard(async () => 7, 'async')(), 7);
  const o = { v: 1, f: guard(function () { return this.v; }, 'this') };
  assert.strictEqual(o.f(), 1);
});

test('guard turns a sync throw and an async rejection into a logged { ok: false }', async () => {
  const logged = [];
  const log = (...a) => logged.push(a.join(' '));
  assert.deepStrictEqual(guard(() => { throw new Error('boom'); }, 'sync', log)(), { ok: false, error: 'boom' });
  assert.deepStrictEqual(await guard(async () => { throw new Error('late'); }, 'async', log)(),
    { ok: false, error: 'late' });
  assert.match(logged[0], /\[plan-runner\] sync failed/);
  assert.match(logged[1], /\[plan-runner\] async failed/);
});
