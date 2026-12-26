// The claim mechanism: one verdict per outcome, decided by exit code + marker and never by the
// rejection prose (four phrasings were observed for one condition). (P18-S01, D-082,
// CONTRACTS §Claims; research 03 §2.2–§2.6)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { take, reclaim, breakClaim, release, holder, nothingToBreak, claimRef, EMPTY_TREE } = require('../src/claims');

// A fake git: records every argv, and answers per-subcommand. `push` answers throw like
// execFileSync does — non-zero exit, message on stderr.
function fakeGit(answers = {}) {
  const calls = [];
  const exec = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const a = answers[args[0]];
    const v = typeof a === 'function' ? a(args) : a;
    if (v instanceof Error) throw v;
    return v === undefined ? '' : v;
  };
  return { exec, calls };
}
const rejection = (stderr) => Object.assign(new Error('Command failed: git push'), { stderr, status: 1 });

const OPTS = (exec) => ({ exec, now: () => '2026-08-03T12:00:00Z' });

test('a free step is taken: unique parentless commit over the empty tree, pushed with a lease', async () => {
  const { exec, calls } = fakeGit({ 'commit-tree': 'fee003a\n', push: ' * [new reference]\n' });
  const r = await take('/repo', { step: 'P18-S01', driver: 'tyler', host: 'tylerdesktop' }, OPTS(exec));
  assert.deepStrictEqual(r, { verdict: 'taken', ref: 'refs/claims/P18-S01', sha: 'fee003a', detail: '' });

  const [ct, push] = calls;
  assert.deepStrictEqual(ct.args, ['commit-tree', EMPTY_TREE], 'the empty tree, never a blob (§2.3)');
  assert.match(ct.opts.input, /^claim P18-S01\ndriver: tyler\nhost: tylerdesktop\nts: 2026-08-03T12:00:00Z\n$/,
    'the payload is what makes the object unique — a shared value is stolen by fast-forward (§2.1)');
  assert.deepStrictEqual(push.args,
    ['push', '--force-with-lease=refs/claims/P18-S01:', 'origin', 'fee003a:refs/claims/P18-S01'],
    'empty lease = the ref must not exist (E8b)');
  assert.strictEqual(push.opts.env.GIT_TERMINAL_PROMPT, '0', 'an unattended run never blocks on a prompt');
  assert.ok(push.opts.timeout > 0, 'the timeout is caller-imposed — http.connectTimeout does not bound it (E13b)');
});

// P18-S03, §4.3: the self-reclaim differs from a take in exactly one character — the lease. It is a
// FRESH commit under a lease on the sha just observed, so a claim that changed hands since that read
// is refused (`held`) instead of overwritten. Never the bare `--force` of §4.4.
test('a self-reclaim leases the ref on the sha just observed', async () => {
  const { exec, calls } = fakeGit({ 'commit-tree': 'newsha\n', push: '' });
  const r = await reclaim('/repo', { step: 'P18-S01', driver: 'tyler', host: 'tylerdesktop' }, 'fee003a', OPTS(exec));
  assert.strictEqual(r.verdict, 'taken');
  assert.deepStrictEqual(calls[1].args,
    ['push', '--force-with-lease=refs/claims/P18-S01:fee003a', 'origin', 'newsha:refs/claims/P18-S01']);
  assert.match(calls[0].opts.input, /^claim P18-S01\n/, 'a fresh payload, so the reclaim is its own object');
});

test('a self-reclaim whose lease is stale is `held`, never a steal', async () => {
  const { exec } = fakeGit({ 'commit-tree': 'newsha', push: rejection(' ! [rejected] (stale info)\n') });
  assert.strictEqual((await reclaim('/repo', { step: 'P18-S01' }, 'fee003a', OPTS(exec))).verdict, 'held');
});

// P18-S04, §4.3's second bullet + §4.4: the break is the other half of the stale-claim split — the
// self-reclaim above is automatic and silent, this one is human, attributed, and reachable from a
// command only. It is still LEASED, so "the human took too long and it changed hands" is refused.
test('a break is attributed in the payload and leased on the sha the human was shown', async () => {
  const { exec, calls } = fakeGit({ 'commit-tree': 'brokesha\n', push: '' });
  const r = await breakClaim('/repo', { step: 'P18-S01', driver: 'tyler', host: 'tylerdesktop',
    reason: 'reno is on holiday and the step has been held 3 days' }, 'fee003a', OPTS(exec));
  assert.strictEqual(r.verdict, 'taken');
  assert.deepStrictEqual(calls[1].args,
    ['push', '--force-with-lease=refs/claims/P18-S01:fee003a', 'origin', 'brokesha:refs/claims/P18-S01'],
    'a break force-updates, but never with a bare --force (§4.4)');
  assert.match(calls[0].opts.input,
    /^claim P18-S01\ndriver: tyler\nhost: tylerdesktop\nts: 2026-08-03T12:00:00Z\nbreaker: tyler\nreason: reno is on holiday and the step has been held 3 days\n$/,
    'the payload names the breaker and the reason — that is what makes it not a silent steal');
});

