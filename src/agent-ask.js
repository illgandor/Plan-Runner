// P27-S03 (CONTRACTS §Agent ask, D-120/D-121): answer "what is this agent doing?" from the agent's
// own log. findAgentLog + agentDigest are pure read-only fs/string code; askAgent runs ONE separate
// `haiku` query with no tools — it never touches session.js's live sessions or the step's session.
// Every failure comes back as a value ({error}), never a throw. Nothing here writes a file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findClaude } = require('./claude-path');

const NOT_FOUND = "Couldn't find this agent's log.";
const INSTRUCTION = "You are reading another agent's work log. Answer the question in at most 6 short "
  + 'sentences, plain words, from the log only; say what it is doing now, what it finished, and '
  + 'anything that looks stuck.';

// Java-style 32-bit string hash, base 36 — the CLI's suffix for an encoded cwd over 200 chars.
function hash36(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

function projectFolder(cwd) {
  const enc = cwd.replace(/[^A-Za-z0-9]/g, '-');
  return enc.length <= 200 ? enc : `${enc.slice(0, 200)}-${hash36(cwd)}`;
}

function projectsRoot() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? path.join(dir, 'projects') : path.join(os.homedir(), '.claude', 'projects');
}

// Sessions newest-first (mtime); in each, the subagents/*.meta.json whose toolUseId matches wins.
// Its log is the sibling .jsonl. Unreadable folders and bad JSON are skipped → null when nothing hits.
function findAgentLog(cwd, toolUseId, opts = {}) {
  if (!cwd || !toolUseId) return null;
  const proj = path.join(opts.root || projectsRoot(), projectFolder(cwd));
  let sessions;
  try {
    sessions = fs.readdirSync(proj, { withFileTypes: true }).filter((e) => e.isDirectory())
      .map((e) => { const p = path.join(proj, e.name); return { p, t: fs.statSync(p).mtimeMs }; })
      .sort((a, b) => b.t - a.t);
  } catch { return null; }
  for (const { p } of sessions) {
    const sub = path.join(p, 'subagents');
    let names;
    try { names = fs.readdirSync(sub).filter((n) => n.endsWith('.meta.json')); } catch { continue; }
    for (const n of names) {
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(sub, n), 'utf8')); } catch { continue; }
      if (meta && meta.toolUseId === toolUseId) {
        return { logPath: path.join(sub, n.replace(/\.meta\.json$/, '.jsonl')), meta };
      }
    }
  }
  return null;
}

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
const textOf = (c) => (typeof c === 'string' ? c
  : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '');

// One digest line per later block: assistant text, tool_use, tool_result. thinking and every other
// block/line shape are skipped.
function lineFor(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.type === 'text') return oneLine(b.text || '').slice(0, 300) || null;
  if (b.type === 'tool_use') {
    const arg = Object.values(b.input || {}).find((v) => typeof v === 'string') || '';
    return `tool: ${b.name} ${oneLine(arg).slice(0, 80)}`.trimEnd();
  }
  if (b.type === 'tool_result') {
    const first = textOf(b.content).split(/\r?\n/).find((l) => l.trim()) || '';
    return `result: ${first.trim().slice(0, 200)}`.trimEnd();
  }
  return null;
}

function agentDigest(logText, maxChars = 40000) {
  let task = null;
  const lines = [];
  for (const raw of String(logText || '').split(/\r?\n/)) {
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (!e || (e.type !== 'user' && e.type !== 'assistant') || !e.message) continue;
    const c = e.message.content;
    if (task === null) {
      if (e.type === 'user') { task = `Task: ${textOf(c).slice(0, 2000)}`; }
      continue;
    }
    for (const b of Array.isArray(c) ? c : []) {
      const l = lineFor(b);
      if (l) lines.push(l);
    }
  }
  const head = task === null ? 'Task: (unknown)' : task;
  // Keep from the END; reserve room for the cut marker at its widest N so maxChars always holds.
  const reserve = `\n… (${lines.length} earlier entries cut)`.length;
  let used = head.length;
  let keep = lines.length;
  while (keep > 0) {
    const next = used + 1 + lines[keep - 1].length;
    if (next + (keep - 1 > 0 ? reserve : 0) > maxChars) break;
    used = next;
    keep--;
  }
  const cut = keep;
  const out = [head];
  if (cut) out.push(`… (${cut} earlier entries cut)`);
  return out.concat(lines.slice(cut)).join('\n').slice(0, maxChars);
}

async function defaultQuery(args) {
  return (await import('@anthropic-ai/claude-agent-sdk')).query(args);
}

// The one-shot ask. deps.query is injected by tests (the SDK is never called there); deps.root
// overrides the projects root; deps.findClaude overrides the binary lookup.
async function askAgent({ cwd, toolUseId, question }, deps = {}) {
  try {
    const found = findAgentLog(cwd, toolUseId, { root: deps.root });
    if (!found) return { error: NOT_FOUND };
    let log;
    try { log = fs.readFileSync(found.logPath, 'utf8'); } catch { return { error: NOT_FOUND }; }
    const { meta } = found;
    const prompt = [
      INSTRUCTION,
      `Agent: ${meta.description || '(no description)'}`,
      `Finished: ${meta.finished === true ? 'yes' : 'no — still running'}`,
      `Log:\n${agentDigest(log)}`,
      `Question: ${question}`,
    ].join('\n\n');
    const options = { cwd, model: 'haiku', tools: [], maxTurns: 1, persistSession: false, mcpServers: {},
      strictMcpConfig: true, settingSources: [], pathToClaudeCodeExecutable: (deps.findClaude || findClaude)() };
    const q = await (deps.query || defaultQuery)({ prompt, options });
    for await (const m of q) {
      if (m && m.type === 'result') {
        if (m.subtype === 'success' && typeof m.result === 'string') return { text: m.result };
        return { error: `Ask failed: ${m.subtype || 'no answer'}` };
      }
    }
    return { error: 'Ask failed: no answer' };
  } catch (e) {
    return { error: `Ask failed: ${(e && e.message) || e}` };
  }
}

// P27-S04: the host half of the panel's Ask button — askAgent message in, agentAnswer message out.
// Lives here, not in extension.js, so it is testable without vscode. Never touches the runner.
async function answerAsk({ toolUseId, question }, cwd, post, deps) {
  post({ kind: 'agentAnswer', toolUseId, ...await askAgent({ cwd, toolUseId, question }, deps) });
}

module.exports = { findAgentLog, agentDigest, askAgent, answerAsk, projectFolder, hash36, NOT_FOUND, INSTRUCTION };
