// SDK session engine — ported from Plan Runner's src/claude-session.js, minus Electron.
// Runs the Claude Agent SDK query() per workspace and maps each raw SDK message to a
// thin UI event, forwarded to the webview through an injectable sink. One live session
// per project id; the autonomous Runner reuses this with a FRESH session per step, and
// answering a "needs you" prompt continues the SAME live session (streaming input mode).
const { ALLOWED_TOOLS } = require('./constants');
const { findClaude } = require('./claude-path');
const { spawn } = require('child_process');
const { killChild } = require('./kill');
const { logRejection } = require('./rejections');

// Shown once when no claude binary resolves (env/PATH/bundle all absent) — never start a
// session we can't run (D-019). One-time PER PROJECT id (P30-S01): a missing install doesn't spam
// every step, and a second project in the same process (Orca's one worker) still hears it once.
const CLAUDE_MISSING_NOTICE = 'Claude Code was not found. Install it and ensure `claude` is on your ' +
  'PATH (or set PLANRUNNER_CLAUDE), then start the step again.';
const claudeMissingNotified = new Set();

// The SDK is ESM-only — load via dynamic import(); require() throws ERR_REQUIRE_ESM.
// Lazy so a fake can be injected (setQuery) for tests and a load error surfaces as a
// chat error instead of crashing activate().
let queryFn = null;
async function getQuery() {
  if (!queryFn) queryFn = (await import('@anthropic-ai/claude-agent-sdk')).query;
  return queryFn;
}
function setQuery(fn) { queryFn = fn; } // test seam

// Sink: where mapped messages go. The panel sets it to postMessage into the webview.
let sink = () => {};
function setSink(fn) { sink = fn || (() => {}); }
function defaultSend(channel, payload) { sink({ channel, payload }); }

// A tool_result's content is a string or an array of content blocks — flatten to text.
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? b.text : '')).join('');
  return content == null ? '' : String(content);
}