test('a break with no reason, or with nobody to attribute it to, never reaches git', async () => {
  for (const bad of [{ driver: 'tyler' }, { driver: 'tyler', reason: '   ' }, { reason: 'because' }]) {
    const { exec, calls } = fakeGit({ 'commit-tree': 'nope', push: '' });
    const r = await breakClaim('/repo', { step: 'P18-S01', ...bad }, 'fee003a', OPTS(exec));
    assert.strictEqual(r.verdict, 'refused', JSON.stringify(bad));
    assert.strictEqual(r.ref, 'refs/claims/P18-S01');
    assert.match(r.detail, /reason/i, 'a refusal says what it wanted (INV-7)');
    assert.strictEqual(calls.length, 0, 'refused BEFORE any git call — nothing is half-broken');
  }
});

// The invariant the whole §4.3 split exists for (INV-8): the unattended loop can take, release and
// reclaim its own, and can never break the other driver's. Asserted by reading the runner's source,
// so a later step cannot quietly wire it in.
test('no runner code path can reach the break', async () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'runner.js'), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '');   // prose may cite it; no branch may call it
  assert.doesNotMatch(code, /breakClaim|claims\.break/, 'breaking is a human command, never a branch');
});

// §2.4. The parenthetical varies with local ref state, git version and host; the marker does not.
test('all four observed rejection phrasings read `held`', async () => {
  for (const line of [
    ' ! [rejected]        fee003a -> refs/claims/P18-S01 (fetch first)',
    ' ! [rejected]        fee003a -> refs/claims/P18-S01 (needs force)',
    ' ! [rejected]        fee003a -> refs/claims/P18-S01 (non-fast-forward)',
    ' ! [rejected]        fee003a -> refs/claims/P18-S01 (stale info)',
  ]) {
    const { exec } = fakeGit({ 'commit-tree': 'fee003a', push: rejection(`${line}\nerror: failed to push some refs\n`) });
    assert.strictEqual((await take('/repo', { step: 'P18-S01' }, OPTS(exec))).verdict, 'held', line);
  }
});

test('a remote-side rejection also reads `held`', async () => {
  const { exec } = fakeGit({
    'commit-tree': 'fee003a',
    push: rejection('remote: fatal error in commit_refs\n ! [remote rejected] 13ab94e -> refs/claims/P18-S01 (failure)\n'),
  });
  assert.strictEqual((await take('/repo', { step: 'P18-S01' }, OPTS(exec))).verdict, 'held');
});

// Exit ≠ 0 with NO marker is infrastructure, not a claim. Calling it `held` would invent another
// driver out of a dead network and stop a solo run for a person who does not exist.
test('offline, auth and a missing origin are `unreachable`, never `held`', async () => {
  for (const stderr of [
    "fatal: 'origin' does not appear to be a git repository\n",
    'fatal: could not read Username for https://github.com: terminal prompts disabled\n',
    'ssh: connect to host github.com port 22: Connection timed out\n',
  ]) {
    const { exec } = fakeGit({ 'commit-tree': 'fee003a', push: rejection(stderr) });
    const r = await take('/repo', { step: 'P18-S01' }, OPTS(exec));
    assert.strictEqual(r.verdict, 'unreachable', stderr);
    assert.strictEqual(r.detail, stderr, 'the refusal says what it saw (INV-7)');
  }
});

test('a timeout kill is unreachable, and a failed commit-tree never reaches the network', async () => {
  const { exec, calls } = fakeGit({ 'commit-tree': Object.assign(new Error('ETIMEDOUT'), { killed: true }) });
  const r = await take('/repo', { step: 'P18-S01' }, OPTS(exec));
  assert.strictEqual(r.verdict, 'unreachable');
  assert.strictEqual(r.sha, null);
  assert.deepStrictEqual(calls.map((c) => c.args[0]), ['commit-tree'], 'no push after a local failure');
});

