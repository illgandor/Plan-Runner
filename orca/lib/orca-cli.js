'use strict';
// The Orca CLI as seen from inside the worker (PLAN-30 §5, research 25 Q7). Order:
// ORCA_APP_RESOURCES_PATH\bin\orca.exe, then dirname(execPath)\resources\bin\orca.exe (the worker's
// execPath is Orca's own exe — Q7's winner), then `orca` on PATH. ORCA_CLI is not in the worker's
// env allowlist, so it is never consulted. Returns { cli, via } so the caller can log which won.
const fs = require('fs');
const path = require('path');

function resolveOrcaCli({ env = process.env, execPath = process.execPath, exists = fs.existsSync } = {}) {
  const candidates = [
    ['ORCA_APP_RESOURCES_PATH', env.ORCA_APP_RESOURCES_PATH && path.join(env.ORCA_APP_RESOURCES_PATH, 'bin', 'orca.exe')],
    ['execPath', path.join(path.dirname(execPath), 'resources', 'bin', 'orca.exe')],
  ];
  for (const [via, cli] of candidates) if (cli && exists(cli)) return { cli, via };
  return { cli: 'orca', via: 'PATH' };
}

module.exports = { resolveOrcaCli };
