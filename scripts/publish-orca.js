#!/usr/bin/env node
// `node scripts/publish-orca.js [--dry-run]` (P30-S19, research 24 §7, PLAN-30 §5 "Publish"):
// commits orca/dist/ (built first by `npm run build:orca`) as ONE commit, `orca: vX.Y.Z`, on the
// orphan branch `orca` — the root `orca plugin install illgandor/Plan-Runner --ref orca` reads.
// Plumbing only (a throwaway index → write-tree → commit-tree, like src/claims.js): no temp worktree
// or clone exists, so there is nothing for research 25 Q7's EPERM to bite on. The push is a plain
// one, so the remote refuses anything but a fast-forward. --dry-run does all but the push.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BRANCH = 'orca';
const REQUIRED = ['orca-plugin.json', 'main.mjs'];

const commitMessage = (version) => `orca: v${version}`;
const missingFiles = (files) => REQUIRED.filter((f) => !files.includes(f));

function publish({ root, dist = path.join(root, 'orca', 'dist'), remote = 'origin', dryRun = false, log = console.log }) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!fs.existsSync(path.join(dist, 'orca-plugin.json'))) {
    throw new Error(`${dist} holds no build — run \`npm run build:orca\` first`);
  }
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const git = (args, opts = {}) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env, ...opts }).trim();

  const head = git(['ls-remote', '--heads', remote, BRANCH]).split('\n')
    .map((l) => l.split('\t')).find(([, ref]) => ref === `refs/heads/${BRANCH}`);
  const parent = head ? head[0] : null;
  if (parent) git(['fetch', '--no-tags', remote, `refs/heads/${BRANCH}`]); // commit-tree needs the object

  // The tree is dist's files exactly: -f because global excludes must not drop a shipped file.
  // autocrlf still normalises text to LF; safecrlf=false only mutes its per-file warning.
  const gitDir = git(['rev-parse', '--absolute-git-dir']);
  const index = path.join(os.tmpdir(), `orca-publish-${process.pid}-${Date.now()}.index`);
  let tree;
  try {
    const opts = { cwd: dist, env: { ...env, GIT_INDEX_FILE: index } };
    git(['-c', 'core.safecrlf=false', `--git-dir=${gitDir}`, `--work-tree=${dist}`, 'add', '-A', '-f', '.'], opts);
    tree = git([`--git-dir=${gitDir}`, 'write-tree'], opts);
  } finally {
    fs.rmSync(index, { force: true });
  }

  const files = git(['ls-tree', '-r', '--name-only', tree]).split('\n');
  const missing = missingFiles(files);
  if (missing.length) throw new Error(`refusing to publish: ${missing.join(', ')} not at the root of ${dist}`);
  log(files.join('\n'));

  const message = commitMessage(version);
  if (parent && git(['rev-parse', `${parent}^{tree}`]) === tree) {
    log(`${BRANCH} @ ${parent.slice(0, 7)} already holds this build — nothing to publish`);
    return { commit: parent, parent, files, pushed: false };
  }
  const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
  const from = parent ? `fast-forward from ${parent.slice(0, 7)}` : 'new orphan branch';
  if (dryRun) {
    log(`dry run: would push ${commit.slice(0, 7)} "${message}" to ${remote}/${BRANCH} (${from})`);
    return { commit, parent, files, pushed: false };
  }
  git(['push', remote, `${commit}:refs/heads/${BRANCH}`]);
  log(`pushed ${commit.slice(0, 7)} "${message}" to ${remote}/${BRANCH} (${from})`);
  return { commit, parent, files, pushed: true };
}

module.exports = { publish, commitMessage, missingFiles, BRANCH };

if (require.main === module) {
  try {
    publish({ root: path.join(__dirname, '..'), dryRun: process.argv.includes('--dry-run') });
  } catch (e) {
    console.error(`publish-orca: ${e.stderr || e.message}`);
    process.exit(1);
  }
}
