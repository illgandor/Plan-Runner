// Step claims over git refs — "is anyone mid-flight on this step?", answered by the project's own
// remote with no server. (P18-S01, D-082, CONTRACTS §Claims; research 03 §2.2–§2.6, §6, §7)
//
// The ref is refs/claims/<STEP-ID> — or refs/claims-in/<refKey>/<STEP-ID> for a project in a subfolder of its
// repo (P33-S11, §Project key) — and its value is a UNIQUE PARENTLESS COMMIT over the empty tree.
// Both halves are load-bearing:
//   - a commit, not a blob: GitHub answers `fatal error in commit_refs` for a blob-valued ref (§2.3).
//   - parentless and payload-unique: a ref valued by a commit from the project's own history is
//     stolen by fast-forward — whoever is furthest ahead wins, which is no exclusivity at all (§2.1).
// Pure and vscode-free (the src/presence-id.js shape, A-P10-02) and it reads nothing from presence:
// a claim is decided by git alone (INV-4). Nothing calls this until P18-S02.
// Every export is async (P30-S04): a 20 s push may stall the one project waiting on it, never the
// whole process. The `exec` seam keeps the old sync exec's shape — (bin, args, opts) → stdout, throwing
// on non-zero with `stderr` attached — but may return a promise.
'use strict';
const { execFile } = require('child_process');

// Identical in every git repo, so no object has to be created for the tree.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Mirrors runner.js's FETCH_TIMEOUT_MS. An unreachable host takes 21.1s to fail and
// http.connectTimeout does NOT bound it — the timeout must be imposed by the caller (§6, E13/E13b).
const CLAIM_TIMEOUT_MS = 20000;

// The ONLY reliable signal that a push lost the race. The parenthetical is not stable — four
// phrasings were observed for one single condition (§2.4, enumerated in test/claims.test.js) —
// so the verdict keys on exit ≠ 0 PLUS this marker, never on the reason.
// Exit ≠ 0 with no marker is infrastructure (offline, auth, no origin) → `unreachable`, not `held`.
const REJECTED = /!\s*\[(?:remote\s+)?rejected\]/i;

// A lease git itself refused, seen on a release. Narrower than REJECTED on purpose: `[remote rejected]`
// on a delete is the host saying no (a ruleset, a hook), which says nothing about who holds the claim.
const LEASE_LOST = /!\s*\[rejected\]/i;

// `refKey` is projectKey(cwd).refKey, '' for a project at its repo's top. Every export takes it from its caller:
// left out, a subfolder project would read and write the claims of the one at the top.
const claimRef = (step, refKey) => `refs/${refKey ? `claims-in/${refKey}` : 'claims'}/${String(step || '').trim()}`;

// execFile with the sync exec's contract: resolves stdout, rejects with stdout/stderr on the error,
// and writes `input` to stdin (commit-tree reads the claim payload there). stdin is always ended,
// so no git command can sit waiting on it.
function execAsync(bin, args, { input, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, opts, (err, stdout, stderr) =>
      (err ? reject(Object.assign(err, { stdout, stderr })) : resolve(stdout)));
    child.stdin.on('error', () => {}); // git exiting before reading stdin is its own error, above
    child.stdin.end(input == null ? undefined : input);
  });
}

