// P30-S10: orca/lib/router.js — every panel message and every command has an Orca handler.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createProjects } = require('../orca/lib/projects.js');
const { createRouter, refreshSkills } = require('../orca/lib/router.js');
const { fakeOrca } = require('./helpers/fake-orca.js');

const ROOT = path.join(__dirname, '..');
const A = 'C:\\work\\alpha', PLAIN = 'C:\\work\\notes';

// Every `case '…'` inside extension.js onMessage — the behaviour Orca must match.
function extensionCases() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'extension.js'), 'utf8');
  const body = src.slice(src.indexOf('async function onMessage'), src.indexOf('// ---- Webview view provider'));
  return [...body.matchAll(/case '([^']+)'/g)].map((x) => x[1]);
}

async function rig({ enabled = false } = {}) {
  const calls = [], posts = [], registered = {}, requests = {}, chats = [], started = [];
  const orca = {
    host: { call: async (m, params) => {
      calls.push([m, params]);
      if (m === 'workspace.list') return { workspaces: [{ id: 'w-a', path: A }, { id: 'w-n', path: PLAIN }] };
      return { ok: true };
    } },
    // settings.js (S15) goes through Orca's worker helpers; the rig logs writes like host calls.
    settings: { get: async () => ({ finalizeQuietSeconds: 30 }), onDidChange() {},
      set: async (key, value) => { calls.push(['settings.set', { key, value }]); } },
    events: { on: (ev, fn) => { handlers[ev] = fn; return { dispose() {} }; } },
    commands: { register: (id, fn) => { registered[id] = fn; return { dispose() {} }; } },
    panels: { handle: (name, fn) => { requests[name] = fn; } },
  };
  const handlers = {};
  const meter = Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({ session: 5 }) });
  const projects = createProjects({
    orca, post: (item) => posts.push(item),
    isMasterPlan: (p) => p === A, readPointer: () => 'P01-S01 — x', usageFor: () => meter,
    makeRunner: (project) => Object.assign(new EventEmitter(), { project, running: false,
      start() { started.push(project.path); } }),
    makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }), log: () => {},
  });
  const provider = { chat: (a) => chats.push(a), interrupt() {}, stop() {} };
  const router = createRouter({
    orca, projects, post: (item) => posts.push(item), version: '9.9.9', log: () => {},
    isMasterPlan: (p) => p === A, readPointer: () => 'P01-S01 — x',
    engine: { ...require('../src/engine.js'), provider: () => provider },
    session: { resolvePermission() {}, resolveDialog() {}, mcpStatus: () => ({}) },
    skills: { install: () => [{ name: 'next-step', action: 'updated' }] },
    findCodex: () => null, answerAsk: async () => {}, laneRefresher: () => async () => null,
  });
  router.register();
  await projects.attach();
  await handlers['workspace.changed']({ context: { workspaceId: 'w-a' } });
  if (enabled) projects.setEnabled(A, true);
  posts.length = 0; calls.length = 0;
  return { projects, router, calls, posts, registered, requests, chats, started };
}

test('every onMessage case in extension.js has a router entry (22), and nothing extra', async () => {
  const cases = extensionCases();
  assert.strictEqual(cases.length, 22, `extension.js onMessage has ${cases.length} cases`);
  const { router } = await rig();
  assert.deepStrictEqual(Object.keys(router.handlers).sort(), [...cases].sort());
});

test('all 6 manifest commands are registered: VS Code\'s 5 + the Orca-only Reload Panel', async () => {
  const { registered } = await rig();
  const vs = require('../package.json').contributes.commands.map((c) => c.command);
  const orcaCmds = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca', 'orca-plugin.json'), 'utf8'))
    .contributes.commands;
  const orcaIds = orcaCmds.map((c) => c.id);
  assert.strictEqual(vs.length, 5);
  assert.strictEqual(orcaIds.length, 6);
  const all = [...vs, 'planRunner.reloadPanel'].sort();
  assert.deepStrictEqual(Object.keys(registered).sort(), all);
  assert.deepStrictEqual([...orcaIds].sort(), all);
  assert.strictEqual(orcaCmds.find((c) => c.id === 'planRunner.reloadPanel').title, 'Plan Runner: Reload Panel');
});

