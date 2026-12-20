// PLAN-29 P29-S11 update probe (research 24 §4, §7, §8 Q7 rows). Throwaway — P29-S15 deletes it.
// No bundling: node builtins only, so the repo root of branch `orca` IS the installable plugin.
//
// An installed (non-dev) plugin can't be reached by `plugin dev request`, so probes are triggered
// through a file: write {"probe":"<name>", ...input} to %TEMP%\orca-update-probe-trigger.json; the
// worker polls it, deletes it, runs the probe and writes %TEMP%\orca-update-probe-<name>.json as
// { ok, question, evidence, runtime, ms } (PLAN-29 §5 shape). activate writes ...-activate.json.
import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn, spawnSync } from 'child_process';

const MANIFEST = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const VERSION = MANIFEST.version;
const NOTE_KEY = 'update:resume';
const REPO = 'https://github.com/illgandor/plan-runner-orca-spike.git';

const runtime = () => (process.versions.bun ? 'bun' : 'node');
const tmp = (n) => path.join(os.tmpdir(), `orca-update-probe-${n}.json`);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

// research 24 §4's CLI order: beside the worker's execPath (Orca.exe), then PATH, then the per-user
// install. ORCA_CLI is not in the worker env allowlist, so it is not consulted.
function cliCandidates() {
  return [
    path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe'),
    'orca',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  ].filter(Boolean);
}
function runCli(args) {
  const tried = [];
  for (const cli of cliCandidates()) {
    const r = spawnSync(cli, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    tried.push({ cli, error: r.error?.code || null, status: r.status });
    if (r.error && r.error.code === 'ENOENT') continue;
    return { cli, tried, status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error ? String(r.error) : null };
  }
  return { cli: null, tried, status: null };
}
// The plugin key is read at runtime, never hard-coded (24 §7): the non-dev row with our manifest id.
function ownKey(list) {
  const rows = list?.result?.plugins || [];
  return rows.find((p) => !p.isDev && p.pluginKey.endsWith(`.${MANIFEST.id}`)) || null;
}

const probes = {
  // Q7 ★ cliReach: the worker can find and drive the Orca CLI.
  async cliReach() {
    const r = runCli(['plugin', 'list', '--json']);
    let parsed = null; try { parsed = JSON.parse(r.stdout); } catch {}
    const me = ownKey(parsed);
    return { ok: r.status === 0 && parsed?.ok === true, evidence: { cli: r.cli, tried: r.tried, exit: r.status,
      jsonOk: parsed?.ok ?? null, own: me && { pluginKey: me.pluginKey, version: me.version, status: me.status, source: me.source },
      stderr: r.stderr?.slice(0, 500) || null } };
  },

  // Q7 ★ gitPush: the worker's allowlisted env can push to a private repo with no prompt.
  // Pushes to a scratch branch so branch `orca` (what the install tracks) is never moved by it.
  async gitPush() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-update-probe-git-'));
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
      return { args: args.join(' '), status: r.status, err: (r.stderr || '').trim().slice(-400), error: r.error ? String(r.error) : null };
    };
    const steps = [];
    for (const a of [['clone', '--depth', '1', '--branch', 'orca', REPO, '.'],
      ['commit', '--allow-empty', '-m', `probe.gitPush from worker pid ${process.pid}`],
      ['push', 'origin', 'HEAD:refs/heads/probe-push', '--force']]) {
      const s = git(a); steps.push(s); if (s.status !== 0) break;
    }
    // 0.0.1 threw EPERM here (git's read-only pack files) and lost the push result; record instead.
    let cleanup = 'ok';
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { cleanup = e.code || String(e); }
    return { ok: steps.length === 3 && steps.every((s) => s.status === 0),
      evidence: { steps, cleanup, gitTerminalPrompt: env.GIT_TERMINAL_PROMPT, home: process.env.HOME ?? null } };
  },

  // Q7 selfUpdate: write the §4 resume note, then `plugin update <own key>` attached. Exit 0 may never
  // come back (the worker is replaced); whatever does come back lands in ...-selfUpdate-exit.json.
  async selfUpdate(orca, input) {
    const list = runCli(['plugin', 'list', '--json']);
    let parsed = null; try { parsed = JSON.parse(list.stdout); } catch {}
    const me = ownKey(parsed);
    if (!me) return { ok: false, evidence: { error: 'own key not found', exit: list.status } };
    const note = { v: 1, from: VERSION, to: input?.to ?? null, at: new Date().toISOString(), resume: ['test'] };
    await orca.storage.set(NOTE_KEY, note);
    const t0 = Date.now();
    const exitFile = tmp('selfUpdate-exit');
    writeJson(exitFile, { phase: 'spawned', pid: process.pid, at: t0, cli: list.cli, key: me.pluginKey });
    const child = spawn(list.cli, ['plugin', 'update', me.pluginKey, '--json'], { windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => writeJson(exitFile, { phase: 'exited', code, workerPid: process.pid,
      ms: Date.now() - t0, stdout: out.slice(0, 4000), stderr: err.slice(0, 1000) }));
    return { ok: true, evidence: { key: me.pluginKey, note, cliPid: child.pid, workerPid: process.pid } };
  },
};

export default async function activate(orca) {
  const t0 = Date.now();
  // §4 RESUMING: read the note, delete it, report it. Discard rules (30 min, `to` mismatch) are
  // recorded, not enforced — the probe wants to see the note whatever it says.
  const note = await orca.storage.get(NOTE_KEY);
  if (note) await orca.storage.delete(NOTE_KEY);
  const afterDelete = await orca.storage.get(NOTE_KEY);
  const rec = { version: VERSION, pid: process.pid, at: new Date(t0).toISOString(), note: note ?? null,
    afterDelete: afterDelete ?? null,
    noteAgeMs: note?.at ? t0 - Date.parse(note.at) : null, noteToMatches: note ? note.to === VERSION : null };
  // Keep earlier activations so 0.0.1's and 0.0.2's records both survive in one file.
  const prev = readJson(tmp('activate'));
  writeJson(tmp('activate'), { last: rec, history: [...(prev?.history || []), rec].slice(-10) });
  await orca.host.call('statusBar.update', { id: 'version', text: `update-probe v${VERSION}`,
    tooltip: note ? `resumed: ${JSON.stringify(note.resume)} from ${note.from}` : 'no resume note' });

  setInterval(async () => {
    const trig = readJson(tmp('trigger'));
    if (!trig) return;
    fs.rmSync(tmp('trigger'), { force: true });
    const fn = probes[trig.probe];
    const s = Date.now();
    let res;
    try {
      res = fn ? await fn(orca, trig) : { ok: false, evidence: { error: `no probe ${trig.probe}` } };
    } catch (e) {
      res = { ok: false, evidence: { error: String(e?.stack || e) } };
    }
    writeJson(tmp(trig.probe), { ...res, question: 'Q7', version: VERSION, runtime: runtime(), ms: Date.now() - s });
  }, 1000);
}
