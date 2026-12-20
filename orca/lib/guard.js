'use strict';
// Every Orca entry point (panel handler, timer, event, sink) goes through guard() from day one:
// an uncaught throw or rejection in a worker callback must never take the worker down (22 W8).
// On failure it logs the label and returns { ok: false, error } — a diag/panel handler then
// answers with that instead of an opaque request failure; a timer or event ignores the return.

function fail(label, e, log) {
  log(`[plan-runner] ${label} failed:`, (e && e.stack) || e);
  return { ok: false, error: String((e && e.message) || e) };
}

function guard(fn, label, log = console.error) {
  return function guarded(...args) {
    try {
      const r = fn.apply(this, args);
      return r && typeof r.then === 'function' ? r.then((v) => v, (e) => fail(label, e, log)) : r;
    } catch (e) {
      return fail(label, e, log);
    }
  };
}

module.exports = { guard };
