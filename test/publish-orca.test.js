// The orca branch publisher (P30-S19): real git against a throwaway bare "origin", since the
// first real run is a release tag (S22) and plumbing mistakes would only show there.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { publish, commitMessage, missingFiles } = require('../scripts/publish-orca');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function rig() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-orca-'));
  const bare = path.join(tmp, 'origin.git');
  const root = path.join(tmp, 'repo');
  git(tmp, 'init', '-q', '--bare', bare);
  git(tmp, 'init', '-q', root);
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'remote', 'add', 'origin', bare);
  const dist = path.join(root, 'orca', 'dist');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dist, rel)), { recursive: true });
    fs.writeFileSync(path.join(dist, rel), text);
  };
  const version = (v) => fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: v }));
  const branch = () => git(bare, 'log', '--format=%H %P|%s', 'orca').split('\n');
  return { tmp, bare, root, dist, write, version, branch, log: () => {} };
}

test('message and required root files', () => {
  assert.strictEqual(commitMessage('0.7.0'), 'orca: v0.7.0');
  assert.deepStrictEqual(missingFiles(['orca-plugin.json', 'main.mjs', 'panel/index.html']), []);
  assert.deepStrictEqual(missingFiles(['orca-plugin.json', 'dist/main.mjs']), ['main.mjs'], 'root only');
});

test('first publish makes the orphan branch; the next fast-forwards; a rerun adds nothing', () => {
  const r = rig();
  try {
    r.version('1.0.0');
    r.write('orca-plugin.json', '{"version":"1.0.0"}');
    r.write('main.mjs', 'v1');
    r.write('panel/index.html', '<p>');
    const a = publish({ root: r.root, log: r.log });
    assert.strictEqual(a.pushed, true);
    assert.strictEqual(a.parent, null);
    assert.deepStrictEqual(r.branch(), [`${a.commit} |orca: v1.0.0`], 'one parentless commit');
    assert.deepStrictEqual(git(r.bare, 'ls-tree', '-r', '--name-only', 'orca').split('\n'),
      ['main.mjs', 'orca-plugin.json', 'panel/index.html'], 'the root is dist itself');

    r.version('1.0.1');
    r.write('main.mjs', 'v2');
    const b = publish({ root: r.root, log: r.log });
    assert.deepStrictEqual(r.branch(), [`${b.commit} ${a.commit}|orca: v1.0.1`, `${a.commit} |orca: v1.0.0`]);

    const c = publish({ root: r.root, log: r.log });
    assert.strictEqual(c.pushed, false, 'same tree → no empty release commit');
    assert.strictEqual(r.branch().length, 2);
  } finally {
    fs.rmSync(r.tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('--dry-run lists the files and pushes nothing; a broken build is refused', () => {
  const r = rig();
  try {
    r.version('1.0.0');
    r.write('orca-plugin.json', '{}');
    r.write('main.mjs', 'x');
    const lines = [];
    const d = publish({ root: r.root, dryRun: true, log: (s) => lines.push(s) });
    assert.strictEqual(d.pushed, false);
    assert.match(lines.join('\n'), /^main\.mjs\norca-plugin\.json\ndry run: would push \w{7} "orca: v1\.0\.0"/);
    assert.strictEqual(git(r.bare, 'branch', '--list', 'orca'), '', 'nothing reached the remote');

    fs.rmSync(path.join(r.dist, 'main.mjs'));
    assert.throws(() => publish({ root: r.root, log: r.log }), /main\.mjs not at the root/);
    fs.rmSync(r.dist, { recursive: true });
    assert.throws(() => publish({ root: r.root, log: r.log }), /npm run build:orca/);
  } finally {
    fs.rmSync(r.tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
