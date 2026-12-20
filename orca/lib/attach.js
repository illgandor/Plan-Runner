'use strict';
// 📎 on Orca (PLAN-30 S13, research 24 §3): the frame has bytes, not paths, so host-shim.js sends
// each picked file as `attach.chunk` { name, seq, last, b64 } requests (≤ 48 KiB of base64), in
// order. seq 0 truncates, later chunks append; the last answers { path } → today's `attached`.
const fs = require('fs');
const path = require('path');

async function writeChunk(root, { name, seq, last, b64 } = {}) {
  const dir = path.resolve(root, '.plan-runner', 'attachments');
  const file = path.resolve(dir, String(name || ''));
  // A bare file name only: `..`, a sub-folder or an absolute path would land outside the folder.
  if (path.dirname(file) !== dir) throw new Error(`Refusing attachment name "${name}" — outside .plan-runner/attachments.`);
  await fs.promises.mkdir(dir, { recursive: true });
  const bytes = Buffer.from(String(b64 || ''), 'base64');
  await (seq === 0 ? fs.promises.writeFile(file, bytes) : fs.promises.appendFile(file, bytes));
  return last ? { path: file } : { ok: true };
}

module.exports = { writeChunk };
