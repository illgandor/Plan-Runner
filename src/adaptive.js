// Adaptive effort (P24-S03) — see planning/reference/CONTRACTS.md §Adaptive effort.
// A step heading that carries BOTH `[model: x]` and `[effort: y]` runs on its own model/effort
// instead of the dropdown (D-103), and steps up one tier at a time before it stops (D-105).
// Pure and vscode-free, like presence-id.js: fs + path only. The runner calls it; it calls nothing.
'use strict';
const fs = require('fs');
const path = require('path');

const TIERS = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const REASONS = ['errored', 'stuck', 'owner-retry']; // owner-retry: the panel's Retry (P31-S04)

// tier → the model id each provider takes (D-104). Codex has no fable, so opus is its top.
const MODELS = {
  claude: { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus[1m]', fable: 'fable' },
  codex: { haiku: 'gpt-5.6-luna', sonnet: 'gpt-5.6-terra', opus: 'gpt-5.6-sol', fable: 'gpt-5.6-sol' },
};

// §Clean-stop nudge (P28-S02, D-126): a clean unfinished stop is resumed ONCE on the same tier with
// this prompt, then waits. `unfinished` is no longer an escalation reason (old ledger rows still count
// in reachedTier, which never reads the reason).
const NUDGE_PROMPT = "Plan Runner: your turn ended but PROGRESS.md's NEXT pointer has not moved, so this step "
  + 'is not closed out. If the step is not finished, carry on and finish it, closing out exactly as the '
  + 'next-step skill requires. If you cannot finish without the owner (an owner-only action, a missing '
  + 'credential, an unruled decision, a question only the owner can answer), end your turn with a line '
  + 'that starts NEEDS OWNER: and the reason.';

// §Checkpoint (P28-S12, D-130): a turn ending on a `CHECKPOINT:` line restarts the same step in a
// FRESH window with this prompt (any step, tagged or not).
const CHECKPOINT_PROMPT = 'A fresh window is picking up this step after a checkpoint. Read the step and '
  + 'PROGRESS.md, then the checkpoint commit (git log -1: its body holds the last round\'s findings) and '
  + 'git diff since the step began, and carry on from there. Close out exactly as the next-step skill requires.';

// The pointer's leading step id — `P05-S71 — Pick the model` → `P05-S71` — or null (A-P24-03).
// One matcher for the heading lookup below and every claim call (P28-S01, §Claim scope).
function leadingStepId(pointer) {
  const m = /^(P\d+-S\d+[a-z]?)(?![\w-])/.exec(String(pointer || ''));
  return m ? m[1] : null;
}

const tag = (line, name) => (new RegExp(`\\[${name}:\\s*([^\\]\\s]+)\\s*\\]`).exec(line) || [])[1];

// The step NEXT names → its heading's tags, or null (untagged, half-tagged, unknown value, no plan
// holding the heading, any error). D-106: the heading line is the only thing it parses.
// `stepId` is the pointer as the runner read it — `P05-S03 — <title>` in a real PROGRESS.md — so
// only its leading id is used (A-P24-03). Of the `PLAN-<NN>-*.md` files, only those whose headings
// hold the step count (P26-S03): two or more → null, and `onClash(files)` is told which.
function stepTags(cwd, stepId, onClash) {
  const line = stepHeading(cwd, stepId, onClash);
  if (!line) return null;
  const model = tag(line, 'model');
    const effort = tag(line, 'effort');
  if (!TIERS.includes(model) || !EFFORTS.includes(effort)) return null;
  return { model, effort, ownerGate: tag(line, 'owner-gate') === 'yes' };
}

// The one heading lookup: the NEXT step's `#### [id]` line, or null (no id, no plan holding it, two
// plans holding it — `onClash(files)` is told which — or any error).
function stepHeading(cwd, stepId, onClash) {
  try {
    const id = leadingStepId(stepId);
    if (!id) return null;
    const dir = path.join(cwd, 'planning', 'plans');
    const head = `#### [${id}]`;
    const plan = id.slice(1, id.indexOf('-'));
    const hits = fs.readdirSync(dir).filter((f) => f.startsWith(`PLAN-${plan}-`) && f.endsWith('.md'))
      .map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).find((l) => l.startsWith(head))])
      .filter(([, l]) => l);
    if (hits.length > 1 && onClash) onClash(hits.map(([f]) => f));
    return hits.length === 1 ? hits[0][1] : null;
  } catch { return null; }
}

// §Owner steps (P28-S06, D-127): `[owner-gate: yes]` on the NEXT step's heading, tagged or not.
function ownerGated(cwd, stepId) {
  const line = stepHeading(cwd, stepId);
  return !!line && tag(line, 'owner-gate') === 'yes';
}

// tags → {model, effort} as the engine's provider takes them. Codex has no `max` effort.
function resolve(tags, engine) {
  const effort = engine === 'codex' && tags.effort === 'max' ? 'xhigh' : tags.effort;
  return { model: MODELS[engine === 'codex' ? 'codex' : 'claude'][tags.model], effort };
}

// The next tier whose model actually differs, effort raised to at least `high`; null at the top.
function stepUp(tags, engine) {
  const now = resolve(tags, engine).model;
  const next = TIERS.slice(TIERS.indexOf(tags.model) + 1).find((t) => resolve({ ...tags, model: t }, engine).model !== now);
  if (!next) return null;
  const effort = EFFORTS[Math.max(EFFORTS.indexOf(tags.effort), EFFORTS.indexOf('high'))];
  return { model: next, effort, ownerGate: tags.ownerGate };
}

function escalationRecord(stepId, from, to, reason, at) {
  if (!REASONS.includes(reason)) throw new Error(`unknown escalation reason: ${reason}`);
  return { kind: 'escalation', stepId, from, to, reason, at };
}

// The highest tier this step already escalated to (so a restart resumes there), or null.
function reachedTier(records, stepId) {
  let best = -1;
  for (const r of records || []) {
    if (r && r.kind === 'escalation' && r.stepId === stepId) best = Math.max(best, TIERS.indexOf(r.to));
  }
  return best < 0 ? null : TIERS[best];
}

module.exports = { TIERS, EFFORTS, NUDGE_PROMPT, CHECKPOINT_PROMPT,leadingStepId, stepTags, ownerGated, resolve, stepUp, escalationRecord, reachedTier };