// Map ONE raw SDK message → zero+ thin UI events (one message can carry several blocks).
// Ported verbatim from claude-session.js so the webview renders exactly like v2 did.
function mapMessage(m) {
  // CONTRACTS §Chat timeline (D-109): a subagent's tool rows carry `parent`; its text, thinking and
  // stream deltas map to nothing. Top-level events get NO `parent` key, so they stay byte-identical.
  const parent = m.parent_tool_use_id || null;
  const tag = (e) => (parent ? { ...e, parent } : e);
  if (m.type === 'system' && (m.subtype === 'task_started' || m.subtype === 'task_notification')) {
    const started = m.subtype === 'task_started';
    return [{ type: 'task', phase: started ? 'started' : 'done', taskId: m.task_id, toolUseId: m.tool_use_id || null,
      ...(started ? { description: m.description } : { status: m.status }) }];
  }
  // CONTRACTS §Background tasks (D-115): every live background task after the change, REPLACE
  // semantics. The runner keeps the step live on all of them; the panel's agent count reads only
  // `agentIds` (the local_agent ones — the list also holds background Bash tasks).
  if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
    const tasks = m.tasks || [];
    return [{ type: 'background-tasks', taskIds: tasks.map((t) => t.task_id),
      agentIds: tasks.filter((t) => t.task_type === 'local_agent').map((t) => t.task_id) }];
  }
  if (m.type === 'system' && m.subtype === 'init') {
    // m.model is the EXACT id the alias/selection resolved to (e.g. 'claude-opus-5-…') — the panel
    // shows it so you can see which version actually ran. Absent on an older CLI → omitted.
    return [{ type: 'init', sessionId: m.session_id, model: m.model || null, slashCommands: m.slash_commands || [],
      mcpServers: (m.mcp_servers || []).map((s) => ({ name: s.name, status: s.status })) }];
  }
  // The SDK's own rate-limit surface (SDKRateLimitEvent) — the SECOND usage source of
  // CONTRACTS §Usage sources. Mapped thin like every other message; the Runner routes it to the
  // UsageService and NOTHING renders it (chat.js's switch has no arm for it, deliberately). The
  // payload is nested one level down in `rate_limit_info`; every field of it is optional.
  if (m.type === 'rate_limit_event') {
    const r = m.rate_limit_info || {};
    return [{ type: 'rate-limit', status: r.status || null, utilization: r.utilization ?? null,
      resetsAt: r.resetsAt ?? null, rateLimitType: r.rateLimitType || null }];
  }
  if (m.type === 'stream_event') {
    if (parent) return [];
    const d = m.event && m.event.delta;
    if (d && d.type === 'text_delta' && d.text) return [{ type: 'text-delta', text: d.text }];
    if (d && d.type === 'thinking_delta' && d.thinking) return [{ type: 'thinking', text: d.thinking }];
    return [];
  }
  if (m.type === 'assistant') {
    return ((m.message && m.message.content) || []).map((b) => {
      if (b.type === 'tool_use') return tag({ type: 'tool-use', toolUseId: b.id, name: b.name, input: b.input });
      if (parent) return null;
      if (b.type === 'text') return { type: 'assistant-text', text: b.text };
      if (b.type === 'thinking') return { type: 'thinking', text: b.thinking };
      return null;
    }).filter(Boolean);
  }
  if (m.type === 'user') {
    return ((m.message && m.message.content) || []).map((b) => {
      if (b && b.type === 'tool_result') {
        return tag({ type: 'tool-result', toolUseId: b.tool_use_id, result: toolResultText(b.content), isError: !!b.is_error });
      }
      return null;
    }).filter(Boolean);
  }
  if (m.type === 'result') {
    // Context fill = the turn's full prompt size (fresh input + cached context). The
    // number to watch grow, like the context meter when you chat with Claude.
    const u = m.usage || {};
    const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    return [{ type: 'result', subtype: m.subtype, text: m.result || '', costUsd: m.total_cost_usd,
      contextTokens: ctx || null, numTurns: m.num_turns != null ? m.num_turns : null,
      durationMs: m.duration_ms != null ? m.duration_ms : null }];
  }
  return [];
}

// A push-driven async iterable of SDKUserMessages: seeds the first prompt, then yields
// whatever send() pushes, until close(). Streaming-input mode keeps the session alive
// for multi-turn — this is what lets your answer continue the SAME step. (verbatim)
function inputQueue(firstText) {
  const pending = [];
  const waiters = [];
  let closed = false;
  const wrap = (text) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
  function push(text) {
    if (closed) return;
    if (waiters.length) waiters.shift()(wrap(text)); else pending.push(wrap(text));
  }
  function close() { closed = true; while (waiters.length) waiters.shift()(null); }
  const iterable = { async *[Symbol.asyncIterator]() {
    push(firstText);
    while (true) {
      if (pending.length) { yield pending.shift(); continue; }
      if (closed) return;
      const v = await new Promise((r) => waiters.push(r));
      if (v === null) return;
      yield v;
    }
  } };
  return { iterable, push, close };
}

// App mode → SDK permissionMode. 'auto' → the SDK's classifier ('auto'): safe commands
// auto-approved, only risky ones routed to canUseTool → our panel. 'manual' → 'default'
// (prompts for dangerous ops). No bypassPermissions ever (D-013). Unknown clamps to default.
const MODE_TO_PERMISSION = { auto: 'auto', manual: 'default', acceptEdits: 'acceptEdits', plan: 'plan', default: 'default' };
function modeToPermission(mode) { return MODE_TO_PERMISSION[mode] || 'default'; }