function gitIn(cwd, exec, timeout) {
  return async (args, input) => String(await exec('git', args, {
    cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout, windowsHide: true,
    // Never prompt for credentials: an unattended run must not block on a password dialog.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }) || '');
}

// exec rejects on non-zero; git push reports the rejection on stderr.
const output = (e) => `${(e && e.stderr) || ''}${(e && e.stdout) || ''}` || String((e && e.message) || e);

// One compare-and-swap: build the claim commit, then push it under a LEASE. The lease is the whole
// mechanism — `''` means "the ref must not exist" (a take), a sha means "the ref is still exactly
// this" (a self-reclaim, P18-S03). Both are `--force-with-lease`; an unleased overwrite is banned
// outright (§4.4), so this is the only place a claim ref is ever written.
async function cas(cwd, { step, refKey, driver, host, ts, breaker, reason } = {}, lease = '',
  { exec = execAsync, timeout = CLAIM_TIMEOUT_MS, now = () => new Date().toISOString() } = {}) {
  const ref = claimRef(step, refKey);
  const git = gitIn(cwd, exec, timeout);
  // The two extra lines appear on a BREAK only (P18-S04) — so a claim read back says not just who
  // holds it but that it was taken by hand, by whom, and why.
  const payload = `claim ${step}\ndriver: ${driver || ''}\nhost: ${host || ''}\nts: ${ts || now()}\n`
    + (breaker ? `breaker: ${breaker}\nreason: ${reason}\n` : '');
  let sha;
  try {
    sha = (await git(['commit-tree', EMPTY_TREE], payload)).trim();
  } catch (e) {
    return { verdict: 'unreachable', ref, sha: null, detail: output(e) };
  }
  try {
    // `--force-with-lease=<ref>:<lease>`. Empty lease = "the ref must not exist": it refuses even
    // when the local ref is stale, and succeeds on a free step (E8b). Belt-and-braces over the
    // unique-value rule, never a substitute for it. An UNLEASED overwrite is banned outright (§4.4): the
    // remote does not protect a claim ref, so the mechanism's integrity rests on never issuing one.
    await git(['push', `--force-with-lease=${ref}:${lease}`, 'origin', `${sha}:${ref}`]);
    return { verdict: 'taken', ref, sha, detail: '' };
  } catch (e) {
    const detail = output(e);
    return { verdict: REJECTED.test(detail) ? 'held' : 'unreachable', ref, sha, detail };
  }
}

// take → exactly one of 'taken' | 'held' | 'unreachable'. The CAS push IS the read: a clean exit
// means the step was free, so the happy path costs one round trip and never calls holder() (06 §2.2,
// which measured 422.4 ms saved per successful start).
const take = (cwd, payload, opts) => cas(cwd, payload, '', opts);

// Self-reclaim (§4.3, P18-S03): the SAME driver on the SAME host meeting its own claim — a run that
// died mid-step. Automatic and silent, because there is no ambiguity for a human to resolve and no
// TTL to guess. Leased on the sha JUST OBSERVED, so it stays atomic against a racing writer: a claim
// that genuinely changed hands between the read and this push is REFUSED (`held`), never stolen.
// The other driver's claim can only ever be taken by the human break command (§4.4).
const reclaim = (cwd, payload, sha, opts) => cas(cwd, payload, String(sha || ''), opts);

// The break (§4.3's second bullet, §4.4, P18-S04): the ONLY way the OTHER driver's claim ever
// changes hands. Deliberate, attributed and human-initiated — it is reached from a command and from
// nowhere else, which is what leaves an unattended run unable to steal (INV-8).
// Still leased, on the sha the human was just shown: a claim that changed hands while they were
// deciding comes back `held`, not stolen. A bare `--force` stays banned even here (§4.4).
// No reason, or no breaker to attribute it to, is no break — an unattributed force-update IS the
// silent steal the mechanism exists to prevent, so this refuses before it touches git.
async function breakClaim(cwd, { step, refKey, driver, host, reason } = {}, sha, opts) {
  const why = String(reason || '').trim();
  const who = String(driver || '').trim();
  if (!why || !who) {
    return { verdict: 'refused', ref: claimRef(step, refKey), sha: null,
      detail: `A break needs ${who ? 'a reason' : 'an identity and a reason'} — an unattributed `
        + 'force-update is a silent steal (§4.4).' };
  }
  return cas(cwd, { step, refKey, driver: who, host, breaker: who, reason: why }, String(sha || ''), opts);
}

// Release is a ref delete (§2.6) LEASED on the sha this run took or reclaimed (P33-S01): after a break,
// or a second window's reclaim, the ref holds someone else's claim and the delete is refused → `lost`.
// Any other failed delete is NOT fatal — it degrades to the stale claim of §4.3, which the holder
// reclaims automatically on its next run. No sha → an empty lease, which git refuses on a live ref.
async function release(cwd, step, sha, { refKey, exec = execAsync, timeout = CLAIM_TIMEOUT_MS } = {}) {
  const ref = claimRef(step, refKey);
  try {
    await gitIn(cwd, exec, timeout)(['push', `--force-with-lease=${ref}:${sha || ''}`, 'origin', `:${ref}`]);
    return { released: true, ref, detail: '' };
  } catch (e) {
    const detail = output(e);
    return { released: false, ...(LEASE_LOST.test(detail) && { lost: true }), ref, detail };
  }
}

function parsePayload(body) {
  const field = (k) => {
    const m = new RegExp(`^${k}:\\s*(.*)$`, 'mi').exec(body || '');
    return m && m[1].trim() ? m[1].trim() : null;
  };
  return { driver: field('driver'), host: field('host'), ts: field('ts') };
}

// Who holds it, and since when. Called ONLY on a `held` verdict — never on the happy path.
// `ls-remote` needs no fetch, no working tree and no checkout (~0.25s, §2.5). Claim refs are outside
// the default refspec, so reading the PAYLOAD needs the explicit one; if that fetch fails we still
// name the sha rather than going silent — a refusal must say what it saw (INV-7).
// Three answers: the claim · `null` = no claim · `{ unreachable: true, step, ref }` = could not read.
async function holder(cwd, step, { refKey, exec = execAsync, timeout = CLAIM_TIMEOUT_MS } = {}) {
  const ref = claimRef(step, refKey);
  const git = gitIn(cwd, exec, timeout);
  let sha = '';
  try {
    sha = ((await git(['ls-remote', 'origin', ref])).split(/\s/)[0] || '').trim();
  } catch { return { unreachable: true, step, ref }; }
  if (!sha) return null; // the claim was released between the rejection and this read
  let body = '';
  try {
    await git(['fetch', '--quiet', 'origin', `+${ref}:${ref}`]);
    body = await git(['cat-file', 'commit', sha]);
  } catch { /* the sha alone still identifies the claim */ }
  return { step, ref, sha, ...parsePayload(body) };
}

// Why a break stops at the holder read, or null when there is a claim to break. One wording, both shells.
function nothingToBreak(step, h) {
  if (!h) return `No claim on ${step} — nothing to break.`;
  return h.unreachable ? `Could not reach the remote to read the claim on ${step} — nothing was broken.` : null;
}

module.exports = { take, reclaim, breakClaim, release, holder, nothingToBreak, claimRef, EMPTY_TREE, CLAIM_TIMEOUT_MS };