test('Reload Panel posts __reload straight to the page, never into the replay', async () => {
  const sent = [], kept = [];
  const r = await rig();
  const orca = { commands: { register: (id, fn) => { r.registered[id] = fn; } }, panels: { handle() {} } };
  createRouter({ orca, projects: r.projects, post: (x) => kept.push(x), send: (x) => sent.push(x), log: () => {} })
    .register();
  await r.registered['planRunner.reloadPanel']();
  assert.deepStrictEqual(sent, [{ kind: '__reload' }]);
  assert.deepStrictEqual(kept, []);
});

test('the panel reloads on Ctrl+R and F5, and on no other key', () => {
  const keys = {};
  let reloads = 0, prevented = 0;
  const ctx = {
    window: { innerWidth: 0, innerHeight: 0, addEventListener() {}, dispatchEvent() {} },
    document: { addEventListener: (ev, fn) => { keys[ev] = fn; } },
    location: { reload: () => { reloads++; } },
    orca: { plugin: { request: () => Promise.resolve({ ok: true }), on() {} } },
    setInterval() {}, MessageEvent: class {}, TextEncoder,
  };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(ROOT, 'orca', 'panel', 'host-shim.js'), 'utf8'), ctx);
  const press = (key, mods = {}) => keys.keydown({ key, ctrlKey: false, altKey: false, shiftKey: false, ...mods,
    preventDefault: () => { prevented++; } });
  press('r', { ctrlKey: true });
  press('R', { ctrlKey: true });
  press('F5');
  assert.strictEqual(reloads, 3);
  assert.strictEqual(prevented, 3);
  press('r');
  press('c', { ctrlKey: true });
  press('r', { ctrlKey: true, altKey: true });
  assert.strictEqual(reloads, 3, 'only Ctrl+R and F5 reload');
});

test('no editor.open call ever passes an absolute path', async () => {
  const r = await rig();
  for (const p of [`${A}\\src\\x.js`, 'C:/work/alpha/src/y.js', 'src/z.js', 'src\\w.js', 'C:\\elsewhere\\q.js', '/etc/passwd'])
    await r.router.route(A, { type: 'openFile', path: p });
  const opens = r.calls.filter(([m]) => m === 'editor.open').map(([, prm]) => prm);
  assert.deepStrictEqual(opens.map((o) => o.path), ['src/x.js', 'src/y.js', 'src/z.js', 'src/w.js']);
  for (const o of opens) {
    assert.ok(!path.isAbsolute(o.path) && !/^[A-Za-z]:/.test(o.path) && !o.path.startsWith('/'), o.path);
    assert.strictEqual(o.workspaceId, 'w-a');
  }
  assert.strictEqual(r.posts.filter((x) => x.kind === 'info' && /inside this workspace/.test(x.text)).length, 2);
});

test('start: Off asks with a form, a plain folder is told why, On starts the runner', async () => {
  let r = await rig();
  await r.router.route(A, { type: 'start' });
  assert.deepStrictEqual(r.posts, [{ kind: 'form', form: 'turnOnAndStart', text: 'Plan Runner is Off for this workspace.' }]);
  assert.deepStrictEqual(r.started, []);
  await r.router.route(PLAIN, { type: 'start' });
  assert.match(r.posts.at(-1).text, /not a master-plan project/);
  assert.ok(r.calls.some(([m]) => m === 'notifications.show'));
  r = await rig({ enabled: true });
  await r.router.route(A, { type: 'start' });
  assert.deepStrictEqual(r.started, [A]);
});