// SDK query options. We resolve the claude binary ourselves (findClaude: env → PATH →
// bundled fallback) and pass it as pathToClaudeCodeExecutable, symmetric with Codex (D-019);
// when null (bundle dropped + none installed) start() bails with a notice before we get here.
// settingSources loads the user's ~/.claude auth + MCP servers + project settings — this is
// what runs the SDK on the Claude subscription (no ANTHROPIC_API_KEY) and connects their MCP.
function sdkOptions(cwd, options = {}) {
  const o = { cwd, includePartialMessages: true, settingSources: ['project', 'user'],
    permissionMode: modeToPermission(options.permissionMode), allowedTools: ALLOWED_TOOLS,
    // D-151: no Orca workers from a step. Probed (P31-S02): the Skill call returns
    // "Skill execution blocked by permission rules". Subagents (Task) stay allowed.
    disallowedTools: ['Skill(orchestration)'] };
  const claudePath = options.claudePath !== undefined ? options.claudePath : findClaude();
  if (claudePath) o.pathToClaudeCodeExecutable = claudePath;
  if (options.model && options.model !== '(default)') o.model = options.model;
  // Reasoning effort ('low'|'medium'|'high'|'xhigh'|'max'). Models that don't support it
  // (e.g. haiku) silently downgrade, so it's safe to always pass when set.
  if (options.effort && options.effort !== '(default)') o.effort = options.effort;
  // Resume a prior session by id (SDK options.resume) — how pause/resume re-enters the
  // SAME step turn after an interrupt. Omitted when absent so a fresh step starts clean.
  if (options.resume) o.resume = options.resume;
  // Optional per-step turn ceiling (planRunner.maxTurns). Off by default (0); passed only
  // when >0 so an unset cap never constrains the SDK. At the cap the query ends → existing
  // _onTurnEnd routes to needs-you rather than the step looping tools unbounded. (D-016)
  if (options.maxTurns > 0) o.maxTurns = options.maxTurns;
  // No enableFileCheckpointing: it existed ONLY to back the Discard-step button, which is gone
  // (D-059). Nothing reads a checkpoint now, so snapshotting every edit is pure cost.
  return o;
}

// AskUserQuestion is a normal built-in tool in this SDK (there is no `request_user_dialog` for it):
// the CLI routes it through canUseTool, and we answer by injecting the picks as
// updatedInput.answers. makeCanUseTool renders it as the choice card via this same panel path.
let dialogSeq = 0;
const pendingDialogs = new Map();
function resolveDialog(reply) {
  const p = reply && pendingDialogs.get(reply.requestId);
  if (p) { pendingDialogs.delete(reply.requestId); p.resolve(reply); }
}
function cancelDialogsFor(id) {
  for (const [rid, p] of pendingDialogs) {
    if (p.id === id) {
      pendingDialogs.delete(rid); p.resolve({ cancelled: true });
      defaultSend('session:request-cancelled', { requestId: rid, id }); // deactivate its panel card (PLAN-09)
    }
  }
}

