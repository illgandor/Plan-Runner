#!/usr/bin/env node
// Runs the Orca CLI with this script's argv and exits with its exit code (PLAN-29 §5).
// Resolution: env ORCA_CLI, then `orca` on PATH, then the per-user install's bundled CLI.
const { spawnSync } = require('child_process');
const path = require('path');

const args = process.argv.slice(2);
const candidates = [
  process.env.ORCA_CLI,
  'orca',
  process.env.LOCALAPPDATA &&
    path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
].filter(Boolean);

for (const cli of candidates) {
  const r = spawnSync(cli, args, { stdio: 'inherit' });
  if (r.error && r.error.code === 'ENOENT') continue;
  if (r.error) throw r.error;
  process.exit(r.status === null ? 1 : r.status);
}
console.error(`orca CLI not found (tried: ${candidates.join(', ')})`);
process.exit(127);
