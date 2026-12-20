// PLAN-29 spike worker. Throwaway — the port plan deletes orca/spike/.
// Probe protocol (PLAN-29 §5): every handler returns { ok, question, evidence, runtime, ms }.
// Bundled by `npm run build:spike` to orca/spike/dist/main.mjs (the manifest's `main`).
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { findClaude } from '../../../src/claude-path.js';
import { sdkOptions, getQuery } from '../../../src/session.js';
import { defaultFetch } from '../../../src/usage.js';

const runtime = () => (process.versions.bun ? 'bun' : 'node');

// Every name research 21 §2 reads, with its expected Kept/Dropped verdict under Orca's allowlist.
const ENV_TABLE = {
  CLAUDE_CONFIG_DIR: 'dropped', CODEX_HOME: 'dropped', PLANRUNNER_CLAUDE: 'dropped',
  PLANRUNNER_CODEX: 'dropped', PATH: 'kept', LOCALAPPDATA: 'kept', PATHEXT: 'kept', SystemRoot: 'kept',
  windir: 'kept', ComSpec: 'kept', TEMP: 'kept', TMP: 'kept', USERPROFILE: 'kept', HOME: 'kept',
  USERNAME: 'kept', APPDATA: 'kept', ProgramData: 'kept', NODE_EXTRA_CA_CERTS: 'kept',
  HOMEDRIVE: 'dropped', HOMEPATH: 'dropped', ProgramFiles: 'dropped', 'ProgramFiles(x86)': 'dropped',
  HTTP_PROXY: 'dropped', HTTPS_PROXY: 'dropped', NO_PROXY: 'dropped',
};
const has = (k) => Object.keys(process.env).some((e) => e.toLowerCase() === k.toLowerCase());

// One "reply with OK" turn through the engine's own sdkOptions (findClaude, settingSources, mode).
async function oneTurn(prompt) {
  const t0 = Date.now();
  const query = await getQuery();
  const o = { ...sdkOptions(os.homedir(), { permissionMode: 'default' }), maxTurns: 1 };
  delete o.includePartialMessages; // a ping needs no stream deltas
  let model = null, text = '', result = null;
  for await (const m of query({ prompt, options: o })) {
    if (m.type === 'system' && m.subtype === 'init') model = m.model;
    if (m.type === 'assistant') {
      text += (m.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    }
    if (m.type === 'result') {
      result = { subtype: m.subtype, is_error: m.is_error, total_cost_usd: m.total_cost_usd,
        duration_ms: m.duration_ms, num_turns: m.num_turns, session_id: m.session_id };
    }
  }
  return { model, text, result, claudePath: o.pathToClaudeCodeExecutable || null, ms: Date.now() - t0 };
}

const envSnap = () => Object.fromEntries(Object.entries(process.env)
  .map(([k, v]) => [k, crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12)]));

// Wrap a probe so a throw comes back as evidence instead of an opaque request failure.
function probe(orca, name, question, fn) {
  orca.panels.handle(`probe.${name}`, async () => {
    const t0 = Date.now();
    try {
      const { ok, evidence } = await fn();
      return { ok, question, evidence, runtime: runtime(), ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, question, evidence: { error: String(e?.stack || e) }, runtime: runtime(), ms: Date.now() - t0 };
    }
  });
}

// ---- P29-S09: worker lifetime (Q2) and a mid-turn kill (Q3) ----
// State lives in files under TEMP, not orca.storage: a worker's storage.set is a host call, and
// every host call resets the reaper's idle clock (plugin-host-process.ts:174), which would keep
// ANY worker alive and prove nothing about keepWarm (A-P29-04).
const tmp = (n) => path.join(os.tmpdir(), `plan-runner-spike-${n}.json`);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startHeartbeat() {
  const prev = readJson(tmp('heartbeat'));
  const now = Date.now();
  const hb = { pid: process.pid, startedAt: now, last: now, beats: 0, maxGapMs: 0,
    prev: prev && { pid: prev.pid, startedAt: prev.startedAt, last: prev.last } };
  writeJson(tmp('heartbeat'), hb);
  setInterval(() => {
    const t = Date.now();
    hb.maxGapMs = Math.max(hb.maxGapMs, t - hb.last);
    hb.last = t; hb.beats += 1;
    writeJson(tmp('heartbeat'), hb);
  }, 60_000);
}

// Every live process under root, one CIM snapshot: [{ pid, ppid, name, depth }].
function descendants(root) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const all = JSON.parse(execFileSync(ps, ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true }));
  const out = [];
  const walk = (pid, depth) => all.filter((p) => p.ParentProcessId === pid).forEach((p) => {
    out.push({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, depth });
    walk(p.ProcessId, depth + 1);
  });
  walk(root, 1);
  return out;
}

const live = new Map(); // claude.exe pid -> AbortController
let killOnDeactivate = false;

