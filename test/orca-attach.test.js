// P30-S13: orca/lib/attach.js — 📎 bytes from the Orca frame, written into .plan-runner/attachments/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeChunk } = require('../orca/lib/attach.js');
const { createRouter } = require('../orca/lib/router.js');

const CHUNK = 36 * 1024; // the shim's slice: 48 KiB of base64
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pr-attach-'));

async function upload(root, name, bytes, send = writeChunk) {
  let r;
  for (let seq = 0, off = 0; ; seq++, off += CHUNK) {
    const last = off + CHUNK >= bytes.length;
    r = await send(root, { name, seq, last, b64: bytes.subarray(off, off + CHUNK).toString('base64') });
    if (last) return r;
  }
}

test('chunks reassemble byte-exact, and the last one answers the path', async () => {
  const root = tmp();
  const bytes = crypto.randomBytes(CHUNK * 2 + 777); // three chunks, every byte value likely
  const r = await upload(root, 'blob.bin', bytes);
  assert.strictEqual(r.path, path.join(root, '.plan-runner', 'attachments', 'blob.bin'));
  assert.ok(fs.readFileSync(r.path).equals(bytes));
  // seq 0 truncates: a second, shorter upload of the same name replaces the first.
  const small = Buffer.from('second');
  await upload(root, 'blob.bin', small);
  assert.ok(fs.readFileSync(r.path).equals(small));
  // An empty file is still one chunk and still written.
  const e = await upload(root, 'empty.txt', Buffer.alloc(0));
  assert.strictEqual(fs.readFileSync(e.path).length, 0);
});

test('a name that would land outside .plan-runner/attachments is refused, and nothing is written', async () => {
  const root = tmp();
  for (const name of ['../x.txt', '../../x.txt', 'sub/x.txt', 'sub\\x.txt', path.join(root, 'x.txt'), '', '..'])
    await assert.rejects(writeChunk(root, { name, seq: 0, last: true, b64: 'aGk=' }), /Refusing attachment name/, name);
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('the router answers attach.chunk into the focused project, and refuses with none', async () => {
  const root = tmp(), handled = {};
  let focused = root;
  const orca = { commands: { register() {} }, panels: { handle: (n, fn) => { handled[n] = fn; } } };
  const router = createRouter({ orca, projects: { focused: () => focused }, post() {}, log() {},
    laneRefresher: () => async () => null });
  router.register();
  const r = await upload(null, 'a.md', Buffer.from('# hi'), (_, m) => handled['attach.chunk'](m));
  assert.strictEqual(fs.readFileSync(r.path, 'utf8'), '# hi');
  assert.ok(r.path.startsWith(root));
  focused = null;
  const none = await handled['attach.chunk']({ name: 'a.md', seq: 0, last: true, b64: '' });
  assert.deepStrictEqual(none, { ok: false, error: 'Open a project folder first.' });
});
