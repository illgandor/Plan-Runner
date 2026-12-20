'use strict';
// Panel visibility on Orca (PLAN-30 S14, D-043). Orca has no onDidChangeVisibility, and a closed
// page's held request never aborts (research 25 Q4 probe.panelClose), so the shown page pings every
// 20 s: any ping = visible, 45 s with none = hidden. onChange fires only on a real flip.
const HIDE_MS = 45000;

function createVisibility({ onChange = () => {}, hideMs = HIDE_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let visible = false, timer = null;
  function hide() { timer = null; visible = false; onChange(false); }
  function ping() {
    if (timer) clearTimer(timer);
    timer = setTimer(hide, hideMs);
    if (!visible) { visible = true; onChange(true); }
  }
  return { ping, visible: () => visible };
}

module.exports = { createVisibility, HIDE_MS };