// Permission callback: allowlisted tools auto-run; anything else ASKS the panel and
// awaits your allow/deny — that's the "needs you" prompt for a gated command. Your reply
// resolves it and the same session continues. (No autonomous auto-deny: the whole point
// of our panel is that you're one click away, unlike the old headless loop.)
let permSeq = 0;
const pendingPerms = new Map();
// "Allow always" (D-029): session-scoped, in-memory ONLY — never written to disk. Per project id
// a Set of remember-keys; a remembered tool auto-allows with no card. Cleared on host restart
// (module reload) since REMEMBER lives only here. (P09-S10)
const REMEMBER = new Map(); // id -> Set<remember-key>
// Remember-key: non-Bash → the toolName; Bash → Bash(<first command word>) so `gh pr view` and
// `gh issue list` share one key but a different command word still asks.
function rememberKey(toolName, input) {
  if (toolName === 'Bash' && input && typeof input.command === 'string') {
    return `Bash(${input.command.trim().split(/\s+/)[0] || ''})`;
  }
  return toolName;
}
function isRemembered(id, toolName, input) {
  const s = REMEMBER.get(id);
  return !!(s && s.has(rememberKey(toolName, input)));
}
function makeCanUseTool(id) {
  return (toolName, input) => new Promise((resolve) => {
    // AskUserQuestion isn't a permission to allow/deny — it's a question to answer. Render the
    // multiple-choice card (the panel's dialog path) and answer by injecting the picks as
    // updatedInput.answers (the shape the CLI reads back). Skip/cancel → allow with NO answers so
    // the model just moves on; never deny (that would error the tool). Kept out of the
    // remember/allow-always path below — a question is always shown, never auto-allowed. (A-P09-02)
    if (toolName === 'AskUserQuestion') {
      const requestId = 'dlg-' + (++dialogSeq);
      const payload = { requestId, id, questions: (input && input.questions) || [] };
      pendingDialogs.set(requestId, { id, payload, resolve: (reply) => {
        const answers = reply && reply.answers && !reply.cancelled ? reply.answers : null;
        resolve({ behavior: 'allow', updatedInput: answers ? { ...input, answers } : input });
      } });
      return defaultSend('session:dialog-request', payload);
    }
    if (isRemembered(id, toolName, input)) return resolve({ behavior: 'allow', updatedInput: input });
    const requestId = 'perm-' + (++permSeq);
    const payload = { requestId, id, toolName, input };
    pendingPerms.set(requestId, { id, payload, resolve: (reply) => {
      const decision = reply && reply.decision;
      if (decision === 'allow-always') { // record the key, then allow like a normal allow
        let s = REMEMBER.get(id); if (!s) { s = new Set(); REMEMBER.set(id, s); }
        s.add(rememberKey(toolName, input));
      }
      if (decision === 'allow' || decision === 'allow-always') resolve({ behavior: 'allow', updatedInput: input });
      else resolve({ behavior: 'deny', message: (reply && reply.message) || 'Denied by the user.' });
    } });
    defaultSend('session:permission-request', payload);
  });
}
function resolvePermission(reply) {
  const p = reply && pendingPerms.get(reply.requestId);
  if (p) { pendingPerms.delete(reply.requestId); p.resolve(reply); }
}
function denyPendingFor(id) {
  for (const [rid, p] of pendingPerms) {
    if (p.id === id) {
      pendingPerms.delete(rid); p.resolve({ decision: 'deny', message: 'Session stopped.' });
      defaultSend('session:request-cancelled', { requestId: rid, id }); // deactivate its panel card (PLAN-09)
    }
  }
}

// P30-S01: one project's open cards, in the exact sink events that drew them, so a panel that
// (re)opens can redraw what is still waiting on an answer. Dialogs first, then permissions,
// each in request order (Map insertion order).
function pending(id) {
  const open = (m, channel) => [...m.values()].filter((p) => p.id === id).map((p) => ({ channel, payload: p.payload }));
  return [...open(pendingDialogs, 'session:dialog-request'), ...open(pendingPerms, 'session:permission-request')];
}

const sessions = new Map(); // id -> { q, input, aborted }
// Last init.session_id seen per project id. Persists across teardown so the Runner can
// resume the SAME step after a fresh-context stop — captured BEFORE interrupt (Carryover).
const sessionIds = new Map();
function currentSessionId(id) { return sessionIds.get(id) || null; }
// Last-init MCP connection status per project id: { serverName: status }. Only fresh after
// an init message; the MCP panel shows 'unknown' for anything not seen yet (S09 Carryover).
const mcpStatusByProject = new Map();
function mcpStatus(id) { return mcpStatusByProject.get(id) || {}; }
// Last resolved model id per project (from init.model) — the exact version the last session ran.
const resolvedModelByProject = new Map();
function resolvedModel(id) { return resolvedModelByProject.get(id) || null; }
// Last ModelInfo rows the live CLI reported per project (Query.supportedModels()) — the dynamic
// model catalog. Fetched once per session; empty until a session inits (aliases cover the gap).
const supportedModelsByProject = new Map();
function supportedModels(id) { return supportedModelsByProject.get(id) || []; }

