'use strict';
// The one worker → panel path (PLAN-30 §5, research 24 §3). Orca drops posts silently past
// 200 / 10 s per plugin or 256 KiB each (research 25 Q4), and one streaming turn alone is 20
// deltas/s, so every item queues here and leaves in one post per flush. Nothing is dropped by
// us: an empty bucket only delays. `dropped` counts what failed anyway (a throwing post, or a
// single item still over Orca's 256 KiB after truncation), because Orca's log ring forgets.

const FLUSH_MS = 100;
const MAX_BYTES = 192 * 1024;       // early flush; margin under Orca's 256 KiB per post
const MAX_ITEMS = 500;              // early flush; margin under Orca's 10,000 objects
const ORCA_MAX_BYTES = 256 * 1024;
const BUCKET = 150;                 // posts per BUCKET_MS; margin under Orca's 200
const BUCKET_MS = 10_000;
const FIELD_CAP = 64 * 1024;        // per string field, in UTF-8 bytes
const DELTAS = new Set(['text-delta', 'thinking']);

const size = (item) => Buffer.byteLength(JSON.stringify(item));

// Copy `v`, cutting any string over FIELD_CAP. The engine and ledger keep the full text.
function cut(v, st) {
  if (typeof v === 'string') {
    const n = Buffer.byteLength(v);
    if (n <= FIELD_CAP) return v;
    st.truncated++;
    return Buffer.from(v).subarray(0, FIELD_CAP).toString() +
      `\n… (truncated — ${Math.ceil((n - FIELD_CAP) / 1024)} KB more)`;
  }
  if (Array.isArray(v)) return v.map((x) => cut(x, st));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, st)]));
  return v;
}

// A text/thinking delta of the same session as `b` → one item whose text is the concatenation.
function merge(a, b) {
  const ma = a.channel === 'session:message' && a.payload && a.payload.msg;
  const mb = b.channel === 'session:message' && b.payload && b.payload.msg;
  if (!ma || !mb || !DELTAS.has(ma.type) || ma.type !== mb.type || a.payload.id !== b.payload.id) return null;
  const text = ma.text + mb.text;
  if (Buffer.byteLength(text) > FIELD_CAP) return null;
  return { ...a, payload: { ...a.payload, msg: { ...ma, text } } };
}

function createBatcher({ post, now, setTimer, log = console.error }) {
  const queue = [];                 // [{ item, bytes }]
  let bytes = 0;
  let timer = null;
  const sent = [];                  // post times inside the last BUCKET_MS
  const st = { posts: 0, items: 0, coalesced: 0, truncated: 0, dropped: 0 };

  const full = () => bytes >= MAX_BYTES || queue.length >= MAX_ITEMS;
  const schedule = () => { if (!timer) timer = setTimer(() => { timer = null; flush(); }, FLUSH_MS); };

  function token() {
    const t = now();
    while (sent.length && sent[0] <= t - BUCKET_MS) sent.shift();
    if (sent.length >= BUCKET) return false;
    sent.push(t);
    return true;
  }

  function take() {
    const out = [];
    let b = 0;
    while (queue.length && out.length < MAX_ITEMS && (!out.length || b + queue[0].bytes <= MAX_BYTES)) {
      const e = queue.shift();
      b += e.bytes; bytes -= e.bytes;
      out.push(e.item);
    }
    return { out, b };
  }

  // One post, then more only while the rest is still over an early-flush line and the bucket allows.
  function flush() {
    do {
      if (!queue.length || !token()) break;
      const { out, b } = take();
      if (b > ORCA_MAX_BYTES) { st.dropped += out.length; log(`[plan-runner] batcher: ${b} B item dropped`); continue; }
      try { post(out); st.posts++; st.items += out.length; }
      catch (e) { st.dropped += out.length; log('[plan-runner] batcher post failed:', (e && e.stack) || e); }
    } while (full());
    if (queue.length) schedule();
  }

  function push(item) {
    item = cut(item, st);
    const last = queue[queue.length - 1];
    const m = last && merge(last.item, item);
    if (m) {
      const n = size(m);
      bytes += n - last.bytes;
      last.item = m; last.bytes = n;
      st.coalesced++;
    } else {
      const n = size(item);
      queue.push({ item, bytes: n });
      bytes += n;
    }
    if (full()) flush(); else schedule();
  }

  return { push, stats: () => ({ queued: queue.length, queuedBytes: bytes, ...st }) };
}

module.exports = { createBatcher, merge, FLUSH_MS, MAX_BYTES, MAX_ITEMS, BUCKET, BUCKET_MS, FIELD_CAP };
