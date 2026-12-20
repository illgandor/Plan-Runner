// PLAN-29 spike worker. Throwaway — the port plan deletes orca/spike/.
// Probe protocol (PLAN-29 §5): every handler returns { ok, question, evidence, runtime, ms }.
// Bundled by `npm run build:spike` to orca/spike/dist/main.mjs (the manifest's `main`).
import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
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
  orca.panels.handle(`probe.${name}`, async (input) => {
    const t0 = Date.now();
    try {
      const { ok, evidence } = await fn(input);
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

// ---- P29-S10: panel posts (Q4) and host calls (Q5) ----
// Flood state lives in memory: a flood outlives its request (max 120 s), the panel reports what it
// received via panel.report, and probe.panelReport joins the two.
const flood = {};       // phase -> { rate, kb, seconds, sent, startedAt, endedAt }
let panelLast = null;   // the panel's latest panel.report input
const holds = [];       // panel.hold records: { panel, openedAt, endedAt, how }

function startFlood(orca, { phase, rate, seconds, kb }) {
  const pad = 'x'.repeat(kb * 1024);
  const f = flood[phase] = { rate, kb, seconds, sent: 0, startedAt: Date.now(), endedAt: null };
  const perTick = rate / 10; // a tick every 100 ms; fractional rates accumulate
  let owed = 0;
  const t = setInterval(() => {
    owed += perTick;
    for (; owed >= 1; owed -= 1) orca.panels.post('batch', { phase, seq: f.sent++, t: Date.now(), pad });
    if (Date.now() - f.startedAt >= seconds * 1000) { clearInterval(t); f.endedAt = Date.now(); }
  }, 100);
}

// A real SDK turn with partial messages on; counts text_delta events per whole second. Not posted.
async function deltaRate() {
  const query = await getQuery();
  const o = { ...sdkOptions(os.homedir(), { permissionMode: 'default' }), maxTurns: 1, includePartialMessages: true };
  const t0 = Date.now();
  const perSec = new Map();
  let deltas = 0, chars = 0, first = null, last = null, model = null;
  for await (const m of query({ prompt: 'Write about 400 words on the history of lighthouses. Use no tools.', options: o })) {
    if (m.type === 'system' && m.subtype === 'init') model = m.model;
    const ev = m.type === 'stream_event' ? m.event : null;
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      const now = Date.now();
      first ??= now; last = now; deltas += 1; chars += ev.delta.text.length;
      const s = Math.floor((now - t0) / 1000);
      perSec.set(s, (perSec.get(s) || 0) + 1);
    }
  }
  const streamSec = first && last > first ? (last - first) / 1000 : null;
  return { model, deltas, chars, streamSec, meanPerSec: streamSec && +(deltas / streamSec).toFixed(1),
    peakPerSec: Math.max(0, ...perSec.values()), charsPerDelta: deltas && +(chars / deltas).toFixed(1),
    perSecond: Object.fromEntries(perSec), msTotal: Date.now() - t0 };
}

// Each host call's result or error, never a throw: the verdict is the whole table.
async function attempt(fn) {
  try { return { ok: true, result: (await fn()) ?? null }; } catch (e) {
    return { ok: false, error: { code: e?.code ?? null, message: String(e?.message || e) } };
  }
}

async function hostCalls(orca) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const r = {};
  r['workspace.list'] = await attempt(() => orca.host.call('workspace.list', {}));
  const rows = r['workspace.list'].result?.workspaces || [];
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
  const ws = rows.find((w) => norm(w.path) === norm(repo));
  r.repo = { repo, workspaceId: ws?.id ?? null, rows: rows.length };
  if (r['workspace.list'].ok) r['workspace.list'] = { ok: true, result: { rows: rows.length } };
  r['notifications.show'] = await attempt(() => orca.host.call('notifications.show',
    { title: 'Plan Runner spike', body: 'P29-S10 probe.hostCalls' }));
  r['editor.open'] = await attempt(() => orca.host.call('editor.open', { workspaceId: ws?.id, path: 'README.md' }));
  r['editor.open (absolute)'] = await attempt(() => orca.host.call('editor.open',
    { workspaceId: ws?.id, path: path.join(repo, 'README.md') }));
  r['terminal.create'] = await attempt(() => orca.host.call('terminal.create',
    { workspaceId: ws?.id, title: 'spike', command: 'echo spike' }));
  const terminalId = r['terminal.create'].result?.terminalId;
  if (terminalId) {
    await sleep(3000);
    r['terminal.read'] = await attempt(() => orca.host.call('terminal.read', { terminalId }));
    const text = r['terminal.read'].result?.text;
    if (typeof text === 'string') r['terminal.read'].result = { sawEcho: /(^|\n)spike\r?$/m.test(text), tail: text.slice(-300) };
    r['terminal.close'] = await attempt(() => orca.host.call('terminal.close', { terminalId }));
  }
  r['statusBar.update'] = await attempt(() => orca.host.call('statusBar.update',
    { id: 'spike', text: 'PR spike S10', tone: 'success', tooltip: 'P29-S10 probe.hostCalls' }));
  const stamp = new Date().toISOString();
  r['storage.set/get'] = await attempt(async () => {
    await orca.storage.set('probe', { stamp }); const got = await orca.storage.get('probe');
    await orca.storage.delete('probe'); return { roundTrip: got?.stamp === stamp, after: await orca.storage.get('probe') };
  });
  r['secrets.protection'] = await attempt(() => orca.host.call('secrets.protection', {}));
  r['secrets.set/get'] = await attempt(async () => {
    await orca.secrets.set('probe', stamp); const got = await orca.secrets.get('probe');
    await orca.secrets.delete('probe'); return { roundTrip: got === stamp, after: await orca.secrets.get('probe') };
  });
  r['settings.get/set + onDidChange'] = await attempt(async () => {
    const seen = [];
    const sub = orca.settings.onDidChange((e) => seen.push(e));
    const before = await orca.settings.get();
    await orca.settings.set('probe', stamp);
    const after = await orca.settings.get('probe');
    await sleep(1000);
    sub.dispose();
    return { before, roundTrip: after === stamp, changeEvents: seen };
  });
  const ok = Object.entries(r).filter(([k]) => k !== 'repo' && k !== 'editor.open (absolute)').every(([, v]) => v.ok);
  return { ok, evidence: r };
}

export default function activate(orca) {
  startHeartbeat();

  // Panel-facing handlers (called by panel/index.html, not the CLI).
  orca.panels.handle('panel.report', async (input) => { panelLast = { ...input, at: Date.now() }; return { ok: true }; });
  orca.panels.handle('panel.hold', (input, { panel, signal }) => new Promise((resolve) => {
    const h = { panel, openedAt: Date.now(), endedAt: null, how: null };
    holds.push(h); if (holds.length > 20) holds.shift();
    writeJson(tmp('holds'), { pid: process.pid, holds });
    const end = (how) => {
      if (h.endedAt) return; h.endedAt = Date.now(); h.how = how; writeJson(tmp('holds'), { pid: process.pid, holds }); resolve({ how });
    };
    signal.addEventListener('abort', () => end('aborted'));
    setTimeout(() => end('timeout'), 110_000);
  }));

  probe(orca, 'flood', 'Q4', async (input) => {
    const p = { phase: 'r10', rate: 10, seconds: 300, kb: 20, ...(input || {}) };
    startFlood(orca, p);
    return { ok: true, evidence: { started: p } };
  });
  probe(orca, 'bigPost', 'Q4', async () => {
    for (const kib of [300, 250]) orca.panels.post('batch', { phase: 'big', seq: kib, t: Date.now(), pad: 'x'.repeat(kib * 1024 - 64) });
    return { ok: true, evidence: { posted: ['300 KiB', '250 KiB'] } };
  });
  probe(orca, 'panelReport', 'Q4', async () => {
    const phases = Object.fromEntries(Object.entries(flood).map(([k, f]) => {
      const got = panelLast?.phases?.[k];
      return [k, { ...f, delivered: got?.count ?? null, missing: got ? f.sent - got.count : null }];
    }));
    return { ok: !!panelLast && Object.values(phases).every((p) => p.rate > 20 || p.delivered === p.sent),
      evidence: { workerPid: process.pid, phases, panel: panelLast } };
  });
  probe(orca, 'deltaRate', 'Q4', async () => {
    const r = await deltaRate();
    return { ok: r.deltas > 0, evidence: r };
  });
  probe(orca, 'panelClose', 'Q4', async () => ({ ok: true, evidence: { now: Date.now(), pid: process.pid, holds, file: readJson(tmp('holds')) } }));
  probe(orca, 'sidebar', 'Q4', async () => ({ ok: true,
    evidence: await attempt(() => orca.host.call('commands.run', { action: 'sidebar.right.toggle' })) }));
  probe(orca, 'hostCalls', 'Q5', async () => hostCalls(orca));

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