// Fire-and-forget: ask the LIVE session's CLI for its full model list and publish it as a
// `session:models` sink event. Piggybacks on the runner/chat session we already started (no extra
// probe). Any failure (old SDK without the method, thrown call, non-array) is swallowed — the
// dropdown falls back to the stable aliases, so this can never break a run. (P10 model discovery)
function toModelRows(infos) {
  return (Array.isArray(infos) ? infos : [])
    .map((m) => ({ value: m.value, resolvedModel: m.resolvedModel, displayName: m.displayName }))
    .filter((m) => m.value);
}
function fetchSupportedModels(id, entry) {
  const q = entry && entry.q;
  if (!q || typeof q.supportedModels !== 'function') return;
  Promise.resolve().then(() => q.supportedModels()).then((infos) => {
    if (entry.aborted) return;
    const rows = toModelRows(infos);
    supportedModelsByProject.set(id, rows);
    defaultSend('session:models', { id, models: rows });
  }).catch(() => { /* model-list discovery is best-effort — never surface as a chat error */ });
}

// Proactive one-shot catalog fetch, decoupled from chat: spin a throwaway plan-mode (read-only)
// query, grab supportedModels() at init, tear it down. Lets the host SEED the versioned picker
// before any real session runs. Best-effort → [] on any failure (no claude, old SDK, thrown call).
// Interrupted right after init so no model turn completes (negligible cost). (P10 · resolved-version)
async function fetchModels(cwd, options = {}) {
  const claudePath = options.claudePath !== undefined ? options.claudePath : findClaude();
  if (!claudePath) return [];
  let q = null;
  try {
    const query = await getQuery();
    const input = (async function* () { yield { type: 'user', message: { role: 'user', content: 'hi' } }; })();
    q = query({ prompt: input, options: {
      cwd, settingSources: ['project', 'user'], permissionMode: 'plan', pathToClaudeCodeExecutable: claudePath } });
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        const infos = typeof q.supportedModels === 'function' ? await q.supportedModels() : [];
        return toModelRows(infos);
      }
    }
    return [];
  } catch { return []; }
  finally {
    try { settle(q && q.interrupt && q.interrupt()); } catch { /* already ended */ }
    try { settle(q && q.return && q.return()); } catch { /* already ended */ }
  }
}
// start({id,cwd,prompt,options}) → run query(), map+forward every message. hooks.send
// overrides the sink (the Runner wraps it to watch for turn-end); hooks.onDone fires
// when the stream ends. Keeps the session live by id.
function start({ id, cwd, prompt, options }, hooks = {}) {
  if (sessions.has(id)) stop(id); // one live session per project id
  const send = hooks.send || defaultSend;
  // Never start an unrunnable session: no claude on PATH AND no bundle → notice, don't spawn (D-019).
  const claudePath = findClaude();
  if (!claudePath) {
    if (!claudeMissingNotified.has(id)) { claudeMissingNotified.add(id);
      send('session:message', { id, msg: { type: 'error', message: CLAUDE_MISSING_NOTICE } }); }
    hooks.onDone && hooks.onDone();
    return null;
  }
  const input = inputQueue(prompt);
  const opts = sdkOptions(cwd, { ...options, claudePath });
  opts.canUseTool = makeCanUseTool(id); // also answers AskUserQuestion (renders the choice card)
  const entry = { q: null, input, aborted: false, child: null };
  opts.spawnClaudeCodeProcess = (so) => (entry.child = spawnClaude(so)); // stopAll needs its pid
  sessions.set(id, entry);
  (async () => {
    try {
      const query = await getQuery();
      if (entry.aborted) return;
      const q = query({ prompt: input.iterable, options: opts });
      entry.q = q;
      for await (const m of q) {
        if (entry.aborted) break;
        for (const msg of mapMessage(m)) {
          if (msg.type === 'init' && msg.sessionId) sessionIds.set(id, msg.sessionId);
          if (msg.type === 'init' && msg.model) resolvedModelByProject.set(id, msg.model);
          if (msg.type === 'init') fetchSupportedModels(id, entry); // once per session; publishes session:models
          if (msg.type === 'init' && msg.mcpServers)
            mcpStatusByProject.set(id, Object.fromEntries(msg.mcpServers.map((s) => [s.name, s.status])));
          send('session:message', { id, msg });
        }
      }
    } catch (e) {
      if (!entry.aborted) send('session:message', { id, msg: { type: 'error', message: String((e && e.message) || e) } });
    } finally {
      if (sessions.get(id) === entry) sessions.delete(id);
      hooks.onDone && hooks.onDone();
    }
  })().catch(logRejection('session.start')); // onDone runs the runner's turn-end — a throw there floats
  return entry;
}

