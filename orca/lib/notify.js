'use strict';
// OS notifications on Orca (PLAN-30 §5, research 24 §1): extension.js notify() per PROJECT, so a
// needs-you in an unfocused project is still heard. `notifications.show` has no level and no buttons
// (22 H6): the title names the project, the body is today's VS Code message, word for word.

function createNotify({ show }) {
  const last = new Map(); // path → dedupe key: a repeated transition never re-fires (extension.js lastNotify)

  function say(rec, key, body) {
    if (key && last.get(rec.path) === key) return;
    last.set(rec.path, key);
    show({ title: `Plan Runner — ${rec.name}`, body });
  }
  const rearm = (rec) => last.delete(rec.path);

  // extension.js ensureRunner()'s notify calls, for one project's runner.
  function wire(rec, runner, on) {
    on('status', (s) => {
      if (s.state === 'running' || s.state === 'finalizing') rearm(rec);
      else if (s.state === 'needs-you') say(rec, 'needs-you:' + s.step, `Plan Runner: ${s.detail || s.step + ' needs you'}`);
    });
    on('done', (d) => {
      if (d.state === 'done') say(rec, 'done', `Plan Runner: ${d.detail || 'run complete'}`);
      else if (d.state === 'error') say(rec, 'error', `Plan Runner: ${d.detail || 'run errored'}`);
    });
    on('stall', (s) => say(rec, 'stall:' + s.step, `Plan Runner: ${s.step} — no output for ${s.seconds}s (still running).`));
    on('paused', (d) => say(rec, 'paused', `Plan Runner paused — ${d.reason}`));
    on('resumed', () => rearm(rec));
  }

  // presence onHandoff (P20-S03): keyed on the step, so the dedupe covers a repeat.
  const handoff = (rec, step) =>
    say(rec, 'handoff:' + step, `Plan Runner: ${step} is free — the claim that blocked you has been released.`);

  return { say, wire, handoff };
}

module.exports = { createNotify };
