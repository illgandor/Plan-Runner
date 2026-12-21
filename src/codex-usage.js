// codexFetch — the Codex half of the usage meter (P16-S07 · CONTRACTS §Usage sources).
//
// Two sources, in order (P31-S03 · D-152): `codex app-server`'s JSON-RPC `account/rateLimits/read`
// is a LIVE query, so it is asked first; the rollout file — the limits Codex writes to disk every
// turn — is the fallback when the app-server can't answer (not installed, timed out, RPC error).
// Both parse through one pure window mapper, tested against real recorded payloads.
//
// The resolved shape is byte-for-byte the one `defaultFetch` resolves (§Usage snapshot), so this
// drops straight into `UsageService`'s existing `fetch` constructor seam at S08. NOTHING wires it
// yet — this step is deliberately inert. Every line here is Codex-only and no line of it can alter
// Claude's poll path (D-074).
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { findCodex } = require('./codex-path');
const { killChild } = require('./kill');
const { logRejection } = require('./rejections');

// Trap 1 (§Usage sources): `primary`/`secondary` are POSITIONAL and swap roles between sessions —
// measured on this box, one file carries the weekly in `primary` and another in `secondary`. The
// meter is therefore chosen by `window_minutes` and NEVER by key position. A window that is neither
// value is ignored, never guessed into a meter. `__proto__: null` so an exotic window_minutes
// (`"constructor"`) can't resolve through the prototype into a truthy non-meter.
const WINDOW_METER = { __proto__: null, 300: 'session', 10080: 'week' };

// Every failure mode — no directory, no rollout file, unreadable file, unparseable lines, no
// `rate_limits`, no recognised window — yields the SAME "no reading" the poll's error path yields.
// UsageService treats `{ error }` as transient: last-good is kept, the meter never blanks, the gate
// never pauses on it. Never a zero (a zero is a claim), never a throw.
const noReading = (why) => ({ error: `codex usage: ${why}` });

// Trap 2 (§Usage sources): `resets_at` is unix SECONDS; the snapshot's clock is epoch ms.
function resetMs(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : null;
}

// Pure: one rollout file's text → the poll's resolution shape. Scans BACKWARDS so the LAST record
// carrying `rate_limits` wins (a rollout accumulates one per turn; the first is the oldest reading
// in the file). A line that doesn't parse is skipped, not fatal — the final line of a live rollout
// is routinely torn mid-write, and one torn line must not cost the whole reading.
function parseRollout(text) {
  const lines = String(text || '').split('\n');
  let limits = null;
  for (let i = lines.length - 1; i >= 0 && !limits; i--) {
    const line = lines[i];
    if (!line.includes('rate_limits')) continue; // cheap reject; most lines are transcript content
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const r = j && j.payload && j.payload.rate_limits;
    if (r && typeof r === 'object') limits = r;
  }
  if (!limits) return noReading('no rate_limits recorded in the newest rollout');

  return toReading([limits.primary, limits.secondary].map((w) => w && typeof w === 'object' &&
    { mins: w.window_minutes, pct: w.used_percent, resets: w.resets_at }),
  'no 5-hour or weekly window in the newest rollout');
}

// Pure: windows normalised to `{ mins, pct, resets }` → the poll's resolution shape. Both sources
// land here, so Trap 1 (meter by minutes, never by position) is enforced in exactly one place.
function toReading(windows, why) {
  const out = { session: null, week: null, fable: null, sessionResetsAt: null, weekResetsAt: null };
  let got = false;
  for (const w of windows) {
    const meter = w ? WINDOW_METER[w.mins] : null;
    if (!meter || typeof w.pct !== 'number' || !Number.isFinite(w.pct)) continue;
    // `used_percent` is USED, not remaining (observed to 13.0) — the same sense as Claude's `%`, so
    // it maps straight across. Rounded only because Claude's readings are whole percents and both
    // engines feed one renderer and one `pct >= limit` comparison.
    out[meter] = Math.round(w.pct);
    out[meter === 'session' ? 'sessionResetsAt' : 'weekResetsAt'] = resetMs(w.resets);
    got = true;
  }
  // `fable` stays null and no `fableLabel` is returned: there is no per-model window on Codex at all
  // (D-075 — `limit_id` "codex", `limit_name` and `individual_limit` null in 223/223 records), and
  // returning no label leaves UsageService's own `fableLabel` untouched.
  return got ? out : noReading(why);
}