test('take returns exactly one of taken / held / unreachable, always with the ref', async () => {
  const cases = [
    [{ push: '' }, 'taken'],
    [{ push: rejection(' ! [rejected] x (fetch first)') }, 'held'],
    [{ push: rejection('fatal: unable to access') }, 'unreachable'],
  ];
  for (const [answers, verdict] of cases) {
    const { exec } = fakeGit({ 'commit-tree': 'fee003a', ...answers });
    const r = await take('/repo', { step: 'P18-S01' }, OPTS(exec));
    assert.ok(['taken', 'held', 'unreachable'].includes(r.verdict));
    assert.strictEqual(r.verdict, verdict);
    assert.strictEqual(r.ref, 'refs/claims/P18-S01');
  }
});

test('release push-deletes the ref under a lease, and a failed delete is not fatal', async () => {
  const { exec, calls } = fakeGit({ push: ' - [deleted]  refs/claims/P18-S01\n' });
  assert.deepStrictEqual(await release('/repo', 'P18-S01', 'fee003a', { exec }),
    { released: true, ref: 'refs/claims/P18-S01', detail: '' });
  assert.deepStrictEqual(calls[0].args, ['push', '--force-with-lease=refs/claims/P18-S01:fee003a', 'origin', ':refs/claims/P18-S01']);

  const dead = fakeGit({ push: rejection('fatal: unable to access\n') });
  const r = await release('/repo', 'P18-S01', 'fee003a', { exec: dead.exec });
  assert.strictEqual(r.released, false, 'degrades to a stale claim (§4.3), never a throw');
  assert.ok(!r.lost, 'offline is not a changed hand');

  const refused = fakeGit({ push: rejection(' ! [remote rejected] refs/claims/P18-S01 (deletion prohibited)\n') });
  assert.ok(!(await release('/repo', 'P18-S01', 'fee003a', { exec: refused.exec })).lost,
    'the host refusing a delete says nothing about who holds the claim');
});

test('holder names the driver, host and ts from the payload', async () => {
  const { exec, calls } = fakeGit({
    'ls-remote': 'fee003ab9c\trefs/claims/P18-S01\n',
    fetch: '',
    'cat-file': 'tree 4b825dc\nauthor a <a@b> 1 +0000\n\nclaim P18-S01\ndriver: reno\nhost: renobox\nts: 2026-08-03T11:00:00Z\n',
  });
  assert.deepStrictEqual(await holder('/repo', 'P18-S01', { exec }), {
    step: 'P18-S01', ref: 'refs/claims/P18-S01', sha: 'fee003ab9c',
    driver: 'reno', host: 'renobox', ts: '2026-08-03T11:00:00Z',
  });
  assert.deepStrictEqual(calls[0].args, ['ls-remote', 'origin', 'refs/claims/P18-S01'], 'no fetch to READ (§2.5)');
  assert.deepStrictEqual(calls[1].args,
    ['fetch', '--quiet', 'origin', '+refs/claims/P18-S01:refs/claims/P18-S01'],
    'claim refs are outside the default refspec, so the payload needs the explicit one');
});

test('holder is null when the claim vanished, unreachable when offline, and survives an unreadable payload', async () => {
  const gone = fakeGit({ 'ls-remote': '\n' });
  assert.strictEqual(await holder('/repo', 'P18-S01', { exec: gone.exec }), null);

  const dead = fakeGit({ 'ls-remote': Object.assign(new Error('offline'), { stderr: '' }) });
  const off = await holder('/repo', 'P18-S01', { exec: dead.exec });
  assert.deepStrictEqual(off, { unreachable: true, step: 'P18-S01', ref: 'refs/claims/P18-S01' });

  const partial = fakeGit({ 'ls-remote': 'fee003a\trefs/claims/P18-S01', fetch: new Error('no such ref') });
  assert.deepStrictEqual(await holder('/repo', 'P18-S01', { exec: partial.exec }), {
    step: 'P18-S01', ref: 'refs/claims/P18-S01', sha: 'fee003a', driver: null, host: null, ts: null,
  }, 'the sha alone still identifies the claim');
});

// P33-S01: Break used to say "No claim … nothing to break" with the network down. extension.js cannot be
// required here (it needs the vscode host), so its half is the source check; Orca's is in orca-forms.
test('Break offline names the remote, and VS Code says it', async () => {
  assert.match(nothingToBreak('P18-S01', { unreachable: true }), /Could not reach the remote/);
  assert.match(nothingToBreak('P18-S01', null), /No claim on P18-S01/);
  assert.strictEqual(nothingToBreak('P18-S01', { sha: 'fee003a', driver: null }), null);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  assert.match(src, /const none = claims\.nothingToBreak\(step, h\);\s*if \(none\) return void vscode\.window\.show\w+\(none\);/);
});

