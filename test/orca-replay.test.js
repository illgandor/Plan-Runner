// P30-S11: orca/lib/replay.js — a reloaded panel is rebuilt exactly, including any open card.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createReplay, MAX_ENTRIES, MAX_BYTES } = require('../orca/lib/replay.js');
const { createProjects } = require('../orca/lib/projects.js');
const { createRouter } = require('../orca/lib/router.js');

const A = 'C:\\work\\alpha', B = 'C:\\work\\beta';
const msg = (type, extra = {}, id = A) => ({ channel: 'session:message', payload: { id, msg: { type, ...extra } } });
const req = (requestId, ch = 'session:permission-request', id = A) =>
  ({ channel: ch, payload: { requestId, id, toolName: 'Bash', input: { command: 'ls' } } });
const cancel = (requestId, id = A) => ({ channel: 'session:request-cancelled', payload: { requestId, id } });
const SNAP = new Set(['config', 'settings', 'usage', 'splash', 'enabled', 'status', 'presence', 'lanes']);
const LOGGED = new Set(['step-started', 'step-done', 'done', 'info', 'agentAnswer']);

// What chat.js leaves on screen for a sequence of posts: the latest of each control kind, the pause
// flag, and the transcript — consecutive deltas append into one block, a card is drawn where it
// arrives, greys out on cancel, and is removed by the page when answered ({ answer } = a click).
function render(items) {
  const snap = {}, blocks = [];
  let paused = false;
  for (const it of items) {
    if (it.answer) { const i = blocks.findIndex((b) => b.card === it.answer); if (i >= 0) blocks.splice(i, 1); continue; }
    if (it.channel === 'session:message') {
      const m = it.payload.msg, last = blocks[blocks.length - 1];
      if ((m.type === 'text-delta' || m.type === 'thinking') && last && last.type === m.type) last.text += m.text;
      else blocks.push({ ...m });
    } else if (it.channel === 'session:request-cancelled') {
      blocks.find((b) => b.card === it.payload.requestId).ended = true;
    } else if (it.channel) blocks.push({ card: it.payload.requestId, ended: false });
    else if (SNAP.has(it.kind)) snap[it.kind] = it;
    else if (it.kind === 'paused' || it.kind === 'resumed') paused = it.kind === 'paused';
    else if (LOGGED.has(it.kind)) { if (it.kind === 'done') paused = false; blocks.push(it); }
  }
  return { snap, paused, blocks };
}
const words = (s) => s.split(' ').map((w) => w + ' ');

test('a recorded event stream replays to the same rendered sequence, deltas collapsed', () => {
  const live = [
    { kind: 'config', engine: 'claude', model: '(default)' }, { kind: 'usage', session: 3 },
    { kind: 'enabled', value: true }, { kind: 'status', state: 'idle' },
    { kind: 'info', text: 'before the step — reset away' },
    { kind: 'step-started', step: 'P01-S02' }, { kind: 'status', state: 'running', step: 'P01-S02' },
    ...words('let me think about this').map((text) => msg('thinking', { text })),
    ...words('I will read the plan file and then edit the code as it asks').map((text) => msg('text-delta', { text })),
    msg('assistant-text', { text: 'I will read the plan file and then edit the code as it asks' }),
    msg('tool-use', { toolUseId: 't1', name: 'Bash', input: { command: 'ls' } }),
    req('perm-1'), { answer: 'perm-1' },
    msg('tool-result', { toolUseId: 't1', result: 'a b', isError: false }),
    req('dlg-1', 'session:dialog-request'), cancel('dlg-1'),
    { kind: 'paused', reason: 'usage 91%' }, { kind: 'resumed' },
    ...words('done now').map((text) => msg('text-delta', { text })),
    { kind: 'presence', peers: [] }, { kind: 'lanes', lanes: [] }, { kind: 'agentAnswer', text: 'yes' },
    { kind: 'step-done', from: 'P01-S02', to: 'P01-S03' }, { kind: 'done', state: 'stopped' },
    { kind: 'status', state: 'idle' }, { kind: 'usage', session: 4 },
    { kind: 'form', form: 'attach' }, { answer: 'form:attach' }, // an answered form (S16) is gone
    { kind: '__reload' }, { kind: 'mcp', servers: [] },
  ];
  const rb = createReplay();
  for (const it of live) if (it.answer) rb.answer(it.answer); else rb.add(it);
  const out = rb.items();

  const expected = render(live);
  expected.blocks.shift(); // only the pre-step info line: the log restarts at step-started
  assert.deepStrictEqual(render(out), expected);
  const deltas = (xs, t) => xs.filter((x) => x.channel && x.payload.msg && x.payload.msg.type === t).length;
  assert.strictEqual(deltas(live, 'text-delta'), 16);
  assert.strictEqual(deltas(out, 'text-delta'), 2, 'each open block replays as ONE text-delta');
  assert.strictEqual(deltas(out, 'thinking'), 1);
  assert.ok(!out.some((x) => ['form', '__reload', 'mcp'].includes(x.kind)), 'one-page answers and answered forms never replay');
  assert.ok(!out.some((x) => x.kind === 'paused'), 'a finished run replays no pause badge');
});

