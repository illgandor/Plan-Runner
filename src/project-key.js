// Which project inside its repo — CONTRACTS §Project key (P33-S11, D-168/D-169).
// A project may sit in a subfolder, so its repo's remote no longer names it alone. At the repo's top every
// value but `top` is '' and each caller keeps the name it always used. Pure, vscode-free, never throws.
'use strict';
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');

// → { top, prefix, key, refKey }, all '' outside a git repo.
//   prefix — the project folder as git spells it, for `<ref>:<prefix>/PROGRESS.md`
//   key    — prefix in lower case, because Windows does not tell case apart
//   refKey — key made safe for a ref name; the hash keeps `a b` and `a-b` two projects
// Sync on purpose: one local rev-parse, no network, and presence.js needs the answer inside a tick. The limit is
// for a PC under full load: a subfolder project that gives up here would use the top project's names.
function projectKey(cwd, { exec = execFileSync } = {}) {
  let out = '';
  try {
    out = String(exec('git', ['rev-parse', '--show-toplevel', '--show-prefix'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }) || '');
  } catch { /* not a repo, or no git */ }
  const [top = '', shown = ''] = out.split(/\r?\n/); // at the top the second line is empty
  const prefix = shown.replace(/\/$/, '');
  const key = prefix.toLowerCase();
  const refKey = key && `${key.replace(/[^a-z0-9_-]/g, '-')}-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
  return { top, prefix, key, refKey };
}

module.exports = { projectKey };