// P33-S03 (§Kept warning): both shells turn a runner `notice` into an `info` row, and a status after
// it leaves the row alone — live and on replay.
test('a runner notice is posted as an info row in both shells, and a later status keeps it', async () => {
  const r = await rig({ enabled: true });
  await r.router.route(A, { type: 'start' });
  const run = r.projects.runnerFor(A);
  run.emit('notice', { text: '⚠ trunk has 3 commits' });
  run.emit('status', { state: 'running', step: 'P01-S01', detail: 'Running P01-S01' });
  const row = { kind: 'info', text: '⚠ trunk has 3 commits' };
  assert.deepStrictEqual(r.posts.filter((x) => x.kind === 'info' && /trunk/.test(x.text)), [row]);
  const replay = require('../orca/lib/replay.js').createReplay();
  for (const x of r.posts) replay.add(x);
  assert.ok(replay.items().some((x) => x.kind === 'info' && x.text === row.text), 'still there after the status');
  const ext = fs.readFileSync(path.join(ROOT, 'src', 'extension.js'), 'utf8');
  assert.match(ext, /runner\.on\('notice', \(n\) => post\(\{ kind: 'info', text: n\.text \}\)\)/);
});

test('setSetting clamps then writes through settings.set; unknown keys write nothing', async () => {
  const r = await rig();
  await r.router.route(A, { type: 'setSetting', key: 'maxTurns', value: 5000 });
  await r.router.route(A, { type: 'setSetting', key: 'presenceToken', value: 'secret' });
  assert.deepStrictEqual(r.calls.filter(([m]) => m === 'settings.set').map(([, p]) => p), [{ key: 'maxTurns', value: 1000 }]);
  assert.strictEqual(r.posts.at(-1).kind, 'settings');
});

test('plain chat maps the Claude default to opus[1m] + high, like VS Code', async () => {
  const r = await rig();
  await r.router.route(A, { type: 'send', text: 'hi' });
  assert.deepStrictEqual(r.chats[0].options, { model: 'opus[1m]', effort: 'high', permissionMode: 'auto' });
  assert.strictEqual(r.chats[0].id, A);
});

test('MCP: open is shown read-only in the popover (S16), add runs in an Orca terminal in the workspace', async () => {
  const r = await rig();
  await r.router.route(A, { type: 'mcpAction', action: 'open' });
  const shown = r.posts.at(-1); // this machine's ~/.claude.json, or none (CI)
  assert.ok(shown.kind === 'mcpConfig' || /\.claude\.json yet/.test(shown.text), JSON.stringify(shown).slice(0, 200));
  assert.ok(!r.calls.some(([m]) => m === 'editor.open'), 'never an editor: the file is outside every workspace');
  await r.router.route(A, { type: 'mcpAction', action: 'add' });
  await r.router.route(A, { type: 'mcpAction', action: 'remove', server: 'bad;rm' });
  assert.deepStrictEqual(r.calls.filter(([m]) => m === 'terminal.create').map(([, p]) => p),
    [{ workspaceId: 'w-a', title: 'claude mcp', command: 'claude mcp add' }]);
  assert.match(r.posts.at(-1).text, /Refusing/);
});

// P31-S05: Orca's plugin.request input is a JsonValue; an undefined field is refused as
// "input: invalid input" before the worker hears it. chat.js's Open config sends `server: undefined`.
test('MCP Open config from the real panel shim reaches the router and posts mcpConfig', async () => {
  const r = await rig();
  const isJson = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v) ||
    (typeof v === 'object' && Object.values(v).every(isJson));
  const said = [], pending = [];
  const orca = { plugin: {
    request: (name, input) => {
      input = structuredClone(input); // the frame → host hop keeps undefined keys
      if (!isJson(input)) return Promise.reject(new Error('input: invalid input'));
      if (name !== 'msg') return Promise.resolve({ ok: true });
      const p = r.router.route(A, input); pending.push(p); return p;
    },
    on() {},
  } };
  const window = { innerWidth: 0, innerHeight: 0, addEventListener() {},
    dispatchEvent: (e) => said.push(e.data) };
  const ctx = { window, orca, document: { addEventListener() {} }, setInterval() {}, structuredClone,
    MessageEvent: class { constructor(type, init) { this.data = init.data; } }, TextEncoder };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(ROOT, 'orca', 'panel', 'host-shim.js'), 'utf8'), ctx);
  window.acquireVsCodeApi().postMessage({ type: 'mcpAction', action: 'open', server: undefined }); // chat.js mcpAction
  await Promise.allSettled(pending); await new Promise((res) => setImmediate(res));
  assert.deepStrictEqual(said, [], 'the host refused the message');
  const shown = r.posts.at(-1);
  assert.ok(shown && (shown.kind === 'mcpConfig' || /\.claude\.json yet/.test(shown.text)), JSON.stringify(shown));
});

