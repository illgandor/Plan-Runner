// Process-tree kill — the ONE place in src/ that spawns `taskkill` (P30-S02).
// SIGINT/SIGTERM don't reliably take down a Windows child's tree: codex.exe hung turns piled up,
// and the Orca spike (research 25 Q3) saw the Bash tool's tree outlive claude.exe as orphans.
// `taskkill /pid <pid> /t /f` kills the whole tree; POSIX falls back to SIGKILL on the one pid.
// Both functions resolve (never reject) once the kill has finished, so a caller can await many
// with Promise.all and know every tree is dead.
const { spawn } = require('child_process');

let spawnFn = spawn;
let platform = process.platform;
// Test seam: inject a fake spawn (and platform); no args restores the real ones.
function setSpawn(fn, plat) { spawnFn = fn || spawn; platform = plat || process.platform; }

// Resolves true once taskkill has exited, false if it couldn't run (caller may fall back).
function killTree(pid) {
  return new Promise((resolve) => {
    if (pid == null) return resolve(false);
    if (platform !== 'win32') {
      try { process.kill(pid, 'SIGKILL'); resolve(true); } catch { resolve(false); }
      return;
    }
    let p;
    try { p = spawnFn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }); }
    catch { return resolve(false); }
    p.once('error', () => resolve(false));
    p.once('exit', () => resolve(true));
  });
}

// Kill a ChildProcess and its tree; an unspawned child (no pid) or a failed taskkill → child.kill.
async function killChild(child) {
  if (!child) return;
  if (platform === 'win32' && child.pid != null && await killTree(child.pid)) return;
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

module.exports = { killTree, killChild, setSpawn };
