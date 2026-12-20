// P30-S02: one tree-kill (src/kill.js) and a parallel stopAll in both engines. A fake spawn
// stands in for taskkill, so the tests prove the kills START together and the promise waits for
// every one to exit — without killing anything real. findClaude is stubbed before session.js loads
// (it destructures it at require time) so start() runs whether or not claude is installed.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const cp = require.resolve('../src/claude-path');
require.cache[cp] = { id: cp, filename: cp, loaded: true, exports: { findClaude: () => 'claude' } };
const kill = require('../src/kill');
const session = require('../src/session');
const codex = require('../src/codex');
const { defaultFetch } = require('../src/usage');

// Fake taskkill: records each spawn; the test decides when each one exits.
function fakeTaskkill() {
  const procs = [];
  kill.setSpawn((cmd, args) => { const p = new EventEmitter(); p.cmd = cmd; p.args = args; procs.push(p); return p; }, 'win32');
  return procs;
}
const tick = () => new Promise((r) => setImmediate(r));
const pids = (procs) => procs.map((p) => p.args[1]).sort();

test('killTree spawns taskkill /t /f on the pid and resolves on its exit', async () => {
  const procs = fakeTaskkill();
  let done = false;
  const pr = kill.killTree(4242).then((ok) => { done = ok; });
  assert.deepStrictEqual([procs[0].cmd, procs[0].args], ['taskkill', ['/pid', '4242', '/t', '/f']]);
  await tick();
  assert.strictEqual(done, false, 'still waiting on taskkill');
  procs[0].emit('exit', 0);
  await pr;
  assert.strictEqual(done, true);
  kill.setSpawn();
});

test('killChild falls back to child.kill when taskkill cannot run, or there is no pid', async () => {
  kill.setSpawn(() => { throw new Error('ENOENT'); }, 'win32');
  const sigs = [];
  await kill.killChild({ pid: 7, kill: (s) => sigs.push(s) });
  await kill.killChild({ kill: (s) => sigs.push(s) });
  assert.deepStrictEqual(sigs, ['SIGKILL', 'SIGKILL']);
  kill.setSpawn();
});

test('session.stopAll({ kill: true }) tree-kills every claude child at once and waits for all', async () => {
  const procs = fakeTaskkill();
  for (const [id, pid] of [['A', 101], ['B', 202]]) {
    session.sessions.set(id, { q: null, input: { close() {} }, aborted: false, child: { pid } });
  }
  let done = false;
  const pr = session.stopAll({ kill: true }).then(() => { done = true; });
  await tick();
  assert.deepStrictEqual(pids(procs), ['101', '202'], 'both kills started before either finished');
  assert.strictEqual(session.sessions.size, 0, 'every session stopped');
  procs[0].emit('exit', 0);
  await tick();
  assert.strictEqual(done, false, 'waits for the last tree');
  procs[1].emit('exit', 0);
  await pr;
  kill.setSpawn();
});

test('codex.stopAll({ kill: true }) tree-kills every live turn at once and waits for all', async () => {
  const procs = fakeTaskkill();
  for (const [id, pid] of [['A', 303], ['B', 404]]) codex.live.set(id, { child: { pid }, aborted: false });
  let done = false;
  const pr = codex.stopAll({ kill: true }).then(() => { done = true; });
  await tick();
  assert.deepStrictEqual(pids(procs), ['303', '404']);
  assert.strictEqual(codex.live.size, 0);
  procs[1].emit('exit', 0);
  await tick();
  assert.strictEqual(done, false);
  procs[0].emit('exit', 0);
  await pr;
  kill.setSpawn();
});

test('a session keeps the claude child the SDK spawns through it', async () => {
  let entry;
  session.setQuery(({ options }) => {
    // What the SDK does with the hook: hand it the command line, keep what it returns.
    options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', '0'], env: process.env });
    return (async function* () {})();
  });
  await new Promise((resolve) => { entry = session.start({ id: 'S', cwd: '.', prompt: 'go', options: {} }, { onDone: resolve }); });
  assert.ok(entry.child && entry.child.pid > 0, 'the ChildProcess is on the session entry');
  await new Promise((r) => (entry.child.exitCode !== null ? r() : entry.child.once('exit', r)));
  session.setQuery(null);
});

test('a wedged usage poll is tree-killed, not just signalled', async () => {
  const procs = fakeTaskkill();
  const child = { pid: 505, stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {} };
  const r = await defaultFetch({ timeoutMs: 5, spawnFn: () => child, claudePath: 'x' });
  assert.match(r.error, /no answer/);
  assert.deepStrictEqual(pids(procs), ['505']);
  procs[0].emit('exit', 0);
  kill.setSpawn();
});
