// P30-S08: orca/lib/batcher.js — every number in PLAN-30 §5's batcher line, on a fake clock.
const test = require('node:test');
const assert = require('node:assert');
const B = require('../orca/lib/batcher.js');

function rig() {
  let t = 0;
  let timers = [];
  const posts = [];
  const logs = [];
  const b = B.createBatcher({
    post: (items) => posts.push({ at: t, items }),
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    log: (...a) => logs.push(a.join(' ')),
  });
  function advance(ms) {
    const end = t + ms;
    for (;;) {
      const due = timers.filter((h) => h.at <= end).sort((x, y) => x.at - y.at)[0];
      if (!due) break;
      timers = timers.filter((h) => h !== due);
      t = due.at; due.fn();
    }
    t = end;
  }
  return { b, posts, logs, advance, pending: () => timers.length };
}

const info = (text) => ({ kind: 'info', text });
const delta = (id, text, type = 'text-delta') => ({ channel: 'session:message', payload: { id, msg: { type, text } } });

test('the constants are §5\'s numbers', () => {
  assert.deepStrictEqual([B.FLUSH_MS, B.MAX_BYTES, B.MAX_ITEMS, B.BUCKET, B.BUCKET_MS, B.FIELD_CAP],
    [100, 192 * 1024, 500, 150, 10_000, 64 * 1024]);
});

test('100 ms: queued items leave in ONE post at the flush, none before, no timer when idle', () => {
  const r = rig();
  assert.strictEqual(r.pending(), 0);
  r.b.push(info('a')); r.b.push(info('b'));
  r.advance(99);
  assert.strictEqual(r.posts.length, 0);
  r.advance(1);
  assert.deepStrictEqual(r.posts, [{ at: 100, items: [info('a'), info('b')] }]);
  assert.strictEqual(r.pending(), 0);
});

test('500 items: the 500th push flushes at once; 501 split 500 + 1', () => {
  const r = rig();
  for (let i = 0; i < 501; i++) r.b.push(info(String(i)));
  assert.strictEqual(r.posts.length, 1);
  assert.strictEqual(r.posts[0].items.length, 500);
  assert.strictEqual(r.posts[0].at, 0);
  r.advance(100);
  assert.strictEqual(r.posts[1].items.length, 1);
});

test('192 KiB: early flush once the queue reaches it, and no post ever exceeds it', () => {
  const r = rig();
  const pad = 'x'.repeat(40 * 1024);
  for (let i = 0; i < 4; i++) r.b.push(info(pad));
  assert.strictEqual(r.posts.length, 0);               // 4 × ~40 KiB < 192 KiB
  r.b.push(info(pad));                                // 5 × ~40 KiB ≥ 192 KiB
  assert.strictEqual(r.posts.length, 1);
  for (const p of r.posts) assert.ok(Buffer.byteLength(JSON.stringify(p.items)) <= B.MAX_BYTES + 16);
  assert.strictEqual(r.posts[0].items.length, 4);      // the 5th would cross 192 KiB, so it waits
  r.advance(100);
  assert.strictEqual(r.posts[1].items.length, 1);
});

test('coalescing: consecutive same-session deltas merge; other sessions, kinds and types break it', () => {
  const r = rig();
  r.b.push(delta('s1', 'Hel')); r.b.push(delta('s1', 'lo'));
  r.b.push(delta('s2', '!'));
  r.b.push(delta('s2', 'hm', 'thinking')); r.b.push(delta('s2', 'm', 'thinking'));
  r.b.push(info('x'));
  r.b.push(delta('s1', 'a')); r.b.push(delta('s1', 'b'));
  r.advance(100);
  assert.deepStrictEqual(r.posts[0].items, [delta('s1', 'Hello'), delta('s2', '!'), delta('s2', 'hmm', 'thinking'),
    info('x'), delta('s1', 'ab')]);
  assert.strictEqual(r.b.stats().coalesced, 3);
});

test('coalescing never mutates the caller\'s item', () => {
  const r = rig();
  const first = delta('s1', 'a');
  r.b.push(first); r.b.push(delta('s1', 'b'));
  assert.strictEqual(first.payload.msg.text, 'a');
});

test('150 posts / 10 s: an empty bucket queues, never drops, and drains when the window slides', () => {
  const r = rig();
  for (let i = 0; i < 160 * 500; i++) r.b.push(info(String(i)));   // 160 full batches pushed at t=0
  assert.strictEqual(r.posts.length, 150);
  assert.strictEqual(r.b.stats().queued, 10 * 500);
  r.advance(9_900);
  assert.strictEqual(r.posts.length, 150);                          // still inside the window
  r.advance(200);
  assert.strictEqual(r.b.stats().queued, 0);
  const all = r.posts.flatMap((p) => p.items);
  assert.strictEqual(all.length, 160 * 500);
  assert.strictEqual(all[all.length - 1].text, String(160 * 500 - 1));
  assert.strictEqual(r.b.stats().dropped, 0);
  for (const p of r.posts) {                                       // no 10 s window ever held more than 150
    assert.ok(r.posts.filter((q) => q.at > p.at - 10_000 && q.at <= p.at).length <= 150);
  }
});

test('64 KiB: string fields are cut with the tail note, nested too, and counted', () => {
  const r = rig();
  const big = 'y'.repeat(64 * 1024 + 3000);
  const item = { channel: 'session:message', payload: { id: 's', msg: { type: 'tool-use', input: { content: big, list: [big] } } } };
  r.b.push(item);
  r.b.push(info('z'.repeat(64 * 1024)));                // exactly 64 KiB is kept whole
  r.advance(100);
  const items = r.posts.flatMap((p) => p.items);         // ~192 KiB together: may split across posts
  const got = items[0].payload.msg.input;
  assert.strictEqual(got.content, 'y'.repeat(64 * 1024) + '\n… (truncated — 3 KB more)');
  assert.strictEqual(got.list[0], got.content);
  assert.strictEqual(items[1].text.length, 64 * 1024);
  assert.strictEqual(item.payload.msg.input.content, big);   // the engine's copy is untouched
  assert.strictEqual(r.b.stats().truncated, 2);
});

test('drop count: a throwing post and an item still over 256 KiB are counted and logged', () => {
  let t = 0;
  let fail = true;
  const logs = [];
  const timers = [];
  const b = B.createBatcher({
    post: () => { if (fail) throw new Error('gone'); },
    now: () => t,
    setTimer: (fn) => timers.push(fn),
    log: (...a) => logs.push(a.join(' ')),
  });
  b.push(info('a')); timers.shift()();
  assert.strictEqual(b.stats().dropped, 1);
  fail = false;
  const many = {};                                      // 5 fields × 64 KiB: each legal, the item is not
  for (let i = 0; i < 5; i++) many['f' + i] = 'q'.repeat(64 * 1024);
  b.push(many);
  assert.strictEqual(b.stats().dropped, 2);
  assert.strictEqual(b.stats().posts, 0);
  assert.strictEqual(logs.length, 2);
});