// The two structural invariants of the module, asserted the way presence.test.js asserts the
// runner's: by reading the source, so a later step cannot quietly reintroduce either.
test('claims.js requires no vscode, reads nothing from presence, and never passes a bare --force', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'claims.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"]vscode['"]\)/, 'pure module (A-P10-02 shape)');
  // Prose may CITE presence (the module header does); no code path may read it (INV-4, D-064).
  const code = src.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /presence/i, 'a claim is decided by git alone');
  for (const hit of code.match(/--force[\w-]*/g) || []) {
    assert.strictEqual(hit, '--force-with-lease', 'a bare --force overwrites another driver (§4.4)');
  }
  assert.strictEqual(claimRef(' P18-S01 '), 'refs/claims/P18-S01');
});

// P33-S11, §Project key: a project at its repo's top keeps today's ref; one in a subfolder has its own.
test('every claim call uses the ref of the project it is given', async () => {
  assert.strictEqual(claimRef('P18-S01', ''), 'refs/claims/P18-S01');
  const refKey = 'web-app-1a2b3c4d', ref = `refs/claims-in/${refKey}/P18-S01`;
  assert.strictEqual(claimRef('P18-S01', refKey), ref);
  const { exec, calls } = fakeGit({ 'commit-tree': 'fee003a\n', 'ls-remote': `fee003a\t${ref}\n` });
  const me = { step: 'P18-S01', refKey, driver: 'tyler', host: 'box' };
  await take('/repo', me, OPTS(exec));
  await reclaim('/repo', me, 'fee003a', OPTS(exec));
  await breakClaim('/repo', { ...me, reason: 'stuck' }, 'fee003a', OPTS(exec));
  await holder('/repo', 'P18-S01', { refKey, exec });
  await release('/repo', 'P18-S01', 'fee003a', { refKey, exec });
  assert.strictEqual((await breakClaim('/repo', { ...me }, 'fee003a', OPTS(exec))).ref, ref, 'a refusal names it too');
  const remote = calls.map((c) => c.args).filter((a) => /push|ls-remote|fetch/.test(a[0]));
  assert.deepStrictEqual(remote.map((a) => a[0]), ['push', 'push', 'push', 'ls-remote', 'fetch', 'push']);
  for (const a of remote) {
    assert.ok(a.join(' ').includes(ref), a.join(' '));
    assert.doesNotMatch(a.join(' '), /refs\/claims\//, 'never the ref of the project at the top');
  }
});

// Both Break commands must ask for the opened project's claim. extension.js needs the vscode host, so this
// reads the source; Orca's half also runs in orca-forms.
test('both Break commands pass the project key to the read and to the break', () => {
  for (const f of ['src/extension.js', 'orca/lib/router.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(src, /claims\.holder\([^)]*, step, \{ refKey \}\)/, f);
    assert.match(src, /claims\.breakClaim\([^{]*\{ step, refKey,/, f);
  }
});

// P30-S04: the fakes above prove the verdicts; this proves the DEFAULT async exec against real git —
// the payload reaches commit-tree over stdin, a second take is refused, the holder reads back.
test('real git: take → held → holder → release on a scratch bare origin (default async exec)', async () => {
  const { execFileSync } = require('child_process');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-runner-claims-'));
  const run = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' });
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  run(root, 'init', '-q', '--bare', origin);
  fs.mkdirSync(work);
  run(work, 'init', '-q');
  run(work, 'config', 'user.email', 't@example.com');
  run(work, 'config', 'user.name', 'T');
  run(work, 'remote', 'add', 'origin', origin);
  const me = { step: 'P30-S04', driver: 'tyler', host: 'box', ts: '2026-12-20T00:00:00Z' };
  const first = await take(work, me);
  assert.strictEqual(first.verdict, 'taken', first.detail);
  assert.strictEqual((await take(work, { ...me, driver: 'reno' })).verdict, 'held');
  const h = await holder(work, 'P30-S04');
  assert.deepStrictEqual({ sha: h.sha, driver: h.driver, host: h.host, ts: h.ts },
    { sha: first.sha, driver: 'tyler', host: 'box', ts: '2026-12-20T00:00:00Z' });
  // P33-S01: a break moves the ref, so the first holder's sha no longer deletes it.
  const broke = await breakClaim(work, { step: 'P30-S04', driver: 'reno', host: 'renobox', reason: 'stuck' }, first.sha);
  const late = await release(work, 'P30-S04', first.sha);
  assert.deepStrictEqual({ released: late.released, lost: late.lost }, { released: false, lost: true }, late.detail);
  assert.strictEqual((await release(work, 'P30-S04')).released, false, 'no sha never deletes a live claim');
  assert.strictEqual((await holder(work, 'P30-S04')).driver, 'reno');
  assert.strictEqual((await release(work, 'P30-S04', broke.sha)).released, true);
  assert.strictEqual(await holder(work, 'P30-S04'), null);
});