test('the cap keeps the newest 2,000 entries / 2 MiB behind one "(earlier output trimmed)" line', () => {
  const rb = createReplay();
  rb.add({ kind: 'status', state: 'running' });
  for (let i = 0; i < MAX_ENTRIES + 50; i++) rb.add({ kind: 'info', text: `line ${i}` });
  let out = rb.items();
  assert.deepStrictEqual(out.slice(0, 3).map((x) => x.text || x.kind), ['status', '(earlier output trimmed)', 'line 50']);
  assert.strictEqual(out.length, 1 + 1 + MAX_ENTRIES);

  const big = createReplay();
  for (let i = 0; i < 40; i++) big.add({ kind: 'info', text: `${i} `.padEnd(60 * 1024, 'x') });
  assert.ok(big.stats().bytes <= MAX_BYTES && big.stats().trimmed);
  out = big.items();
  assert.strictEqual(out[0].text, '(earlier output trimmed)');
  assert.ok(out[out.length - 1].text.startsWith('39 '));
  big.add({ kind: 'step-started', step: 'x' }); // a reset clears the trim note too
  assert.deepStrictEqual(big.items(), [{ kind: 'step-started', step: 'x' }]);
});

// projects.js + router.js together, as main.mjs wires them: router posts record into the focused
// project's buffer; `ready` replays it through the one post path.
async function rig({ open = [] } = {}) {
  const handlers = {}, posts = [], resolved = [];
  const orca = {
    host: { call: async (m) => {
      if (m === 'workspace.list') return { workspaces: [{ id: 'w-a', path: A }, { id: 'w-b', path: B }] };
      if (m === 'settings.get') return { settings: {} };
      return { ok: true };
    } },
    events: { on: (ev, fn) => { handlers[ev] = fn; } },
    commands: { register() {} },
  };
  const meter = Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({ session: 5 }) });
  const projects = createProjects({
    orca, post: (item) => posts.push(item),
    isMasterPlan: () => true, readPointer: () => 'P01-S01 — x', usageFor: () => meter,
    makeRunner: (project) => Object.assign(new EventEmitter(), { project, running: false, start() {} }),
    makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }), log: () => {},
    pendingFor: (p) => open.filter((e) => e.payload.id === p),
  });
  const router = createRouter({
    orca, projects, version: '9.9.9', log: () => {},
    post: (item) => projects.postFor(projects.focused(), item), send: (item) => posts.push(item),
    isMasterPlan: () => true, readPointer: () => 'P01-S01 — x',
    session: { resolvePermission: (r) => resolved.push(r), resolveDialog: (r) => resolved.push(r), mcpStatus: () => ({}) },
    findCodex: () => null, answerAsk: async () => {}, laneRefresher: () => async () => null,
  });
  await projects.attach();
  const focus = (id) => handlers['workspace.changed']({ context: { workspaceId: id } });
  await focus('w-a');
  posts.length = 0;
  const reload = async () => { posts.length = 0; await router.route(projects.focused(), { type: 'ready' }); return posts.slice(); };
  return { projects, router, posts, resolved, focus, reload };
}

test('a pending permission card survives a replay — last — and disappears once answered', async () => {
  const r = await rig();
  r.projects.sink(msg('text-delta', { text: 'May I ' }));
  r.projects.sink(msg('text-delta', { text: 'run ls?' }));
  r.projects.sink(req('perm-7'));
  r.projects.sink(msg('text-delta', { text: 'meanwhile a background agent talks' })); // arrives after the card
  let out = await r.reload();
  assert.deepStrictEqual(out.slice(0, 4).map((x) => x.kind), ['config', 'usage', 'splash', 'enabled']);
  assert.deepStrictEqual(out[out.length - 1], req('perm-7'), 'the open card is replayed last');
  assert.strictEqual(out.filter((x) => x.channel === 'session:permission-request').length, 1, 'never drawn twice');
  assert.strictEqual(out.find((x) => x.channel === 'session:message').payload.msg.text, 'May I run ls?');

  await r.router.route(A, { type: 'permission', requestId: 'perm-7', decision: 'allow' });
  assert.deepStrictEqual(r.resolved, [{ requestId: 'perm-7', decision: 'allow' }]);
  out = await r.reload();
  assert.ok(!out.some((x) => x.channel === 'session:permission-request'), 'answered → gone from the replay');
  assert.strictEqual(r.projects.record(A).replay.stats().pending, 0);
});

test('cards open before the buffer existed are seeded from session.pending; a reset keeps them', async () => {
  const r = await rig({ open: [req('dlg-3', 'session:dialog-request', B)] });
  r.projects.sink(msg('assistant-text', { text: 'beta works unfocused' }, B)); // B posts nothing...
  assert.deepStrictEqual(r.posts, []);
  r.projects.postFor(B, { kind: 'step-started', step: 'P02-S01' });
  await r.focus('w-b'); // ...but a focus switch replays B's own buffer
  const out = await r.reload();
  assert.ok(!out.some((x) => x.channel === 'session:message'), 'step-started reset the log');
  assert.deepStrictEqual(out.slice(-2), [{ kind: 'step-started', step: 'P02-S01' }, req('dlg-3', 'session:dialog-request', B)]);
  await r.router.route(B, { type: 'dialog', requestId: 'dlg-3', cancelled: true });
  assert.ok(!(await r.reload()).some((x) => x.channel), 'the skipped question is gone');
});

test('a cancelled card replays in place, greyed — and plain start with no run resets the log', async () => {
  const r = await rig();
  r.projects.sink(req('perm-1'));
  r.projects.sink(cancel('perm-1'));
  let out = (await r.reload()).filter((x) => x.channel);
  assert.deepStrictEqual(out, [req('perm-1'), cancel('perm-1')]);
  r.projects.setEnabled(A, true);
  await r.router.route(A, { type: 'start' });
  out = await r.reload();
  assert.ok(!out.some((x) => x.channel), 'a new run starts a new transcript');
  assert.strictEqual(out.find((x) => x.kind === 'info').text, 'Starting — NEXT: P01-S01 — x');
});
