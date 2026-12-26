// §Wait over (P33-S05, D-171): a run that ended on `WAIT <step>` is told ONCE when that step is done.
// It tells and stops there: it never starts a run and knows no runner. It needs no presence server —
// the news is git's, one quiet fetch a round. The shells own its life: a run ending on a wait starts
// one, and Start, Stop, a project change and shutdown stop it.
const { stepDoneElsewhere, gitIn } = require('./lanes');
const { logRejection } = require('./rejections');

const WAIT_EVERY_MS = 300000;
const FETCH_TIMEOUT_MS = 20000;

// Offline, no remote, a password needed → this round reads what the last fetch left.
const quietFetch = (cwd) => gitIn(cwd, { timeout: FETCH_TIMEOUT_MS })(['fetch', '--quiet']).catch(() => {});

// The first round runs at once: the step may be done already. The next is timed from the END of a
// round, so two never overlap. → { stop }
function startWaitWatch({ cwd, lane, step, onOver, everyMs = WAIT_EVERY_MS,
  fetch = quietFetch, isDone = stepDoneElsewhere, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let live = true, timer = null;
  const round = async () => {
    try {
      await fetch(cwd);
      if (!live || !(await isDone(cwd, lane, step)) || !live) return;
      live = false;
      onOver(step);
    } finally {
      if (live) timer = setTimer(tick, everyMs);
    }
  };
  const tick = () => { round().catch(logRejection('wait-watch.round')); };
  tick();
  return { stop() { live = false; clearTimer(timer); } };
}

const waitOverText = (step, lane) => `${step} is done — ${String(lane || '').trim() || 'this project'} can start`;

module.exports = { startWaitWatch, waitOverText, WAIT_EVERY_MS };
