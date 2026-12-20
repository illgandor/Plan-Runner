'use strict';
// The replay buffer (PLAN-30 §5, research 24 §2). The transcript lives only in the panel's DOM and
// Orca closes the page whenever it likes (research 22 P1–P2), so the worker keeps, per project,
// what rebuilds it: a latest-per-kind snapshot, the transcript log, and the cards still waiting on
// an answer. Worker memory only — a worker restart ends the step anyway.
const { merge } = require('./batcher');

const SNAPSHOT = ['config', 'settings', 'usage', 'splash', 'enabled', 'pause', 'status', 'presence', 'lanes'];
const LOGGED = new Set(['step-started', 'step-done', 'done', 'info', 'agentAnswer']);
const REQUESTS = new Set(['session:permission-request', 'session:dialog-request']);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const TRIMMED = { kind: 'info', text: '(earlier output trimmed)' };

const size = (item) => Buffer.byteLength(JSON.stringify(item));
const rid = (item) => item.payload && item.payload.requestId;
// A worker form (S16) waits like a card: pending under `form:<name>` until the panel answers it.
const formId = (name) => `form:${name}`;

// `seed` = session.pending(id): the cards already open when this buffer was made.
function createReplay({ seed = [] } = {}) {
  const snap = new Map();    // slot → item
  let log = [];              // [{ item, bytes }]
  let bytes = 0;
  let trimmed = false;
  const pending = new Map(); // requestId (or formId) → request item
  for (const e of seed) pending.set(rid(e), e);

  function reset() { log = []; bytes = 0; trimmed = false; }

  function push(item) {
    const last = log[log.length - 1];
    const m = last && merge(last.item, item); // deltas fold into the open block, as chat.js appends them
    if (m) { const n = size(m); bytes += n - last.bytes; last.item = m; last.bytes = n; return; }
    const n = size(item);
    log.push({ item, bytes: n });
    bytes += n;
    while (log.length > 1 && (log.length > MAX_ENTRIES || bytes > MAX_BYTES)) { bytes -= log.shift().bytes; trimmed = true; }
  }

  // Every item the panel is sent for this project passes through here, focused or not.
  function add(item) {
    if (!item) return;
    if (item.channel) {
      if (REQUESTS.has(item.channel)) pending.set(rid(item), item);
      if (item.channel === 'session:request-cancelled') pending.delete(rid(item));
      return push(item); // a cancelled card replays in place, then greys out like it did live
    }
    const k = item.kind;
    if (k === 'paused' || k === 'resumed') return void snap.set('pause', item);
    if (k === 'form') return void pending.set(formId(item.form), item); // one per name: a re-ask replaces it
    if (SNAPSHOT.includes(k)) return void snap.set(k, item);
    if (!LOGGED.has(k)) return; // mcp, mcpConfig, attached, __reload: answers to one page, never replayed
    if (k === 'step-started') reset();
    if (k === 'done') snap.delete('pause');
    push(item);
  }

  // The panel answered a card (or a form, by formId): it removed it itself, so it leaves the log too.
  function answer(requestId) {
    if (!pending.delete(requestId)) return;
    const i = log.findIndex((e) => e.item.channel && REQUESTS.has(e.item.channel) && rid(e.item) === requestId);
    if (i >= 0) bytes -= log.splice(i, 1)[0].bytes;
  }

  // Snapshot, then log, then every still-open card LAST — so a waiting approval is never invisible.
  function items() {
    const out = SNAPSHOT.map((k) => snap.get(k)).filter(Boolean);
    if (trimmed) out.push(TRIMMED);
    for (const { item } of log) if (!(REQUESTS.has(item.channel) && pending.has(rid(item)))) out.push(item);
    return out.concat([...pending.values()]);
  }

  return { add, answer, reset, items, stats: () => ({ entries: log.length, bytes, pending: pending.size, trimmed }) };
}

module.exports = { createReplay, formId, MAX_BYTES, MAX_ENTRIES };