// Starts a turn that sits in a long Bash tool call; resolves once claude.exe and its tool child exist.
async function startLongTurn() {
  const query = await getQuery();
  const ac = new AbortController();
  const o = { ...sdkOptions(os.homedir(), { permissionMode: 'default' }), abortController: ac, maxTurns: 3 };
  delete o.includePartialMessages;
  const before = new Set(descendants(process.pid).map((p) => p.pid));
  const prompt = 'Use the Bash tool, with timeout 600000, to run exactly this command and nothing else: '
    + 'node -e "setTimeout(()=>{},300000)"  -- then reply DONE.';
  const t0 = Date.now();
  // Floating on purpose (the turn outlives the request); caught so an abort can't kill the worker (22 W8).
  (async () => { for await (const m of query({ prompt, options: o })) void m; })().catch(() => {});
  while (Date.now() - t0 < 80_000) {
    await sleep(2000);
    const tree = descendants(process.pid).filter((p) => !before.has(p.pid));
    const claude = tree.find((p) => p.name.toLowerCase() === 'claude.exe' && p.depth === 1);
    if (!claude) continue;
    live.set(claude.pid, ac);
    const under = descendants(claude.pid);
    if (under.some((p) => p.name.toLowerCase() === 'node.exe')) {
      return { ok: true, evidence: { workerPid: process.pid, claudePid: claude.pid, tree: under, msToTool: Date.now() - t0 } };
    }
  }
  return { ok: false, evidence: { workerPid: process.pid, live: [...live.keys()], error: 'no tool child within 80 s' } };
}

// Orca awaits this for at most 2 s (22 W7). 'none' ticks a file to measure the grace actually given;
// 'kill' tree-kills every live session and records how long that took.
export async function deactivate() {
  const t0 = Date.now();
  const rec = { at: t0, pid: process.pid, mode: killOnDeactivate ? 'kill' : 'none', live: [...live.keys()] };
  writeJson(tmp('deactivate'), rec);
  if (killOnDeactivate) {
    rec.kills = [...live].map(([pid, ac]) => {
      ac.abort();
      const r = spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { encoding: 'utf8', windowsHide: true });
      return { pid, status: r.status, out: (r.stdout + r.stderr).trim() };
    });
    rec.killMs = Date.now() - t0;
    writeJson(tmp('deactivate'), rec);
    return;
  }
  for (;;) { await sleep(100); rec.graceMs = Date.now() - t0; writeJson(tmp('deactivate'), rec); }
}

export default function activate(orca) {
  startHeartbeat();

  probe(orca, 'heartbeat', 'Q2', async () => {
    const hb = readJson(tmp('heartbeat'));
    const now = Date.now();
    return { ok: hb?.pid === process.pid && hb.maxGapMs <= 120_000,
      evidence: { ...hb, nowPid: process.pid, uptimeMin: +((now - hb.startedAt) / 60000).toFixed(1),
        sinceLastBeatMs: now - hb.last, startedIso: new Date(hb.startedAt).toISOString() } };
  });

  probe(orca, 'longTurn', 'Q3', async () => { killOnDeactivate = false; return startLongTurn(); });
  probe(orca, 'deactivateKill', 'Q3', async () => { killOnDeactivate = true; return startLongTurn(); });
  probe(orca, 'lastDeactivate', 'Q3', async () => ({ ok: true, evidence: readJson(tmp('deactivate')) }));

  probe(orca, 'rejection', 'Q3', async () => {
    process.on('unhandledRejection', (e) => writeJson(tmp('rejection'), { pid: process.pid, at: Date.now(), seen: String(e) }));
    setTimeout(() => { Promise.reject(new Error('spike: deliberate unhandled rejection')); }, 500);
    return { ok: true, evidence: { pid: process.pid, firesInMs: 500 } };
  });
  probe(orca, 'lastRejection', 'Q3', async () => ({ ok: true, evidence: readJson(tmp('rejection')) }));

  probe(orca, 'ping', 'ping', async () => ({
    ok: true, evidence: { pid: process.pid, execPath: process.execPath, versions: process.versions },
  }));

  probe(orca, 'sdk', 'Q1', async () => {
    const r = await oneTurn('Reply with exactly: OK');
    return { ok: /\bOK\b/.test(r.text) && !r.result?.is_error, evidence: r };
  });

  probe(orca, 'envMutation', 'Q1', async () => {
    const before = envSnap();
    const turns = await Promise.all([oneTurn('Reply with exactly: OK'), oneTurn('Reply with exactly: OK')]);
    const after = envSnap();
    const added = Object.keys(after).filter((k) => !(k in before));
    const removed = Object.keys(before).filter((k) => !(k in after));
    const changed = Object.keys(after).filter((k) => k in before && before[k] !== after[k]);
    return {
      ok: !added.length && !removed.length && !changed.length,
      evidence: { keysBefore: Object.keys(before).length, added, removed, changed,
        turns: turns.map((t) => ({ text: t.text, model: t.model, ms: t.ms })) },
    };
  });

  probe(orca, 'usage', 'Q6', async () => {
    const r = await defaultFetch();
    return { ok: typeof r.session === 'number' && typeof r.week === 'number', evidence: r };
  });

  probe(orca, 'env', 'Q6', async () => {
    const seen = Object.fromEntries(Object.keys(ENV_TABLE).map((k) => [k, has(k) ? 'kept' : 'dropped']));
    const mismatches = Object.keys(ENV_TABLE).filter((k) => seen[k] !== ENV_TABLE[k]);
    return {
      ok: !mismatches.length && os.homedir() === process.env.USERPROFILE,
      evidence: { seen, mismatches, homedir: os.homedir(), USERPROFILE: process.env.USERPROFILE ?? null,
        cwd: process.cwd(), execPath: process.execPath, findClaude: findClaude(),
        allKeys: Object.keys(process.env).sort() },
    };
  });
}