// Multi-turn: push a follow-up into the live session.
function send(id, text) { sessions.get(id)?.input.push(text); }

// Send-or-start: a live session (incl. a running step's) takes the text as a new turn;
// only when none is live do we start fresh. This is how answering "needs you" continues
// the SAME session instead of spawning a new one.
function chat({ id, cwd, prompt, options }, hooks = {}) {
  if (sessions.has(id)) send(id, prompt);
  else start({ id, cwd, prompt, options }, hooks); // no live session (e.g. after an error) → fresh, turn-end-wrapped
}

// q.interrupt()/q.return() are async — a sync try/catch misses their teardown rejections
// ("Query closed before response received"), which then surface as an unhandled rejection
// (crashes a plain-node driver; noisy in the extension host). Swallow sync throw + async reject.
function settle(p) { try { p && typeof p.catch === 'function' && p.catch(() => {}); } catch { /* ignore */ } }

// Interrupt the current turn without ending the session (the Stop button on a live turn).
function interrupt(id) { try { settle(sessions.get(id)?.q?.interrupt?.()); } catch { /* already ended */ } }

// Abort + dispose the session for id (fresh-context teardown between steps).
function stop(id) {
  const entry = sessions.get(id);
  if (!entry) return;
  entry.aborted = true;
  sessions.delete(id);
  denyPendingFor(id);
  cancelDialogsFor(id); // a stopped session can't answer a parked question
  entry.input.close();
  try { settle(entry.q && entry.q.interrupt && entry.q.interrupt()); } catch { /* already ended */ }
  try { settle(entry.q && entry.q.return && entry.q.return()); } catch { /* already ended */ }
}

// The SDK's own spawn (spawnLocalProcess, sdk 0.3.207), done here so the session keeps the
// ChildProcess: claude.exe's pid is what a tree-kill needs. stderr ignored, as the SDK does
// when no stderr callback is set; `signal` is the SDK's forwarded abort (fires after its grace).
function spawnClaude({ command, args, cwd, env, signal }) {
  return spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
}

// Stop every live session (P30-S02). With `kill`, also tree-kill each claude.exe — the Bash
// tool's tree outlives its parent otherwise (research 25 Q3) — all at once, resolving when
// every tree is dead. Serial tree-kills (~1.3 s each) would overrun Orca's 2 s deactivate.
async function stopAll(opts = {}) {
  const children = [...sessions.values()].map((e) => e.child).filter(Boolean);
  [...sessions.keys()].forEach(stop);
  if (opts.kill) await Promise.all(children.map(killChild));
}

module.exports = { start, send, chat, stop, stopAll, interrupt, currentSessionId, mcpStatus, mapMessage,
  setQuery, getQuery, sdkOptions, modeToPermission, resolvePermission, resolveDialog, setSink, defaultSend, sessions,
  resolvedModel, supportedModels, fetchModels, pending };
