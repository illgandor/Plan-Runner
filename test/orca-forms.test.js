// P30-S16: orca/panel/forms.js + the router's form answers — every native dialog VS Code shows is
// asked in the panel on Orca, re-checked by the worker, and replayed until answered.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { validate } = require('../orca/panel/forms.js');
const { createProjects } = require('../orca/lib/projects.js');
const { createRouter } = require('../orca/lib/router.js');

const A = 'C:\\work\\alpha';

async function rig({ enabled = true, laned = false, name = '', holder = null } = {}) {
  const posts = [], started = [], sets = [], tokens = [], breaks = [], notes = [], lookups = [];
  const vals = { presenceName: name };
  const settings = {
    get: (k) => vals[k], token: () => '',
    set: async (k, v) => { vals[k] = v; sets.push([k, v]); },
    setToken: async (t) => { tokens.push(t); },
  };
  const orca = {
    host: { call: async (m, prm) => {
      if (m === 'workspace.list') return { workspaces: [{ id: 'w-a', path: A }] };
      if (m === 'notifications.show') notes.push(prm.body);
      return { ok: true };
    } },
    events: { on: (ev, fn) => { handlers[ev] = fn; return { dispose() {} }; } },
    commands: { register: (id, fn) => { commands[id] = fn; } },
    panels: { handle() {} },
  };
  const handlers = {}, commands = {};
  const meter = Object.assign(new EventEmitter(), { start() {}, snapshot: () => ({}) });
  const projects = createProjects({
    orca, post: (item) => posts.push(item), settings,
    isMasterPlan: () => true, readPointer: () => 'P01-S01 — x', usageFor: () => meter,
    makeRunner: (project) => Object.assign(new EventEmitter(), { project, running: false,
      start() { started.push(this.project.lane); } }),
    makePresence: () => ({ setUsage() {}, setRefused() {}, update() {}, stop() {} }), log: () => {},
  });
  const router = createRouter({
    orca, projects, settings, post: (item) => projects.postFor(projects.focused(), item), log: () => {},
    isMasterPlan: () => true, readPointer: () => 'P01-S01 — x',
    isLaned: () => laned, laneNames: () => ['tyler', 'reno'],
    claims: { holder: async (p, step) => { lookups.push(step); return holder && { step, sha: 'abc123', ...holder }; },
      breakClaim: async (p, who, sha) => { breaks.push({ ...who, sha }); return { verdict: 'taken' }; } },
    mcp: { configView: (eng) => ({ file: `~/${eng}.json`, text: '{ "mcpServers": {} }' }) },
    laneRefresher: () => async () => null,
  });
  router.register();
  await projects.attach();
  await handlers['workspace.changed']({ context: { workspaceId: 'w-a' } });
  if (enabled) projects.setEnabled(A, true);
  posts.length = 0;
  const forms = () => posts.filter((x) => x.kind === 'form');
  const replayed = () => projects.record(A).replay.items().filter((x) => x.kind === 'form').map((x) => x.form);
  return { projects, router, posts, started, sets, tokens, breaks, notes, lookups, forms, replayed,
    say: (m) => router.route(A, m), command: (id) => commands[id]() };
}

test('Break Claim cannot submit without both fields — the form validator', () => {
  assert.match(validate('breakClaim', {}), /Name the step/);
  assert.match(validate('breakClaim', { step: 'P18-S04' }), /give a reason/);
  assert.match(validate('breakClaim', { reason: 'stuck since Tuesday' }), /Name the step/);
  assert.match(validate('breakClaim', { step: '   ', reason: '  ' }), /Name the step/, 'whitespace is not a value');
  assert.strictEqual(validate('breakClaim', { step: 'P18-S04', reason: 'stuck since Tuesday' }), null);
  assert.strictEqual(validate('turnOnAndStart', {}), null, 'a form with no fields always validates');
});

test('the worker refuses a break the form would refuse, and never looks up a holder for it', async () => {
  const r = await rig({ holder: { driver: 'reno' } });
  await r.say({ type: 'form', form: 'breakClaim', step: 'P18-S04', reason: '' });
  assert.deepStrictEqual(r.forms().map((f) => f.form), ['breakClaim'], 'asked again');
  assert.match(r.forms()[0].text, /give a reason/);
  assert.deepStrictEqual(r.breaks, []);
  assert.deepStrictEqual(r.lookups, [], 'no git call for a refused form');
});

test('break claim: command → form → holder shown → confirm breaks on the shown sha, attributed', async () => {
  const r = await rig({ name: 'tyler', holder: { driver: 'reno', host: 'renobox', ts: '2026-12-20T10:00Z' } });
  await r.command('planRunner.breakClaim');
  assert.deepStrictEqual(r.replayed(), ['breakClaim'], 'the form waits in the replay until answered');
  await r.say({ type: 'form', form: 'breakClaim', step: ' P18-S04 ', reason: ' reno is away ' });
  const confirm = r.forms().find((f) => f.form === 'breakClaimConfirm');
  assert.match(confirm.text, /Held by reno on renobox since 2026-12-20T10:00Z/);
  assert.match(confirm.text, /reattributed to you \(tyler\)/);
  assert.deepStrictEqual(r.replayed(), ['breakClaimConfirm']);
  assert.deepStrictEqual(r.breaks, [], 'nothing broken before the confirm');
  await r.say({ type: 'form', form: 'breakClaimConfirm' });
  assert.strictEqual(r.breaks.length, 1);
  assert.deepStrictEqual({ ...r.breaks[0], host: undefined },
    { step: 'P18-S04', refKey: '', driver: 'tyler', reason: 'reno is away', sha: 'abc123', host: undefined });
  assert.ok(r.posts.some((x) => x.kind === 'info' && /Broke the claim on P18-S04/.test(x.text)));
  assert.deepStrictEqual(r.replayed(), []);
  await r.say({ type: 'form', form: 'breakClaimConfirm' });
  assert.strictEqual(r.breaks.length, 1, 'a second confirm with nothing pending breaks nothing');
});

