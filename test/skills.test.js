// Skill install lands the bundled twins in BOTH engines' skill dirs (P01-S07). We redirect
// each engine's home via its own override (CLAUDE_CONFIG_DIR / CODEX_HOME) into temp dirs so
// the test touches no real ~/.claude or ~/.codex. Stdlib only, spends no usage.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const skills = require('../src/skills');
const { CODEX_CAPS } = require('../src/codex');

function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pr-skills-')); }
function withHomes(fn) {
  const claude = tmpHome(), codex = tmpHome();
  const save = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.CODEX_HOME = codex;
  try { return fn(claude, codex); }
  finally {
    if (save.c === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = save.c;
    if (save.x === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = save.x;
  }
}
const has = (root, name) => fs.existsSync(path.join(root, 'skills', name, 'SKILL.md'));

test('install lands master-plan + next-step in BOTH ~/.claude and ~/.codex', () => {
  withHomes((claude, codex) => {
    const res = skills.install();
    for (const name of skills.REQUIRED) {
      assert.ok(has(claude, name), `claude missing ${name}`);
      assert.ok(has(codex, name), `codex missing ${name}`);
    }
    // every result is an install (fresh temp homes), tagged by engine
    assert.ok(res.every((r) => r.action === 'installed'), JSON.stringify(res));
    assert.deepStrictEqual([...new Set(res.map((r) => r.engine))].sort(), ['claude', 'codex']);
  });
});

test('the codex twin ships its references/ subtree, not just SKILL.md', () => {
  withHomes((claude, codex) => {
    skills.install();
    assert.ok(fs.existsSync(path.join(codex, 'skills', 'master-plan', 'references')),
      'codex master-plan twin should carry its references/ subtree');
  });
});

test('install-if-missing keeps an existing copy; force overwrites', () => {
  withHomes((claude) => {
    skills.install();
    const f = path.join(claude, 'skills', 'next-step', 'SKILL.md');
    fs.writeFileSync(f, 'CUSTOMIZED');
    skills.install();                       // no force → keep
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'CUSTOMIZED');
    skills.install({ force: true });        // force → overwrite from bundle
    assert.notStrictEqual(fs.readFileSync(f, 'utf8'), 'CUSTOMIZED');
  });
});

test('a forced overwrite backs the previous copy up OUTSIDE skills/ (skill dirs are not in git)', () => {
  withHomes((claude) => {
    skills.install();
    const dir = path.join(claude, 'skills', 'next-step');
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'HAND-EDITED');
    fs.writeFileSync(path.join(dir, 'scratch.md'), 'local note');   // a file the bundle lacks
    skills.install({ force: true });
    const bak = path.join(claude, 'plan-runner-skill-backups', 'next-step');
    assert.notStrictEqual(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), 'HAND-EDITED');
    assert.strictEqual(fs.readFileSync(path.join(bak, 'SKILL.md'), 'utf8'), 'HAND-EDITED',
      'the overwritten copy must be recoverable');
    assert.ok(fs.existsSync(path.join(bak, 'scratch.md')), 'backup keeps unbundled files too');
    assert.ok(!fs.existsSync(path.join(dir, 'scratch.md')), 'a forced install is a clean replace');
    // the bug this guards: anything with a SKILL.md under skills/ registers AS a skill,
    // so a backup parked there shows up as a second, stale copy of the skill.
    const stray = fs.readdirSync(path.join(claude, 'skills'))
      .filter((d) => !skills.REQUIRED.includes(d));
    assert.deepStrictEqual(stray, [], `no extra dirs may appear under skills/: ${stray}`);
  });
});

test('CODEX_MODELS is refreshed to the gpt-5.6 tier (sol/terra/luna) plus (default)', () => {
  assert.strictEqual(CODEX_CAPS.models[0], '(default)');
  for (const tier of ['sol', 'terra', 'luna']) {
    assert.ok(CODEX_CAPS.models.includes(`gpt-5.6-${tier}`), `missing gpt-5.6-${tier}`);
  }
  // the retired gpt-5 generation is gone from the picker
  assert.ok(!CODEX_CAPS.models.includes('gpt-5-codex') && !CODEX_CAPS.models.includes('gpt-5'));
});

// P33-S07: VS Code and Orca each refresh on an update. The second must not push the owner's edited
// copy out of the one backup slot by parking the copy the first had just installed.
test('a second forced install leaves an identical copy, and the backup, alone', () => {
  withHomes((claude) => {
    skills.install();
    fs.writeFileSync(path.join(claude, 'skills', 'next-step', 'SKILL.md'), 'HAND-EDITED');
    skills.install({ force: true });
    fs.mkdirSync(path.join(claude, 'skills', 'master-plan', 'scripts', '__pycache__')); // Python's, not an edit
    const again = skills.install({ force: true });
    assert.ok(again.every((r) => r.action === 'kept'), JSON.stringify(again));
    assert.strictEqual(fs.readFileSync(path.join(claude, 'plan-runner-skill-backups', 'next-step', 'SKILL.md'), 'utf8'),
      'HAND-EDITED');
    // An edit in a subfolder is a difference too.
    fs.appendFileSync(path.join(claude, 'skills', 'master-plan', 'scripts', 'plan_check.py'), '# mine');
    assert.deepStrictEqual(skills.install({ force: true }).filter((r) => r.action === 'updated'),
      [{ engine: 'claude', name: 'master-plan', action: 'updated' }]);
  });
});

// P33-S14: a project may sit in a subfolder of its repo, so no skill text may send a session to the repo's top.
test('both next-step twins work in the project folder and never stage the whole repo', () => {
  for (const dir of ['skills', 'skills-codex']) {
    const root = path.join(__dirname, '..', 'resources', dir);
    const next = fs.readFileSync(path.join(root, 'next-step', 'SKILL.md'), 'utf8');
    assert.ok(next.match(/project folder/g).length >= 3, dir);
    assert.deepStrictEqual([...new Set(next.match(/git (add|status)[^`]*/g))].sort(), ['git add -- .', 'git status -- .'], dir);
    assert.doesNotMatch(next, /git commit -\w*a/, dir);
    for (const f of ['next-step/SKILL.md', 'master-plan/SKILL.md', 'master-plan/references/templates.md',
      'master-plan/references/conversion-rules.md']) {
      assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /(repo|project)[ -]root/i, `${dir}/${f}`);
    }
  }
});

// P33-S07: the Orca build bundles skills.js into the plugin root, BESIDE resources/ (not in a src/).
// It used to look one folder up, find nothing, and answer "already up to date".
test('in the Orca plugin layout the bundled skills are found', () => {
  const root = tmpHome();
  try {
    fs.copyFileSync(path.join(__dirname, '..', 'src', 'skills.js'), path.join(root, 'skills.js'));
    fs.cpSync(path.join(__dirname, '..', 'resources'), path.join(root, 'resources'), { recursive: true });
    withHomes((claude, codex) => {
      const res = require(path.join(root, 'skills.js')).install({ force: true });
      assert.ok(res.every((r) => r.action === 'updated'), JSON.stringify(res));
      for (const name of skills.REQUIRED) assert.ok(has(claude, name) && has(codex, name), name);
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
