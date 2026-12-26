// §Project key (P33-S11, D-168/D-169): which project inside its repo. Real git — the point is what git prints.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { projectKey } = require('../src/project-key');
const { measure, ROWS } = require('../scripts/subfolder-smoke');

// refKey is written out, never computed here: both drivers' PCs must build the same ref, release after release.
const API = { prefix: 'api', key: 'api', refKey: 'api-14c2529e' };
const DEEP = { prefix: 'apps/web', key: 'apps/web', refKey: 'apps-web-3b4e3efd' };
const SPACE = { prefix: 'Web App', key: 'web app', refKey: 'web-app-77ddbc1a' };

function repo() {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-key-')));
  execFileSync('git', ['init', '-q'], { cwd: top });
  for (const p of [API, DEEP, SPACE]) fs.mkdirSync(path.join(top, p.prefix), { recursive: true });
  return top;
}
const names = ({ prefix, key, refKey }) => ({ prefix, key, refKey });

test('the key: at the top, one level down, two levels down, with a space', () => {
  const top = repo();
  assert.deepStrictEqual(names(projectKey(top)), { prefix: '', key: '', refKey: '' });
  for (const p of [API, DEEP, SPACE]) assert.deepStrictEqual(names(projectKey(path.join(top, p.prefix))), p);
  for (const dir of [top, path.join(top, 'apps', 'web')]) assert.strictEqual(path.resolve(projectKey(dir).top), top);
});

test('the folder opened in another letter case is the same project', { skip: process.platform !== 'win32' && 'another case is another folder here' }, () => {
  assert.deepStrictEqual(names(projectKey(path.join(repo(), 'WEB APP'))), SPACE);
});

test('two folders that clean to one name keep two keys, and no key can break a ref name', () => {
  const at = (prefix) => projectKey('.', { exec: () => `C:/r\n${prefix}/\n` }).refKey;
  assert.strictEqual(new Set(['a b', 'a-b', 'a/b', 'a.b'].map(at)).size, 4);
  for (const p of ['a..b', 'x.lock', 'été', '~^:?*[']) assert.match(at(p), /^[a-z0-9_-]+$/, p);
});

test('outside a git repo, and with no git, all four are empty', () => {
  const none = { top: '', prefix: '', key: '', refKey: '' };
  assert.deepStrictEqual(projectKey(fs.mkdtempSync(path.join(os.tmpdir(), 'no-repo-'))), none);
  assert.deepStrictEqual(projectKey('.', { exec: () => { throw new Error('ENOENT'); } }), none);
});

// The real runner on a real two-project repo (scripts/subfolder-smoke.js). 2a two drivers, 2b one driver
// on one PC (it fails when any of take, reclaim, holder or release drops the key), 2c the claim still
// guards inside one project.
test('two projects in one repo run the same step id at once, and neither is refused', async () => {
  const rows = await measure(ROWS.filter((r) => ['2a', '2b', '2c', '3'].includes(r.n)));
  assert.strictEqual(rows.length, 4);
  for (const r of rows) assert.ok(r.ok, `${r.n} ${r.name}: ${r.error || r.saw}`);
});