test('a cancelled confirm forgets the pending break; no claim → said, no confirm', async () => {
  const r = await rig({ name: 'tyler', holder: { driver: 'reno' } });
  await r.say({ type: 'form', form: 'breakClaim', step: 'P18-S04', reason: 'x' });
  await r.say({ type: 'form', form: 'breakClaimConfirm', cancelled: true });
  await r.say({ type: 'form', form: 'breakClaimConfirm' });
  assert.deepStrictEqual(r.breaks, []);
  const none = await rig({ holder: null });
  await none.say({ type: 'form', form: 'breakClaim', step: 'P18-S04', reason: 'x' });
  assert.ok(!none.forms().some((f) => f.form === 'breakClaimConfirm'));
  assert.ok(none.posts.some((x) => x.kind === 'info' && /No claim on P18-S04/.test(x.text)));
});

test('break offline names the remote, never "no claim", and asks for no confirm (P33-S01)', async () => {
  const r = await rig({ name: 'tyler', holder: { unreachable: true, ref: 'refs/claims/P18-S04' } });
  await r.say({ type: 'form', form: 'breakClaim', step: 'P18-S04', reason: 'x' });
  assert.ok(!r.forms().some((f) => f.form === 'breakClaimConfirm'));
  assert.ok(r.posts.some((x) => x.kind === 'info' && /Could not reach the remote/.test(x.text)));
  assert.ok(!r.posts.some((x) => /No claim on/.test(x.text || '')));
});

test('a laned project with no name gets the lane form, not a refused start', async () => {
  const r = await rig({ laned: true, name: '' });
  await r.say({ type: 'start' });
  assert.deepStrictEqual(r.started, [], 'never started, so never refused');
  const f = r.forms();
  assert.deepStrictEqual(f.map((x) => x.form), ['laneName']);
  assert.match(f[0].text, /Lanes: tyler, reno\./);
  assert.ok(!r.posts.some((x) => x.kind === 'info' && /presenceName/.test(x.text)));

  await r.say({ type: 'form', form: 'laneName', name: '   ' });
  assert.deepStrictEqual(r.sets, [], 'a blank name is asked again, never saved');
  await r.say({ type: 'form', form: 'laneName', name: ' reno ' });
  assert.deepStrictEqual(r.sets, [['presenceName', 'reno']]);
  assert.deepStrictEqual(r.started, ['reno'], 'the run starts as that lane');
  assert.deepStrictEqual(r.replayed(), []);
});

test('a named lane, or an unlaned project, starts with no form', async () => {
  for (const o of [{ laned: true, name: 'tyler' }, { laned: false, name: '' }]) {
    const r = await rig(o);
    await r.say({ type: 'start' });
    assert.deepStrictEqual(r.forms(), []);
    assert.strictEqual(r.started.length, 1);
  }
});

test('Turn On & Start: Off asks, the answer enables then starts; Cancel does neither', async () => {
  const r = await rig({ enabled: false });
  await r.say({ type: 'start' });
  assert.deepStrictEqual(r.replayed(), ['turnOnAndStart']);
  await r.say({ type: 'form', form: 'turnOnAndStart', cancelled: true });
  assert.strictEqual(r.projects.record(A).state.enabled, false);
  assert.deepStrictEqual(r.replayed(), [], 'a cancel answers the form too');
  await r.say({ type: 'start' });
  await r.say({ type: 'form', form: 'turnOnAndStart' });
  assert.strictEqual(r.projects.record(A).state.enabled, true);
  assert.strictEqual(r.started.length, 1);
});

test('pending forms replay last, like cards, and a re-ask replaces rather than stacks', async () => {
  const r = await rig({ enabled: false });
  await r.say({ type: 'start' });
  await r.say({ type: 'start' });
  r.projects.postFor(A, { kind: 'info', text: 'later line' });
  const out = r.projects.record(A).replay.items();
  assert.strictEqual(out.filter((x) => x.kind === 'form').length, 1);
  assert.strictEqual(out[out.length - 1].form, 'turnOnAndStart');
});

test('the presence token answer goes to settings.setToken, even with nothing focused', async () => {
  const r = await rig();
  await r.router.route(null, { type: 'form', form: 'presenceToken', token: '' });
  await r.router.route(null, { type: 'form', form: 'presenceToken', token: ' s3cret ' });
  assert.deepStrictEqual(r.tokens, ['s3cret']);
});

test('MCP "Open config" shows the file read-only in the popover, never an editor', async () => {
  const r = await rig();
  await r.say({ type: 'mcpAction', action: 'open' });
  assert.deepStrictEqual(r.posts, [{ kind: 'mcpConfig', engine: 'claude', file: '~/claude.json', text: '{ "mcpServers": {} }' }]);
  assert.deepStrictEqual(r.replayed(), [], 'a popover view is not a pending form');
});

test('configView shows only mcpServers from a Claude config (it also holds project history)', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-mcp-'));
  const orig = os.homedir;
  os.homedir = () => home;
  try {
    const { configView } = require('../src/mcp.js');
    assert.strictEqual(configView('claude').text, null, 'no file yet');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { secretHistory: 1 }, mcpServers: { a: { command: 'x' } } }));
    const v = configView('claude');
    assert.deepStrictEqual(JSON.parse(v.text), { mcpServers: { a: { command: 'x' } } });
    assert.ok(!v.text.includes('secretHistory'));
  } finally {
    os.homedir = orig;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
