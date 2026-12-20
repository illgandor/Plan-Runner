// PLAN-29 spike worker. Throwaway — the port plan deletes orca/spike/.
// Probe protocol (PLAN-29 §5): every handler returns { ok, question, evidence, runtime, ms }.
// Bundled by `npm run build:spike` to orca/spike/dist/main.mjs (the manifest's `main`).
import os from 'os';
import crypto from 'crypto';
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

export default function activate(orca) {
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
