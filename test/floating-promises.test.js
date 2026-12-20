// P30-S05: no floating promise in src/ may reject unhandled. On Orca one worker hosts every project
// and one unhandled rejection kills it (research 25 Q3, `probe.rejection`), so every promise nobody
// awaits ends in `.catch(logRejection('<site>'))` (src/rejections.js). Two halves:
//  - FIXED: the sites the audit fixed must keep their catch — reverting any one fails here;
//  - three scanners over src/**/*.js catch the same shapes in new code: a `.then(` with no rejection
//    handler, a statement-level async IIFE with no `.catch(`, and a bare call to an `async` function
//    in a fire-and-forget position (a statement, `void`, a timer/listener arrow).
// A text scan, not a parser: comments and strings are skipped well enough for this codebase.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
function loadSrc(dir, into = new Map()) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) loadSrc(p, into);
    else if (e.name.endsWith('.js')) into.set(path.relative(SRC, p).replace(/\\/g, '/'), fs.readFileSync(p, 'utf8'));
  }
  return into;
}

// Blank comments (keeping offsets and newlines) so a `.then(` in prose is never scanned.
function stripComments(t) {
  return t.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, (m, pre) => pre + ' '.repeat(m.length - pre.length));
}

// The rest of the statement from i: stops at a depth-0 `;` or when the enclosing bracket closes.
function statementFrom(t, i) {
  let depth = 0;
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    if (c === '\'' || c === '"' || c === '`') { // skip a string
      for (j++; j < t.length && t[j] !== c; j++) if (t[j] === '\\') j++;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (--depth < 0) return t.slice(i, j); }
    else if (c === ';' && depth === 0) return t.slice(i, j);
  }
  return t.slice(i);
}
const lineOf = (t, i) => t.slice(0, i).split('\n').length;

// `.then(ok)` alone: the rejection floats. `.then(ok, onErr)` or a `.catch(` in the chain handles it.
function thenWithoutCatch(t) {
  const out = [];
  for (const m of t.matchAll(/\.then\(/g)) {
    const seg = statementFrom(t, m.index);
    if (seg.includes('.catch(')) continue;
    const args = statementFrom(t, m.index + m[0].length); // the then's own argument list
    let d = 0, twoArgs = false;
    for (const c of args) { if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--; else if (c === ',' && d === 0) twoArgs = true; }
    if (!twoArgs) out.push(lineOf(t, m.index));
  }
  return out;
}

// `(async () => { … })();` as a statement — its rejection goes nowhere unless the chain catches.
function asyncIifeWithoutCatch(t) {
  const out = [];
  for (const m of t.matchAll(/^[ \t]*\(async\b/gm)) {
    const open = m.index + m[0].indexOf('(');
    const body = statementFrom(t, open + 1); // up to the IIFE's closing paren
    if (!statementFrom(t, open + 1 + body.length + 1).includes('.catch(')) out.push(lineOf(t, m.index));
  }
  return out;
}

const asyncNames = (files) => new Set([...files.values()].flatMap((t) =>
  [...t.matchAll(/(?:^|[^\w$])async\s+(?:function\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1])));

// A call to an async function whose promise nobody takes: the call starts a statement (or follows an
// `if (…)`/`else`/`void`), or is a timer/listener arrow's body — and no `.catch(` follows it.
function floatingCalls(t, names) {
  const out = [];
  const lines = t.split('\n');
  lines.forEach((line, n) => {
    for (const m of line.matchAll(/([A-Za-z_$][\w$]*)\(/g)) {
      if (!names.has(m[1])) continue;
      const pre = line.slice(0, m.index).replace(/(?:[\w$]+(?:\(\))?\??\.)+$/, '').trimEnd();
      const callback = /=>$/.test(pre) && /\b(setTimeout|setImmediate|setInterval|on|once)\(/.test(line);
      if (!(pre === '' || /(^|[;{)])$|\b(else|void)$/.test(pre) || callback)) continue;
      const at = lines.slice(0, n).join('\n').length + (n ? 1 : 0) + m.index;
      if (!statementFrom(t, at).includes('.catch(')) out.push(n + 1);
    }
  });
  return out;
}

// Every site the P30-S05 audit fixed. Each string IS the fix; deleting its catch fails here.
const FIXED = [
  ['runner.js', "_runNext() { return this._runNextAsync().catch(logRejection('runner._runNext')); }"],
  ['runner.js', "return this._runStepAsync(stepId, report).catch(logRejection('runner._runStep'));"],
  ['runner.js', "return this._advanceAsync(stepId, gen).catch(logRejection('runner._advance'));"],
  ['usage.js', "_tick() { return this._tickAsync().catch(logRejection('usage._tick')); }"],
  ['usage.js', "killChild(p).catch(logRejection('usage.defaultFetch timeout kill'));"],
  ['codex.js', "killChild(e.child).catch(logRejection('codex.interrupt'));"],
  ['session.js', "})().catch(logRejection('session.start'));"],
  ['extension.js', "}).catch(logRejection('extension.refreshLanes'));"],
  ['extension.js', "answerAsk(m, p && p.path, post).catch(logRejection('extension.answerAsk'));"],
  ['extension.js', 'onDidReceiveMessage((m) => onMessage(m).catch(logRejection('],
];

const files = loadSrc(SRC);
const code = new Map([...files].map(([f, t]) => [f, stripComments(t.replace(/\r\n/g, '\n'))]));
const names = asyncNames(code);

test('every fire-and-forget site the audit fixed still ends in a logged catch', () => {
  for (const [f, s] of FIXED) assert.ok(files.get(f).includes(s), `${f} lost its catch: ${s}`);
});

test('no .then( in src/ without a rejection handler', () => {
  const bad = [...code].flatMap(([f, t]) => thenWithoutCatch(t).map((l) => `${f}:${l}`));
  assert.deepStrictEqual(bad, []);
});

test('no statement-level async IIFE in src/ without a .catch(', () => {
  const bad = [...code].flatMap(([f, t]) => asyncIifeWithoutCatch(t).map((l) => `${f}:${l}`));
  assert.deepStrictEqual(bad, []);
});

test('no async function in src/ is called fire-and-forget without a .catch(', () => {
  for (const n of ['killChild', 'answerAsk', 'gitState', '_runNextAsync', '_tickAsync']) assert.ok(names.has(n), n);
  const bad = [...code].flatMap(([f, t]) => floatingCalls(t, names).map((l) => `${f}:${l}`));
  assert.deepStrictEqual(bad, []);
});

test('the scanners flag the shapes they exist for (and pass the fixed forms)', () => {
  const n = new Set(['go']);
  assert.deepStrictEqual(thenWithoutCatch('a.then(() => {\n  b();\n});'), [1]);
  assert.deepStrictEqual(thenWithoutCatch('a.then(f).catch(g);\na.then(f, () => {});'), []);
  assert.deepStrictEqual(asyncIifeWithoutCatch('x;\n(async () => {\n  await y();\n})();'), [2]);
  assert.deepStrictEqual(asyncIifeWithoutCatch('(async () => {\n  await y();\n})().catch(log);'), []);
  assert.deepStrictEqual(floatingCalls('this.go();\nif (x) go();\nvoid go(p);\nsetTimeout(() => this.go(), 5);', n),
    [1, 2, 3, 4]);
  assert.deepStrictEqual(floatingCalls('await go();\nreturn go();\ngo().catch(log);\nconst p = go();', n), []);
});
