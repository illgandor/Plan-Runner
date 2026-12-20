'use strict';
// §In-extension UI — the ten planRunner.* keys the ⚙ popover reads/writes, with the
// package.json contribution bounds (host clamps writes to these). stopAtTime = "HH:MM"|"".
// No `vscode` here: the Orca shell's one-time settings import (research 24 §5) reuses it.
// The three presence* keys are deliberately absent — free strings with no bounds, never shown
// in the popover, and presenceToken is a secret (D-142).
const SETTING_SPEC = {
  pauseThresholdPct: { min: 10, max: 100, def: 90 },
  pauseWeekThresholdPct: { min: 10, max: 100, def: 90 },
  pauseFableThresholdPct: { min: 10, max: 100, def: 90 },
  usagePollSeconds: { min: 10, max: 3600, def: 60 },
  finalizeQuietSeconds: { min: 0, max: 600, def: 120 },
  maxTurns: { min: 0, max: 1000, def: 0 },
  maxStepsPerRun: { min: 0, max: 1000, def: 0 },
  stopAtTime: { time: true, def: '' },
  stallNotifySeconds: { min: 0, max: 3600, def: 0 },
  autoSkipQuestionSeconds: { min: 0, max: 3600, def: 0 },
};

/** The value to persist for `key`, clamped to its bounds; undefined = ignore the write
 *  (unknown key, non-numeric number, malformed HH:MM). */
function clampSetting(key, value) {
  const spec = Object.hasOwn(SETTING_SPEC, key) ? SETTING_SPEC[key] : null;
  if (!spec) return undefined;
  if (spec.time) {
    const v = String(value || '');
    return !v || /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? v : undefined;
  }
  const v = Math.round(Number(value));
  if (!Number.isFinite(v)) return undefined;
  return Math.max(spec.min, Math.min(spec.max, v));
}

module.exports = { SETTING_SPEC, clampSetting };
