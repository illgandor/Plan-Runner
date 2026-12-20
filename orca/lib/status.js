'use strict';
// The status bar on Orca (PLAN-30 §5, research 24 §1): the FOCUSED project's state as icon + tone,
// `+N` when other projects have a run going. The item is load-bearing — it keeps the worker resident
// (22 W2) — so it is only ever updated, never hidden. Limits: text ≤ 64, tooltip ≤ 256 (22 H5).

const TOGGLE = 'Toggle Plan Runner auto-run for this workspace';

// rec = the focused project's record (or null); `others` = other projects with a run going.
function statusItem(rec, others = 0) {
  const s = (rec && rec.status) || {};
  let it;
  if (!rec) it = { text: 'Plan Runner', icon: 'rocket', tone: 'neutral', tooltip: 'Open a master-plan project folder' };
  else if (!rec.state.enabled) it = { text: 'Plan Runner: Off', icon: 'stop', tone: 'neutral', tooltip: TOGGLE };
  else if (s.state === 'needs-you') it = { text: `Plan Runner: ${s.step || ''} needs you`, icon: 'warning', tone: 'warning' };
  else if (s.state === 'paused') it = { text: 'Plan Runner: Paused', icon: 'pause', tone: 'warning' };
  else if (s.state === 'error') it = { text: 'Plan Runner: run errored', icon: 'error', tone: 'danger' };
  else if (rec.step) it = { text: `Plan Runner: On — ${rec.step}`, icon: 'activity', tone: 'success' };
  else it = { text: 'Plan Runner: On', icon: 'play', tone: 'accent', tooltip: TOGGLE };
  if (others > 0) it.text += ` +${others}`;
  return { id: 'status', text: it.text.slice(0, 64), icon: it.icon, tone: it.tone,
    tooltip: String(it.tooltip || s.detail || it.text).slice(0, 256) };
}

// One host call per real change: every runner event re-renders, most change nothing.
function createStatus({ update }) {
  let last = null;
  return {
    show(rec, others) {
      const item = statusItem(rec, others), key = JSON.stringify(item);
      if (key !== last) { last = key; update(item); }
    },
  };
}

module.exports = { statusItem, createStatus };