// Pure: an `account/rateLimits/read` result → the same shape. Same windows as the rollout, camelCase
// (`windowDurationMins`/`usedPercent`/`resetsAt`, still unix seconds) — see the recorded fixture.
function parseAppServer(result) {
  const r = result && result.rateLimits;
  if (!r || typeof r !== 'object') return noReading('app-server returned no rateLimits');
  return toReading([r.primary, r.secondary].map((w) => w && typeof w === 'object' &&
    { mins: w.windowDurationMins, pct: w.usedPercent, resets: w.resetsAt }),
  'no 5-hour or weekly window from app-server');
}

// The live query: spawn `codex app-server`, `initialize` → `initialized` → `account/rateLimits/read`
// over newline-delimited JSON-RPC on stdio, then kill the child whatever happened. Never rejects;
// every failure is a no-reading, which codexFetch turns into the rollout fallback. Seams: exe, spawn.
function appServerFetch({ exe = findCodex(), spawn = cp.spawn, timeoutMs = 5000 } = {}) {
  if (!exe) return Promise.resolve(noReading('codex not found'));
  return new Promise((resolve) => {
    let child, done = false, buf = '';
    const finish = (r) => {
      if (done) return;
      done = true; clearTimeout(timer); resolve(r);
      killChild(child).catch(logRejection('codex-usage.appServer'));
    };
    const timer = setTimeout(() => finish(noReading('app-server timed out')), timeoutMs);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch { /* exit reports it */ } };
    try {
      child = spawn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) { return finish(noReading(`app-server spawn failed: ${e.message}`)); }
    child.once('error', (e) => finish(noReading(`app-server spawn failed: ${e.message}`)));
    child.once('exit', () => finish(noReading('app-server exited before answering')));
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          if (m.error) return finish(noReading(`app-server initialize: ${m.error.message || 'error'}`));
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (m.id === 2) {
          return finish(m.error ? noReading(`app-server rateLimits: ${m.error.message || 'error'}`)
            : parseAppServer(m.result));
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'plan-runner', version: '0' } } });
  });
}

// Codex files rollouts under `<y>/<m>/<d>/`, but a session opened yesterday keeps being appended to
// today — so "newest" is mtime, not the path's date. Returns null rather than throwing when the
// tree doesn't exist (a machine that has never run Codex is a normal state, not an error).
async function newestRollout(dir) {
  let names;
  try { names = await fs.promises.readdir(dir, { recursive: true }); } catch { return null; }
  let best = null, bestAt = -1;
  for (const n of names) {
    if (!/(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(n)) continue;
    const file = path.join(dir, n);
    let at;
    try { at = (await fs.promises.stat(file)).mtimeMs; } catch { continue; }
    if (at > bestAt) { bestAt = at; best = file; }
  }
  return best;
}

// The fetcher itself — same signature contract as `defaultFetch`: takes options, resolves a reading
// or an `{ error }`, and never rejects. App-server first, rollout second (D-152). `sessionsDir` and
// `appServer` are test seams: naming a rollout dir asks for the rollout, so the live query is off
// unless a test hands one in.
// Ceiling: the whole newest file is read to reach its last record. Rollouts are turn logs (a few MB
// at worst) and this runs once per `pollSec`; a tail-read is the upgrade if that ever bites.
async function codexFetch({ home = os.homedir(), sessionsDir, appServer = sessionsDir ? null : appServerFetch } = {}) {
  if (appServer) {
    const live = await appServer();
    if (!live.error) return live;
  }
  const dir = sessionsDir || path.join(home, '.codex', 'sessions');
  const file = await newestRollout(dir);
  if (!file) return noReading('no rollout file yet — run one Codex turn');
  try {
    return parseRollout(await fs.promises.readFile(file, 'utf8'));
  } catch (e) {
    return noReading(`cannot read ${path.basename(file)}: ${e.message}`);
  }
}

module.exports = {
  codexFetch, appServerFetch, parseAppServer, parseRollout, newestRollout, resetMs, WINDOW_METER,
};