test('every case and command survives having no focused project', async () => {
  const r = await rig();
  for (const type of Object.keys(r.router.handlers)) await r.router.route(null, { type });
  await r.router.route(null, { type: 'no-such-case' });
  const breakClaim = r.registered['planRunner.breakClaim'];
  await breakClaim();
  assert.ok(r.posts.some((x) => x.kind === 'form' && x.form === 'breakClaim'));
});

// P33-S06 (research 29 §6, N2 + N3): the Starting line and the other-lanes view know whose panel
// this is. Real readers on a real PROGRESS.md; with no active plan the lane read needs no git.
test("a laned project: Starting shows its own lane's NEXT, and the other lanes leave it out", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-lane-'));
  try {
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), 'NEXT[Tyler]: P06-S24 — mine\nNEXT[Reno]: P06-S30 — his\n');
    const posts = [], handlers = {};
    const settings = { get: (k) => (k === 'presenceName' ? 'Reno' : 0), token: () => '' };
    const orca = { host: { call: async () => ({ workspaces: [{ id: 'w', path: dir }] }) },
      events: { on: (ev, fn) => { handlers[ev] = fn; } } };
    const post = (x) => posts.push(x);
    const projects = createProjects({ orca, post, settings, log() {},
      usageFor: () => Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({}) }),
      makeRunner: () => Object.assign(new EventEmitter(), { start() {} }),
      makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }) });
    const router = createRouter({ orca, projects, post, settings, log() {}, findCodex: () => null });
    await projects.attach();
    await handlers['workspace.changed']({ context: { workspaceId: 'w' } });
    projects.setEnabled(dir, true);
    await router.route(dir, { type: 'start' });
    assert.deepStrictEqual(posts.filter((x) => x.kind === 'info').map((x) => x.text), ['Starting — NEXT: P06-S30 — his']);
    await router.route(dir, { type: 'ready' });
    await new Promise((res) => setImmediate(res));
    const view = posts.filter((x) => x.kind === 'lanes');
    assert.strictEqual(view.length, 1);
    assert.deepStrictEqual(view[0].lines.map((l) => l.text), ['Tyler · no branch found']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// P33-S07 (research 29 §6, N5): an Orca update refreshes the skills once, as extension.js activate() does.
test('a version change refreshes the skills once; the same version touches nothing', async () => {
  const { storage, store } = fakeOrca();
  const forced = [];
  const skills = { install: (o) => { forced.push(o); return [{ name: 'next-step', action: 'updated' }]; } };
  assert.strictEqual(await refreshSkills({ storage, version: '0.8.0', skills }), 'Skills updated: next-step');
  assert.strictEqual(await refreshSkills({ storage, version: '0.8.0', skills }), null);
  assert.deepStrictEqual(forced, [{ force: true }]);
  assert.strictEqual(store.get('skills:version'), '0.8.0');
  await refreshSkills({ storage, version: '0.8.1', skills });
  assert.strictEqual(forced.length, 2, 'the next version installs again');
});

test('a skill whose backup failed is told, not hidden', async () => {
  const skills = { install: () => [{ name: 'next-step', action: 'updated' }, { name: 'master-plan', action: 'backup-failed' }] };
  assert.strictEqual(await refreshSkills({ storage: fakeOrca().storage, version: '0.8.0', skills }),
    'Skills updated: next-step · Skills left as-is (backup failed): master-plan');
});
