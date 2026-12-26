// Plan Runner chat webview. Renders the live SDK session and the autonomous controls.
// Talks to the extension host only via postMessage: it holds no Claude logic itself.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  // ---- Layout ----
  app.innerHTML = `
    <canvas id="rain"></canvas>
    <div class="bar">
      <button id="run" class="primary">▶ Start</button>
      <select id="engine" title="Engine"></select>
      <select id="model" title="Model"></select>
      <select id="effort" title="Reasoning effort"></select>
      <select id="mode" title="Permission mode"></select>
      <span class="spacer"></span>
      <span class="chip" id="ctx" hidden>ctx —</span>
      <span class="ver" id="ver" title="Plan Runner version"></span>
    </div>
    <div class="meter" id="meter" hidden>
      <div class="gauge" id="srow"><span class="glabel">Session</span><progress id="sbar" max="100" value="0"></progress><span class="gpct" id="spct">—</span><span class="grst" id="srst" hidden></span></div>
      <div class="gauge" id="wrow"><span class="glabel">Week</span><progress id="wbar" max="100" value="0"></progress><span class="gpct" id="wpct">—</span><span class="grst" id="wrst" hidden></span></div>
      <div class="gauge" id="frow"><span class="glabel" id="flabel">Fable</span><progress id="fbar" max="100" value="0"></progress><span class="gpct" id="fpct">—</span></div>
      <div class="gauge tokrow" id="tokrow" style="display:none" title="Total tokens processed this run (input incl. cached + output). Codex only."><span class="glabel">Tokens</span><span style="flex:1"></span><span class="gpct" id="tokval">—</span></div>
      <div class="uerr" id="uerr" hidden></div>
      <div class="uerr" id="udiv" hidden></div>
    </div>
    <div class="status" id="status" aria-live="polite">Idle</div>
    <div id="log"></div>
    <div class="composer">
      <button id="jump" class="jump" hidden>↓ New</button>
      <div id="mcpmenu" class="mcpmenu" hidden></div>
      <div id="settingsmenu" class="mcpmenu" hidden></div>
      <div id="activity" class="activity" hidden><span id="actstar" class="actstar">✻</span><span id="acttext"></span></div>
      <textarea id="input" placeholder="Message Claude, or answer a step's question…"></textarea>
      <div class="row">
        <button id="attach" title="Attach a file (its path is handed to Claude to read)">📎 Attach</button>
        <button id="mcp" title="MCP servers for the active engine">🔌 MCP</button>
        <button id="settings" title="Plan Runner settings">⚙ Settings</button>
        <button id="help" title="Help — the loop and every control">? Help</button>
        <button id="pause" title="Pause the current turn — Resume continues the same step" hidden>⏸ Pause</button>
        <button id="abort" title="Halt the whole run right now — tear the session down without finishing the current step" hidden>⏹ Stop now</button>
        <button id="stop" title="Interrupt the turn in progress. Chat only — during a run use Pause, which holds the same step">✋ Interrupt</button>
        <button id="send" class="send">Send</button>
      </div>
    </div>
    <div id="helpview" class="helpview" hidden></div>`;

  const $ = (id) => document.getElementById(id);
  const log = $('log');
  const logoUri = app.dataset.logo || '';   // webview URI of src/webview/logo.png (from html())
  const logoHackerUri = app.dataset.logoHacker || '';   // the alternate skin's logo (same folder)
  const logoSrc = () => (document.body.classList.contains('hacker') && logoHackerUri) || logoUri;
  let enabled = false, running = false, engine = 'claude', paused = false;
  let stopping = false;  // a graceful Stop is pending — the toggle now reads "⏹ Stop now" (D-057)
  let autoSkipSec = 0;   // >0 → question cards auto-Skip after this many seconds (D-028; never permissions)
  let sessionTokens = 0;          // Codex: running total of tokens processed this run (no usage % source)
  let cur = null;                 // current assistant message element being streamed into
  const toolEls = new Map();      // toolUseId -> tool <details> element

  // ---- Rendering helpers ----
  const CAP = 4000;               // chars shown before a "show more" reveals the rest
  // Sticky-to-bottom (P04-S05): only autoscroll while the view is pinned near the bottom, so
  // scrolling up mid-turn isn't yanked back. `stuck` tracks intent via the scroll event.
  let stuck = true;
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.addEventListener('scroll', () => { stuck = nearBottom(); if (stuck) $('jump').hidden = true; });
  function scroll(force) {
    if (force || stuck) { log.scrollTop = log.scrollHeight; $('jump').hidden = true; }
    else $('jump').hidden = false;   // detached + new content → offer the jump-to-latest button
  }
  // Fill el with text, but cap huge tool output behind a "show more" instead of silently truncating.
  function setCapped(el, text) {
    if (text.length <= CAP) { el.textContent = text; return; }
    el.textContent = text.slice(0, CAP);
    const more = document.createElement('button');
    more.className = 'more';
    more.textContent = `… show ${text.length - CAP} more`;
    more.onclick = () => { el.textContent = text; };   // reveal full output (button replaced)
    el.appendChild(more);
  }
  function bubble(cls, text) {
    const el = document.createElement('div');
    el.className = 'msg ' + cls;
    if (text != null) el.textContent = text;
    log.appendChild(el); scroll();
    return el;
  }
  function system(text) { bubble('system', text); }
  function stepChip(text) {   // step-started/step-done timeline divider: badged label + flanking rules (P04-S06)
    const el = bubble('step', null);
    const label = document.createElement('span');
    label.className = 'step-label'; label.textContent = text;
    el.appendChild(label); scroll();
  }
  // First block in the log: Workspace/NEXT line + logo, in normal flow so chat pushes it off-screen.
  function splash(text) {
    let s = $('splash');
    if (!s) {
      s = document.createElement('div'); s.id = 'splash'; s.className = 'splash';
      s.appendChild(document.createElement('div')).className = 'splash-line';
      if (logoUri) {
        const img = document.createElement('img');
        img.className = 'splash-logo'; img.src = logoSrc(); img.alt = 'Plan Runner';
        img.onerror = () => img.remove();          // asset missing → hide gracefully
        s.appendChild(img);
      }
      log.insertBefore(s, log.firstChild);         // stays first even if messages arrived first
    }
    s.querySelector('.splash-line').textContent = text;
    scroll();
  }

  function ensureAssistant() {
    if (!cur) { cur = bubble('assistant', ''); cur.dataset.streamed = ''; }
    return cur;
  }
  // Live markdown (P25-S03, §Chat timeline): text accumulates on the current `.md` segment's `raw`
  // and renders whole at most every 80 ms — raw text never hits the DOM, so no `**` flicker.
  // Any non-text child (tool, thinking, note) ends the segment; the next text starts a fresh one.
  // ponytail: whole-segment re-render is O(n²) over one huge reply; render only the tail if it lags.
  let seg = null, segTimer = null;
  function renderSeg() {
    if (segTimer) { clearTimeout(segTimer); segTimer = null; }
    if (!seg || !seg.dirty) return;
    seg.dirty = false;
    if (window.renderMarkdown) { seg.replaceChildren(window.renderMarkdown(seg.raw)); addCopyButtons(seg); }
    else seg.textContent = seg.raw;
    scroll();
  }
  function appendText(t) {
    const el = ensureAssistant();
    el.dataset.streamed = '1';
    if (!seg || el.lastChild !== seg) {          // a new segment — render the old one first so it's never lost
      renderSeg();
      seg = document.createElement('div'); seg.className = 'md'; seg.raw = '';
      el.appendChild(seg);
    }
    seg.raw += t; seg.dirty = true;
    if (!segTimer) segTimer = setTimeout(renderSeg, 80);
  }
  // Add a copy button to every fenced code block under `root` (P09-S13). Idempotent.
  function addCopyButtons(root) {
    root.querySelectorAll('pre').forEach((pre) => {
      if (pre.dataset.copy) return;
      pre.dataset.copy = '1';
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'code-copy'; btn.textContent = 'Copy';
      btn.addEventListener('click', () => {
        const code = pre.querySelector('code'), text = code ? code.textContent : pre.textContent;
        // Orca's frame refuses navigator.clipboard; its shim copies via execCommand (P30-S13).
        (window.__ORCA__ ? window.__ORCA__.copy(text) : navigator.clipboard.writeText(text)).then(() => {
          btn.textContent = '✓'; setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        }, () => {});
      });
      pre.appendChild(btn);
    });
  }
  // Turn end: render the pending segment now (sanitized markdown, D-015) instead of waiting out the
  // 80 ms timer. Earlier segments were rendered when the next one started, so every segment is done.
  function finalizeMd(el) {
    if (!el) return;
    renderSeg();
    addCopyButtons(el);
  }
  // Thinking summary ticks "Thinking… Ns" live; stopThink() freezes it as "Thought for Ns" (P09-S14, P25-S02).
  let thinkTimer = null, thinkStart = 0, thinkSummary = null;
  const thinkSecs = () => Math.round((Date.now() - thinkStart) / 1000) + 's';
  function tickThink() {
    if (thinkSummary) thinkSummary.textContent = 'Thinking… ' + thinkSecs();
  }
  function stopThink() {
    if (thinkTimer) { clearInterval(thinkTimer); thinkTimer = null; }
    if (thinkSummary) { thinkSummary.textContent = 'Thought for ' + thinkSecs(); thinkSummary = null; }
  }
  function appendThinking(t) {
    const el = ensureAssistant();
    let d = el.querySelector('details.think');
    if (!d) {
      d = document.createElement('details'); d.className = 'think';
      d.innerHTML = '<summary>Thinking…</summary><div class="think-body"></div>';
      el.appendChild(d);
      thinkSummary = d.querySelector('summary'); thinkStart = Date.now();
      tickThink(); thinkTimer = setInterval(tickThink, 1000);
    }
    d.querySelector('.think-body').appendChild(document.createTextNode(t));
    scroll();
  }
  // Muted per-turn stats line (duration · turns · ctx · cost); omit null fields, skip if all null (P09-S14).
  function turnStats(m) {
    const parts = [];
    if (m.durationMs != null) parts.push(Math.round(m.durationMs / 1000) + 's');
    if (m.numTurns != null) parts.push(m.numTurns + (m.numTurns === 1 ? ' turn' : ' turns'));
    if (m.contextTokens != null) parts.push('ctx ' + fmt(m.contextTokens));
    if (m.costUsd != null) parts.push('$' + m.costUsd.toFixed(2));
    if (!parts.length) return;
    const line = document.createElement('div');
    line.className = 'turn-stats'; line.textContent = parts.join(' · ');
    (cur || log).appendChild(line); scroll();
  }
  // Readable rows (P25-S04): label/meta come from tool-view.js (§Chat timeline); bodies are per tool.
  const toolLabel = window.toolLabel || String, toolMeta = window.toolMeta || (() => '');
  const todoItems = window.todoItems || (() => []);
  const TODO_GLYPH = { completed: '☑', in_progress: '◐' };   // anything else is ☐
  const OUTPUT_ONLY = new Set(['Read', 'Grep', 'Glob']);      // no input body — the result is the body
  function setMeta(d, text) { d.querySelector('.tool-meta').textContent = text; }
  // Agent rows (P25-S05, §Chat timeline): an Agent/Task row holds its subagent's rows in `.agent-body`,
  // open while it runs. A background agent keeps running past its tool-result until its task done.
  const isAgentName = (n) => n === 'Agent' || n === 'Task';
  const agents = (window.agentTracker || (() => ({ onEvent() {}, running: 0, background: 0 })))();
  // Activity line (P25-S06, §Chat timeline): live from a send or the first session message after a
  // turn end, until result / error / done / needs-you / paused. One 1 s tick, only while it shows.
  let live = false, armed = true, liveSince = 0, actTick = null;
  const nAgents = (n) => n + (n === 1 ? ' agent' : ' agents');
  function setLive(on) {
    if (on && !live) liveSince = Date.now();
    live = on; armed = !on; paintActivity();
  }
  function paintActivity() {
    const a = $('activity'), n = agents.running, bg = agents.background;
    const text = live ? ' Working · ' + Math.floor((Date.now() - liveSince) / 1000) + 's'   // after the ✻ span
      + (n > 0 ? ' · ' + nAgents(n) + ' running' : '')
      : bg > 0 ? nAgents(bg) + ' running in background' : '';
    $('actstar').hidden = !live; $('acttext').textContent = text;
    a.hidden = !text;
    if (a.hidden) { clearInterval(actTick); actTick = null; }
    else if (!actTick) actTick = setInterval(paintActivity, 1000);
  }
  function agentHost(parent) {   // a parented row's home: its agent's rail, else the turn (unknown parent)
    const a = parent && toolEls.get(parent);
    return (a && a.querySelector(':scope > .agent-body')) || ensureAssistant();
  }
  function finishAgent(d, isError) {
    d.classList.remove('running'); d.classList.add(isError ? 'err' : 'ok');
    d.open = false;
    setMeta(d, isError ? 'error' : (n => n + (n === 1 ? ' tool use' : ' tool uses'))(
      d.querySelectorAll(':scope > .agent-body details.tool').length));
  }
  // The CLI backgrounds agents without run_in_background (A-P26-06): once its list names an agent, that
  // row is a background row — reopened if its "launched" result already closed it — until its task done.
  function markBackground() {
    toolEls.forEach((d, id) => {
      if (!d.classList.contains('agent') || d.bg || !agents.isBackground || !agents.isBackground(id)) return;
      d.bg = true; d.classList.remove('ok', 'err'); d.classList.add('running'); d.open = true;
      setMeta(d, 'running in background');
    });
  }
  function toolUse(msg) {
    const el = agentHost(msg.parent);
    const name = msg.name, input = msg.input || {};
    const d = document.createElement('details'); d.className = 'tool running';   // running → ok/err (§Chat timeline)
    d.innerHTML = `<summary><span class="tool-dot"></span> <span class="tool-name"></span> <span class="tool-target"></span> <span class="tool-meta"></span></summary>`;
    d.querySelector('.tool-name').textContent = toolLabel(name);
    // path/command in the collapsed summary (P04-S03); an absolute-looking path is clickable (P09-S12)
    setTarget(d.querySelector('.tool-target'), msg.input);
    d.toolName = name; d.toolInput = input;                     // toolResult needs both for the meta
    if (isAgentName(name)) {                  // target = description; the prompt is the target's tooltip
      d.classList.add('agent'); d.bg = input.run_in_background === true;
      const t = d.querySelector('.tool-target');
      t.textContent = String(input.description || ''); t.title = String(input.prompt || '');
      const body = document.createElement('div'); body.className = 'agent-body';
      d.appendChild(body); d.open = true;
      d.toolUseId = msg.toolUseId;
      const ask = document.createElement('button'); ask.className = 'ask-btn'; ask.textContent = 'Ask';
      ask.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openAsk(d); };   // never toggles the row
      d.querySelector('summary').appendChild(ask);
    } else if (name === 'Edit' || name === 'Write' || name === 'MultiEdit') {
      d.appendChild(editDiff(name, input));   // red/green line diff, not raw JSON (P04-S02)
      setMeta(d, toolMeta(name, input));
    } else if (name === 'TodoWrite') {        // an open checklist, text only
      const list = document.createElement('div'); list.className = 'tool-body todo-list';
      todoItems(input).forEach((t) => {
        const row = document.createElement('div'); row.className = 'todo-item ' + (t.status || '');
        row.textContent = (TODO_GLYPH[t.status] || '☐') + ' ' + t.text; list.appendChild(row);
      });
      d.appendChild(list); d.open = true;
      setMeta(d, toolMeta(name, input));
    } else if (name === 'Bash') {             // `$ <full command>`; the output follows on result
      const body = document.createElement('div'); body.className = 'tool-body tool-cmd';
      setCapped(body, '$ ' + (input.command || ''));
      d.appendChild(body);
    } else if (!OUTPUT_ONLY.has(name)) {
      const body = document.createElement('div'); body.className = 'tool-body';
      setCapped(body, JSON.stringify(input, null, 2));
      d.appendChild(body);
    }
    el.appendChild(d);
    toolEls.set(msg.toolUseId, d);
    scroll();
  }
  // Ask (P27-S04, §Agent ask): a one-shot question about an agent row, answered host-side from the
  // agent's own log. `asking` outlives toolEls' per-turn drop, so a late answer still finds its row.
  const ASK_Q = 'What is this agent doing right now, and how far along is it?';
  const asking = new Map();   // toolUseId -> agent row with its one ask in flight
  function askBox(d) {
    let box = d.querySelector(':scope > .ask');
    if (box) return box;
    box = document.createElement('div'); box.className = 'ask';
    box.innerHTML = '<div class="ask-answers"></div><div class="ask-line"><input class="ask-input">'
      + '<button class="ask-send">Send</button></div><div class="ask-wait" hidden>Asking…</div>';
    const inp = box.querySelector('.ask-input');
    box.querySelector('.ask-send').onclick = () => sendAsk(d);
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); sendAsk(d); } };
    d.appendChild(box);
    return box;
  }
  function openAsk(d) {
    if (asking.has(d.toolUseId)) return;
    const box = askBox(d), inp = box.querySelector('.ask-input');
    d.open = true; box.querySelector('.ask-line').hidden = false;
    inp.value = ASK_Q; inp.focus(); inp.select();
  }
  function sendAsk(d) {
    if (asking.has(d.toolUseId)) return;
    const box = askBox(d), question = box.querySelector('.ask-input').value.trim() || ASK_Q;
    asking.set(d.toolUseId, d);
    d.querySelector('.ask-btn').setAttribute('aria-disabled', 'true');   // not .disabled: its click must still reach the toggle guard
    box.querySelector('.ask-line').hidden = true; box.querySelector('.ask-wait').hidden = false;
    vscode.postMessage({ type: 'askAgent', toolUseId: d.toolUseId, question });
  }
  function agentAnswer(m) {
    const d = asking.get(m.toolUseId);
    if (!d) return;
    asking.delete(m.toolUseId);
    const box = askBox(d), a = document.createElement('div');
    box.querySelector('.ask-wait').hidden = true; d.querySelector('.ask-btn').removeAttribute('aria-disabled');
    a.className = 'ask-answer' + (m.error ? ' err' : '');
    if (m.error || !window.renderMarkdown) a.textContent = m.error || m.text;   // error text is final (§Agent ask)
    else { a.appendChild(window.renderMarkdown(m.text)); addCopyButtons(a); }
    box.querySelector('.ask-answers').appendChild(a);                            // newest last; earlier stay
    d.open = true; scroll();
  }
  // The first meaningful input value for a collapsed tool row: file path or command, else first string (P04-S03).
  function toolTarget(input) {
    if (!input || typeof input !== 'object') return '';
    const v = input.file_path || input.path || input.command || input.pattern ||
      Object.values(input).find((x) => typeof x === 'string' && x);
    return typeof v === 'string' ? (v.length > 80 ? v.slice(0, 80) + '…' : v) : '';
  }
  // Absolute-looking path: drive-letter (C:\ or C:/), UNC (\\host), or POSIX root (/). (P09-S12)
  function looksLikePath(v) { return typeof v === 'string' && /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(v); }
  // A span that opens the file in the editor on click; plain text display, full path in the message.
  function pathLink(fullPath, display) {
    const s = document.createElement('span');
    s.className = 'path-link'; s.textContent = display; s.title = fullPath;
    s.onclick = () => vscode.postMessage({ type: 'openFile', path: fullPath });
    return s;
  }
  // Fill a tool-target element: clickable link when its path field is absolute-looking, else plain text.
  function setTarget(elm, input) {
    const full = input && (input.file_path || input.path);   // toolTarget shows these first, so display matches
    if (looksLikePath(full)) elm.appendChild(pathLink(full, toolTarget(input)));
    else elm.textContent = toolTarget(input);
  }
  // Render a file-edit tool's input as a line-based red/green diff — no diff library (P04-S02).
  // Edit → old red / new green; Write → all green; MultiEdit → each edit in sequence.
  function editDiff(name, input) {
    const wrap = document.createElement('div');
    wrap.className = 'diff';
    if (input.file_path) {
      const p = document.createElement('div'); p.className = 'diff-path';
      if (looksLikePath(input.file_path)) p.appendChild(pathLink(input.file_path, input.file_path));
      else p.textContent = input.file_path;   // relative/unusual paths stay plain (P09-S12)
      wrap.appendChild(p);
    }
    const rows = [];
    const add = (text, cls) => String(text == null ? '' : text).split('\n').forEach((l) => rows.push([cls, l]));
    if (name === 'Write') add(input.content, 'add');
    else if (name === 'MultiEdit') (input.edits || []).forEach((e) => { add(e.old_string, 'del'); add(e.new_string, 'add'); });
    else { add(input.old_string, 'del'); add(input.new_string, 'add'); }
    const CAPL = 300;   // ponytail: line cap so a whole-file Write can't bloat the DOM; the JSON path caps too
    rows.slice(0, CAPL).forEach(([cls, l]) => {
      const row = document.createElement('div'); row.className = 'diff-line ' + cls;
      row.textContent = (cls === 'del' ? '- ' : '+ ') + l; wrap.appendChild(row);
    });
    if (rows.length > CAPL) {
      const more = document.createElement('div'); more.className = 'diff-more';
      more.textContent = `… ${rows.length - CAPL} more lines`; wrap.appendChild(more);
    }
    return wrap;
  }
  // Inline auto-review note (Codex escalate→retry): a small line inside the assistant group so a
  // silent retry reads as "🔍 reviewed permission: … → approved" instead of an unexplained gap.
  function reviewNote(text) {
    const el = ensureAssistant();
    const n = document.createElement('div');
    n.className = 'review-note';
    n.textContent = text;
    el.appendChild(n); scroll();
  }
  function toolResult(msg) {
    const d = toolEls.get(msg.toolUseId);
    if (!d) return;
    if (d.classList.contains('agent')) {
      if (d.bg && !msg.isError) setMeta(d, 'running in background');   // stays running until its task done
      else finishAgent(d, msg.isError);
      const body = document.createElement('div'); body.className = 'tool-body';
      setCapped(body, String(msg.result || '')); d.appendChild(body); scroll();
      return;
    }
    d.classList.replace('running', msg.isError ? 'err' : 'ok');   // the dot's colour carries the state (P25-S02)
    if (msg.isError) d.open = true;                              // failures self-expand
    setMeta(d, toolMeta(d.toolName, d.toolInput, msg.result, msg.isError));
    if (d.toolName === 'TodoWrite' && !msg.isError) { scroll(); return; }   // the checklist IS the body
    const body = document.createElement('div');
    body.className = 'tool-body';
    setCapped(body, String(msg.result || ''));
    d.appendChild(body); scroll();
  }

  // ---- SDK message handling (mirrors mapMessage output) ----
  function onSession(channel, payload) {
    if (channel === 'session:permission-request') return permission(payload);
    if (channel === 'session:dialog-request') return askDialog(payload);
    if (channel === 'session:request-cancelled') return deactivateCard(payload.requestId);
    if (channel !== 'session:message') return;
    const m = payload.msg;
    agents.onEvent(m);
    if (m.type === 'result' || m.type === 'error') setLive(false);
    else if (armed && m.type !== 'task' && m.type !== 'background-tasks') setLive(true);   // bg bookkeeping is not a new turn
    else paintActivity();
    switch (m.type) {
      case 'init': break; // MCP status lives in the 🔌 button; the resolved model feeds the "default - …" label (host-side, S0094)
      case 'text-delta': appendText(m.text); if (cur) cur.dataset.delta = '1'; break; // mark: streamed live
      case 'assistant-text':
        if (cur && cur.dataset.delta) { finalizeMd(cur); cur = null; break; }  // streamed via text-delta — render, skip the dupe text
        cur = null; appendText(m.text); finalizeMd(cur);       // Codex (no deltas) / non-streamed reply — own bubble, render now
        break;
      case 'thinking': appendThinking(m.text); break;
      case 'tool-use': toolUse(m); break;
      case 'tool-result': toolResult(m); break;
      case 'review-note': reviewNote(m.text); break;
      case 'background-tasks': markBackground(); break;
      case 'task': {                                 // a background agent's end (P25-S01 event)
        if (m.phase === 'started') markBackground();  // the list may have come before this task id
        const d = m.phase === 'done' && toolEls.get(m.toolUseId);
        if (d && d.bg && d.classList.contains('running')) finishAgent(d, m.status !== 'completed');
        break;
      }
      case 'result':
        if (m.contextTokens) { const c = $('ctx'); c.hidden = false; c.textContent = 'ctx ' + fmt(m.contextTokens); }
        if (m.turnTokens) { sessionTokens += m.turnTokens; $('tokval').textContent = fmt(sessionTokens); } // Codex counter
        finalizeMd(cur);                           // backstop: render any bubble that streamed without a trailing assistant-text
        stopThink(); turnStats(m);                 // freeze thinking timer; append the muted stats line (P09-S14)
        cur = null;                                // finalize this turn's group; Codex ids restart per turn,
        toolEls.forEach((d, id) => {               // so drop every row but a still-running background agent's
          const a = d.closest('details.agent');
          if (!(a && a.bg && a.classList.contains('running'))) toolEls.delete(id);
        });
        break;
      case 'error': stopThink(); bubble('error', (hk() ? 'ACCESS DENIED — ' : '') + (m.message || 'Error')); cur = null; break;
    }
  }
  function fmt(n) { return n >= 1000 ? Math.round(n / 1000) + 'k' : String(n); }

  // Teardown (Stop/Abort) resolves a card's pending request host-side; the matching card here
  // stops being interactive and becomes read-only history (its request can never be answered now).
  function deactivateCard(requestId) {
    const el = log.querySelector('.perm[data-request-id="' + CSS.escape(String(requestId)) + '"]');
    if (!el || el.classList.contains('ended')) return;
    el.classList.add('ended');
    el.querySelectorAll('button, input, textarea').forEach((b) => { b.disabled = true; });
    const note = document.createElement('div'); note.className = 'perm-ended'; note.textContent = 'session ended';
    const row = el.querySelector('.row');
    if (row) row.replaceWith(note); else el.appendChild(note);
  }

  // Mirror session.js rememberKey (D-029): non-Bash → toolName; Bash → Bash(<first command word>).
  function rememberKey(toolName, input) {
    if (toolName === 'Bash' && input && typeof input.command === 'string') {
      return 'Bash(' + (input.command.trim().split(/\s+/)[0] || '') + ')';
    }
    return toolName;
  }
  function permission(p) {
    const el = document.createElement('div');
    el.className = 'perm';
    el.dataset.requestId = p.requestId;
    const summary = toolTarget(p.input);   // path/command instead of raw JSON (readability, P09-S10)
    el.innerHTML = `<div>Claude wants to use a tool that isn't auto-allowed:</div>
      <div class="tool">${escapeHtml(p.toolName)}${summary ? ' ' + escapeHtml(summary) : ''}</div>
      <div class="row"><button class="allow">Allow</button>` +
      `<button class="allow-always">Allow always</button><button class="deny">Deny</button></div>`;
    el.querySelector('.allow').onclick = () => { vscode.postMessage({ type: 'permission', requestId: p.requestId, decision: 'allow' }); el.remove(); };
    el.querySelector('.deny').onclick = () => { vscode.postMessage({ type: 'permission', requestId: p.requestId, decision: 'deny' }); el.remove(); };
    el.querySelector('.allow-always').onclick = () => {
      vscode.postMessage({ type: 'permission', requestId: p.requestId, decision: 'allow-always' });
      const note = document.createElement('div'); note.className = 'perm-ended';
      note.textContent = 'always allowed this session: ' + rememberKey(p.toolName, p.input);
      el.querySelector('.row').replaceWith(note);
    };
    log.appendChild(el); scroll();
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // AskUserQuestion (P06-S07): render each question's options as clickable buttons instead of
  // making you type the answer. Single-select radios (one pick), multiSelect toggles; Submit is
  // enabled once every question has an answer. Skip cancels (the CLI records it as skipped).
  function askDialog(p) {
    const questions = p.questions || [];
    const el = document.createElement('div');
    el.className = 'perm';
    el.dataset.requestId = p.requestId;
    const head = document.createElement('div'); head.textContent = 'Claude needs your input:';
    el.appendChild(head);
    const answers = {};   // question text -> chosen label (string) or labels (array, multiSelect)
    const submit = document.createElement('button');
    const answered = (q) => { const a = answers[q.question]; return Array.isArray(a) ? a.length > 0 : a != null; };
    const refresh = () => { submit.disabled = questions.some((q) => !answered(q)); };
    questions.forEach((q) => {
      const qEl = document.createElement('div'); qEl.className = 'perm-q';
      if (q.header) { const chip = document.createElement('span'); chip.className = 'perm-qchip'; chip.textContent = q.header; qEl.appendChild(chip); }
      const label = document.createElement('div'); label.className = 'perm-qlabel'; label.textContent = q.question;
      qEl.appendChild(label);
      const opts = document.createElement('div'); opts.className = 'perm-opts';
      const picks = new Set(); let otherText = '';   // per-question selection state
      const compute = () => {
        if (q.multiSelect) { const arr = [...picks]; if (otherText) arr.push(otherText); answers[q.question] = arr; }
        else if (otherText) answers[q.question] = otherText;
        else if (picks.size) answers[q.question] = [...picks][0];
        else delete answers[q.question];
        refresh();
      };
      const clearOther = () => { otherText = ''; other.value = ''; other.classList.remove('sel'); };
      (q.options || []).forEach((o) => {
        const wrap = document.createElement('div'); wrap.className = 'perm-opt';
        const b = document.createElement('button');
        b.textContent = o.label;
        if (o.description) b.title = o.description;
        b.onclick = () => {
          if (q.multiSelect) {
            if (picks.has(o.label)) { picks.delete(o.label); b.classList.remove('sel'); }
            else { picks.add(o.label); b.classList.add('sel'); }
          } else {
            picks.clear(); picks.add(o.label); clearOther();
            opts.querySelectorAll('button').forEach((x) => x.classList.remove('sel'));
            b.classList.add('sel');
          }
          compute();
        };
        wrap.appendChild(b);
        if (o.description) { const d = document.createElement('div'); d.className = 'perm-odesc'; d.textContent = o.description; wrap.appendChild(d); }
        opts.appendChild(wrap);
      });
      const other = document.createElement('input'); other.className = 'perm-other'; other.placeholder = 'Other…';
      other.oninput = () => {
        otherText = other.value.trim();
        if (!q.multiSelect && otherText) { picks.clear(); opts.querySelectorAll('button').forEach((x) => x.classList.remove('sel')); }
        other.classList.toggle('sel', !!otherText);
        compute();
      };
      other.onkeydown = (e) => { if (e.key === 'Enter' && !submit.disabled) submit.click(); };
      opts.appendChild(other);
      qEl.appendChild(opts); el.appendChild(qEl);
    });
    const row = document.createElement('div'); row.className = 'row';
    submit.className = 'allow'; submit.textContent = 'Submit';
    const doSkip = (auto) => {
      stopCountdown();
      vscode.postMessage({ type: 'dialog', requestId: p.requestId, cancelled: true });
      if (auto) system('■ question auto-skipped (' + autoSkipSec + 's)');
      el.remove();
    };
    submit.onclick = () => { stopCountdown(); vscode.postMessage({ type: 'dialog', requestId: p.requestId, answers }); el.remove(); };
    const skip = document.createElement('button'); skip.textContent = 'Skip';
    skip.onclick = () => doSkip(false);
    row.append(submit, skip);
    // Auto-skip countdown (D-028): unattended question cards Skip at zero; any interaction cancels.
    let timer = null;
    const stopCountdown = () => { if (timer) { clearInterval(timer); timer = null; count.remove(); } };
    const count = document.createElement('span'); count.className = 'perm-count';
    if (autoSkipSec > 0) {
      let left = autoSkipSec;
      count.textContent = 'Auto-skip in ' + left + 's';
      row.appendChild(count);
      timer = setInterval(() => {
        if (--left <= 0) return doSkip(true);
        count.textContent = 'Auto-skip in ' + left + 's';
      }, 1000);
      // Any interaction inside the card cancels the countdown (click any button, type Other).
      ['click', 'input', 'keydown'].forEach((ev) => el.addEventListener(ev, stopCountdown, true));
    }
    el.appendChild(row);
    refresh();
    log.appendChild(el); scroll();
  }

  // ---- Control messages from the extension ----
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d.channel) return onSession(d.channel, d.payload);
    switch (d.kind) {
      case 'config':
        fill($('engine'), d.engines, d.engine);
        fill($('model'), d.models, d.model); fill($('effort'), d.efforts, d.effort); fill($('mode'), d.modes, d.mode);
        decorateDefault($('model'), d.defaultModelResolved); decorateDefault($('effort'), d.defaultEffort);
        if (d.version) $('ver').textContent = 'v' + d.version;
        autoSkipSec = d.autoSkipQuestionSeconds || 0;
        engine = d.engine; enabled = d.enabled;
        hacker(d.finalizeQuietSeconds);   // survives a panel reload / another window's edit
        reflect(); break;
      case 'enabled': enabled = d.value; reflect(); break;
      case 'status':
        // `diagnosing` is a LIVE state (P22-S02): the step keeps running, it just changed method —
        // so it belongs in this set, or Stop/Pause would vanish the moment a step got stuck.
        setStatus(d); running = d.state === 'running' || d.state === 'needs-you'
          || d.state === 'finalizing' || d.state === 'diagnosing'; reflect();
        if (d.state === 'needs-you') { const el = ensureAssistant(); setLive(false); } // keep group open for the answer
        break;
      case 'step-started': agents.onEvent(d); paintActivity(); stepChip(hk() ? `▶ BREACHING ${d.step || 'NODE'}` : '▶ ' + (d.step || 'step')); cur = null; break;
      case 'step-done': stepChip(hk() ? `ACCESS GRANTED · ${d.from} → ${d.to}` : `✔ ${d.from} → ${d.to}`); cur = null; break;
      case 'done': agents.onEvent(d); setLive(false); system((hk() ? (d.state === 'error' ? '⚠ ACCESS DENIED — ' : '■ CONNECTION TERMINATED — ') : '■ ')
        + (d.detail || d.state)); running = false; paused = false; stopping = false; resetTokens(); reflect(); break;
      case 'usage': usage(d); break;
      case 'paused': paused = true; setLive(false); reflect(); setStatus({ state: 'paused', detail: d.reason }); break;   // still running; badge on the meter
      case 'resumed': paused = false; reflect(); setStatus({ state: 'running', detail: 'Resumed' }); break;
      case 'info': system(d.text); break;
      case 'splash': splash(d.text); break;
      case 'attached': insertAtCursor($('input'), d.paths.map((p) => '@' + p).join(' ') + ' '); break;
      case 'mcp': renderMcp(d.engine, d.servers || []); break;
      case 'settings': renderSettings(d.values || {}); break;
      // Presence (P10-S06): the element is created on the FIRST message, so an unconfigured
      // workspace — which never sends one — has no presence element in the DOM at all.
      case 'presence': renderPresence(presenceSlot(), d.peers); break;
      case 'lanes': renderLanes(d); break; // P26-S06: only a laned project is ever sent one
      case 'agentAnswer': agentAnswer(d); break; // P27-S04: the Ask button's reply
    }
  });

  // ---- In-composer settings popover (P08-S01): edit planRunner.* without leaving the panel ----
  // Reuses the .mcpmenu float. Host owns the values (getSettings/setSetting) + global-config write.
  const SETTINGS = [
    { key: 'pauseThresholdPct', label: 'Pause @ session %', min: 10, max: 100 },
    { key: 'pauseWeekThresholdPct', label: 'Pause @ week %', min: 10, max: 100 },
    { key: 'pauseFableThresholdPct', label: 'Pause @ Fable week %', min: 10, max: 100 },
    { key: 'usagePollSeconds', label: 'Usage poll (seconds)', min: 10, max: 3600 },
    { key: 'finalizeQuietSeconds', label: 'Finalize quiet (seconds)', min: 0, max: 600 },
    { key: 'maxTurns', label: 'Max turns / step (0 = off)', min: 0, max: 1000 },
    { key: 'maxStepsPerRun', label: 'Max steps / run (0 = off)', min: 0, max: 1000 },
    { key: 'stopAtTime', label: 'Stop at time (blank = off)', type: 'time' },
    { key: 'stallNotifySeconds', label: 'Stall notify (seconds, 0 = off)', min: 0, max: 3600 },
    { key: 'autoSkipQuestionSeconds', label: 'Auto-skip question (seconds, 0 = off)', min: 0, max: 3600 },
  ];
  function closeSettings() { $('settingsmenu').hidden = true; }

  // ================= HACKER MODE (undocumented — see HACKER_MODE.md, gitignored) =================
  // Set the finalize-quiet window to 69s and the panel goes green-on-black. It is a SKIN: a body
  // class, a label table and a canvas. Nothing here touches the loop, and 69 is an ordinary value
  // in the 0–600 range, so the settle window really does wait 69 seconds. Any other value undoes it.
  const hk = () => document.body.classList.contains('hacker');
  // Static-button vocabulary. `hx` is identity when the mode is off, so each call site is a wrap.
  const HACKER_WORDS = {
    '▶ Start': '> EXECUTE', '■ Stop after step': '# HALT AFTER PAYLOAD', '⏹ Stop now': '!! ABORT',
    '⏸ Pause': '|| SUSPEND', '▶ Resume': '> RESUME', '📎 Attach': '📎 UPLOAD', '🔌 MCP': '🔌 UPLINK',
    '⚙ Settings': '⚙ CONFIG.SYS', '? Help': '? MANPAGE', '✋ Interrupt': '✋ KILL -9', 'Send': 'TRANSMIT',
    '↓ New': '↓ INCOMING',
  };
  // Status line: keyed on `state` (a small enum) — `detail` is free-form and still shown, so the
  // step name is never lost. Reads as "INFILTRATING NODE — Running P12-S01".
  const HACKER_STATE = {
    running: 'INFILTRATING NODE', finalizing: 'COVERING TRACKS', 'needs-you': 'AWAITING OPERATOR',
    paused: 'SIGNAL COLD', done: 'MISSION COMPLETE', error: 'INTRUSION FAILED',
  };
  const hx = (t) => (hk() && HACKER_WORDS[t]) || t;
  const RELABEL = ['attach', 'mcp', 'settings', 'help', 'abort', 'stop', 'send', 'jump']; // run/pause are reflect()'s
  function relabel(on) {
    RELABEL.forEach((id) => {
      const b = $(id); if (!b) return;
      if (!b.dataset.plain) b.dataset.plain = b.textContent;
      b.textContent = on ? (HACKER_WORDS[b.dataset.plain] || b.dataset.plain) : b.dataset.plain;
    });
    const ta = $('input');
    if (!ta.dataset.plain) ta.dataset.plain = ta.placeholder;
    ta.placeholder = on ? 'root@plan-runner:~# _' : ta.dataset.plain;
    reflect();   // run/pause labels are computed there — let it re-derive them through hx()
  }
  // Fake POST dump, typed out. Purely decorative; it goes in the log like any other system line.
  let bootTimer = null;
  function stopBoot() { clearInterval(bootTimer); bootTimer = null; }
  function boot() {
    const text = [
      `PLAN RUNNER BIOS ${$('ver').textContent || ''} — NOT A CULT LLC`,
      'MEMORY TEST ................ 640K OK',
      'DETECTING UPLINK ........... OK',
      'BYPASSING ICE .............. OK',
      'DECRYPTING MASTER PLAN ..... OK',
      'ROOT SHELL ACQUIRED',
      '',
      '◤ ACCESS GRANTED — HACKER MODE ENGAGED ◢',
    ].join('\n');
    const el = bubble('system boot', '');
    let i = 0;
    stopBoot();
    bootTimer = setInterval(() => {
      el.textContent = text.slice(0, i += 3); scroll();
      if (i >= text.length) stopBoot();
    }, 24);
  }
  // Matrix rain, deliberately cheap: ~11fps and fully stopped while the panel is hidden — this
  // thing is left running unattended overnight, so a gag must not cost a core.
  const GLYPH = 'アイウエオカキクケコサシスセソタチツテト0123456789ABCDEF$#%&*<>/\\';
  const CELL = 14;
  let rainTimer = null, drops = [];
  // Measure the VIEWPORT, not the element. The canvas is fixed at 100%/100% so they agree — but
  // reading clientWidth made the bug self-reinforcing: a replaced element sized 300x150 reported
  // 300, which then became the bitmap size, which kept it 300 forever.
  function rainSize() {
    const c = $('rain');
    c.width = innerWidth; c.height = innerHeight;
    drops = new Array(Math.ceil(c.width / CELL)).fill(0).map(() => -Math.random() * 40 | 0);
  }
  addEventListener('resize', () => { if (rainTimer) rainSize(); });
  function rain(on) {
    const c = $('rain');
    if (rainTimer) { clearInterval(rainTimer); rainTimer = null; }
    if (!on || document.hidden) { c.getContext('2d').clearRect(0, 0, c.width, c.height); return; }
    rainSize();
    const ctx = c.getContext('2d');
    rainTimer = setInterval(() => {
      ctx.fillStyle = 'rgba(0,0,0,.14)'; ctx.fillRect(0, 0, c.width, c.height);   // trail fade
      ctx.fillStyle = '#00ff41'; ctx.font = CELL + 'px monospace';
      drops.forEach((y, i) => {
        ctx.fillText(GLYPH[Math.random() * GLYPH.length | 0], i * CELL, y * CELL);
        drops[i] = (y * CELL > c.height && Math.random() > .975) ? 0 : y + 1;
      });
    }, 90);
  }
  // Guarded so the normal (non-hacker) panel does literally nothing on a visibility change.
  document.addEventListener('visibilitychange', () => { if (hk() || rainTimer) rain(hk()); });
  function hacker(sec) {
    const on = Number(sec) === 69;
    if (on === hk()) return;                 // idempotent: config + settings both call this
    document.body.classList.toggle('hacker', on);
    relabel(on); rain(on);
    document.querySelectorAll('.splash-logo, .help-logo').forEach((i) => { i.src = logoSrc(); }); // already-built ones
    if (on) boot(); else stopBoot();
  }
  // =============================== end hacker mode ===============================

  function renderSettings(values) {
    hacker(values.finalizeQuietSeconds);   // flips the instant you commit the field
    const menu = $('settingsmenu');
    menu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'mcp-head'; head.textContent = 'Settings — planRunner';
    menu.appendChild(head);
    SETTINGS.forEach((s) => {
      const row = document.createElement('label'); row.className = 'set-row';
      const name = document.createElement('span'); name.className = 'set-label'; name.textContent = s.label;
      const inp = document.createElement('input');
      inp.type = s.type || 'number';
      if (!s.type) { inp.min = s.min; inp.max = s.max; inp.step = 1; }
      const v = values[s.key];
      inp.value = v == null ? '' : v;
      inp.onchange = () => vscode.postMessage({ type: 'setSetting', key: s.key, value: inp.value });
      row.append(name, inp); menu.appendChild(row);
    });
    menu.hidden = false;
  }

  // ---- In-panel help view (P08-S02): self-contained guide, no host round-trip (D-025) ----
  // Authored as markdown + rendered by the vendored renderer; the logo sits on top.
  const HELP_MD = [
    '# Plan Runner',
    '',
    'Plan Runner autonomously drives a **master-plan** project: it runs your plan one step',
    'at a time, each in a fresh Claude (or Codex) context window. When a step\'s work is',
    'committed and `PROGRESS.md`\'s `NEXT:` pointer advances, it tears the session down and',
    'starts the next step — until the plan is complete.',
    '',
    '## The loop',
    '',
    '- **Start** begins the autonomous run at `PROGRESS.md`\'s next step.',
    '- Each step runs in its own fresh session; a commit + pointer-advance ends it.',
    '- When a step needs you, the status turns to **needs-you** — answer in the composer and the loop continues.',
    '- An **owner step** (`[owner-gate: yes]` on its heading) starts no session: the run waits on you. Do it (see `OWNER_TODO.md`), then answer with what you saw — your answer starts the step with your report.',
    '- A checkout that is only behind its remote is pulled for you (`git pull --ff-only`) before a step starts; with uncommitted changes, or a branch that has diverged, the step won\'t **start**. A step won\'t **close** on uncommitted or unpushed work — the loop never builds on top of stranded commits.',
    '- On a two-driver (laned) project, a branch with **no upstream** won\'t start — it names the fix, `git push -u origin <branch>`.',
    '- On a two-driver project, a branch **behind the trunk** (the remote\'s default branch) gets one warning per run in the chat (never a block) — pull the trunk if the plan or contracts changed.',
    "- On a two-driver project, a line per other lane under the status shows that lane's NEXT step, how many steps it has done that your board doesn't show (click to list them), and the plan's combined count — read from their pushed branch, so it is only as fresh as their last push. Read-only; solo projects show nothing.",
    '- A run that ends on `WAIT <step>` keeps looking every 5 minutes and **tells you once** when that step is done. It never starts the run for you; Start, Stop or turning Plan Runner off ends the watch.',
    '- A project can sit in a **subfolder** of its repo: open Plan Runner on the folder that holds `PROGRESS.md`, not on the repo\'s top. Both drivers need 0.8.0 or newer.',
    '- Use **one clone or worktree for each running plan** — two runs in one checkout share a branch and a git index.',
    '- At a plan boundary, the close-out session first *audits* the finished plan — spot-checking each step against the repo and filing a gap step for anything marked done but unmet — before closing it.',
    '',
    '## Controls',
    '',
    '- **Start / Stop after step** — the run toggle. Stopping is *graceful*: it finishes the current step, then halts.',
    '- Click it **again** and it becomes **⏹ Stop now** — the escape hatch when the current turn can\'t finish on its own.',
    '- **Stop now** — halts the whole run immediately, mid-step, without waiting for the step to close out.',
    '- **Interrupt** — interrupts the turn in progress. *Chat only*: during a run use **Pause**, which does the same interrupt while holding the step.',
    '- **Pause / Resume** — hold and resume the same step. Works on both engines.',
    '- Undoing a step is VS Code\'s **Source Control** panel, not a Plan Runner button — you get a diff to read before you throw anything away, and it works per file.',
    '- **Engine / Model / Effort / Mode** — pick the engine (Claude or Codex), its model, reasoning effort, and permission mode.',
    '- **Attach** — hand a file\'s path to Claude to read.',
    '- **MCP** — view, add, and reconnect MCP servers for the active engine.',
    '- **Settings (gear)** — edit the pause limits, poll cadence and run caps in-panel (see below). The presence settings live in VS Code Settings instead.',
    '- **Send** — send a message, or answer a step\'s question.',
    '- The line above the input shows when Claude is working (`✻ Working · 12s`) and how many agents a step has running.',
    "- **Ask** (on any agent row) — asks what that agent is doing right now. A quick Haiku query reads the agent's own log and answers under the row; it never interrupts the step or the agent, and works with or without a run going.",
    '',
    '## Usage meter & pause limits',
    '',
    '- The meter shows **Session**, **Week** (all models) and the per-model week — that third bar is named by whatever `/usage` reports (**Fable** today).',
    '- Each bar has its own pause % in **⚙ Settings**. Whichever one crosses first holds the loop — and it resumes only once *every* limit is back under, so a session reset never releases a weekly hold.',
    '- The per-model limit is scoped to the model you picked: it can\'t hold a run on a different model (that bar dims when it doesn\'t apply).',
    '- A missing reading never pauses anything: the meter keeps its last good numbers rather than blanking, and the gate only ever trips on a real number.',
    '- When a poll fails, the bars **dim** and a ⚠ line says why and how old the reading is — dimmed bars are frozen, not current. Two windows can only disagree if one of them is showing a stale reading.',
    '- **Codex** gets the same Session and Week bars, the same pause limits and the same reset clock — read from its own rollout file, so they only appear once you have run one Codex turn. It has no per-model week, so that bar is hidden; it gains a per-run token counter instead.',
    '',
    '## Adaptive effort',
    '',
    'A plan can pick each step\'s model and effort: `master-plan` asks when it writes the plan, and on **on** tags every step heading (`[model: sonnet]` `[effort: medium]`).',
    '',
    '- **Tags win** over the Model / Effort dropdowns; an untagged plan runs on the dropdowns, exactly as before.',
    '- If a tagged step errors out or is stuck, it is retried **one tier up** — Haiku → Sonnet → Opus → Fable (Codex tops out at its Opus equivalent) — before it stops for you.',
    '- A tagged step that stops without finishing is **nudged once** on the same model to carry on; if it stops again, it waits for you with a **Retry** button that runs it fresh one tier up. A stop never climbs a tier by itself.',
    '- Owner-gated steps never escalate.',
    '',
    '## Leaving it running overnight',
    '',
    '- **⚙ Settings** also holds the usage-poll cadence, the finalize-quiet window, and optional run caps — max turns per step, max steps per run, and a `HH:MM` stop-at-time. All off by default.',
    '- **Stall notify** (seconds, off by default): a live turn that goes silent that long fires one OS notification and a panel line. Notify-only — the turn is never killed.',
    '- **Auto-skip question** (seconds, off by default): an unattended question card counts down and Skips itself, so a run doesn\'t strand on a question. Questions only, *never* a permission prompt; touching the card cancels the countdown.',
    '- A **needs-you** step also raises an OS notification, and every completed step is appended to `.plan-runner/runs.jsonl`.',
    '',
    '## Presence (optional)',
    '',
    'If you run a presence server, a line under the status shows who else is on this project —',
    'or "only you". It is **advisory only**: nothing it does can block, delay, or fail a step.',
    '',
    '- Set `planRunner.presenceUrl` + `planRunner.presenceToken` in **VS Code Settings** (search `planRunner.presence`) — not in the ⚙ menu above. Both empty, which is how it ships, means presence is entirely dark.',
    '- The project is identified by your git remote, so two clones agree; heartbeats fire only while this panel is **visible**, so last-seen always under-reports.',
    '- The server also serves a dashboard of every project it has heard about, plus each person\'s account-usage row. Anyone with the token sees all of it — keep it on a private network.',
    '',
    '## Where it docks',
    '',
    'Plan Runner lives in a panel. **Drag its tab to the secondary side bar** (the right edge)',
    'to keep it open beside your editor — it stays put across sessions.',
    '',
    '## Self-update',
    '',
    'Side-loaded builds poll GitHub Releases and offer to install a newer `.vsix`, then reload.',
  ].join('\n');
  function closeHelp() { $('helpview').hidden = true; }
  function toggleHelp() {
    const v = $('helpview');
    if (!v.hidden) return closeHelp();          // toggle closed
    closeMcp(); closeSettings();
    if (!v.dataset.built) {                      // build once, lazily
      const bar = document.createElement('div'); bar.className = 'help-bar';
      const close = document.createElement('button'); close.className = 'help-close';
      close.textContent = '✕ Close'; close.onclick = closeHelp;
      bar.appendChild(close); v.appendChild(bar);
      if (logoUri) {
        const img = document.createElement('img');
        img.className = 'help-logo'; img.src = logoSrc(); img.alt = 'Plan Runner';
        img.onerror = () => img.remove();         // asset missing → hide gracefully
        v.appendChild(img);
      }
      if (window.renderMarkdown) { v.appendChild(window.renderMarkdown(HELP_MD)); addCopyButtons(v); }
      v.dataset.built = '1';
    }
    v.hidden = false; v.scrollTop = 0;
  }

  // ---- In-composer MCP popover (P02-S07): no modal; the active engine's servers + actions ----
  function mcpAction(action, server) { vscode.postMessage({ type: 'mcpAction', action, server }); closeMcp(); }
  function closeMcp() { $('mcpmenu').hidden = true; }
  function renderMcp(eng, servers) {
    const menu = $('mcpmenu');
    menu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'mcp-head'; head.textContent = `MCP servers — ${eng}`;
    menu.appendChild(head);
    if (!servers.length) {
      const empty = document.createElement('div');
      empty.className = 'mcp-empty'; empty.textContent = 'No MCP servers configured yet.';
      menu.appendChild(empty);
    }
    servers.forEach((s) => {
      const row = document.createElement('div'); row.className = 'mcp-row';
      const name = document.createElement('span'); name.className = 'mcp-name'; name.textContent = s.name;
      const stat = document.createElement('span'); stat.className = 'mcp-status'; stat.textContent = s.status || 'unknown';
      const auth = document.createElement('button'); auth.textContent = 'Auth/status'; auth.onclick = () => mcpAction('get', s.name);
      const rm = document.createElement('button'); rm.textContent = 'Remove'; rm.onclick = () => mcpAction('remove', s.name);
      row.append(name, stat, auth, rm);
      menu.appendChild(row);
    });
    const actions = document.createElement('div'); actions.className = 'mcp-actions';
    [['Add server…', 'add'], ['Reconnect', 'reconnect'], ['Open config', 'open']].forEach(([label, action]) => {
      const b = document.createElement('button'); b.textContent = label; b.onclick = () => mcpAction(action); actions.appendChild(b);
    });
    menu.appendChild(actions);
    menu.hidden = false;
  }
  // Usage meter. Snapshot already keeps last-good, so a null value = "no reading yet";
  // never zero a painted bar (that's the anti-flicker rule from §Usage snapshot).
  function usage(d) {
    $('meter').hidden = false;
    const codex = d.engine === 'codex';
    $('tokrow').style.display = codex ? 'flex' : 'none'; // inline display beats the .gauge{display:flex} rule
    const m = $('meter');
    $('flabel').textContent = d.fableLabel || 'Fable';
    // The per-model week is scoped to the run's model (same rule as the gate) — shown always so
    // the number is readable, dimmed when it cannot pause THIS run.
    const modelScoped = !!(d.model && d.fableLabel
      && String(d.model).toLowerCase().includes(String(d.fableLabel).toLowerCase()));
    $('frow').classList.toggle('inert', !modelScoped);
    // Codex has no per-model weekly window AT ALL (D-075, measured 223/223) — so that bar is
    // ABSENT, not empty and not repurposed. An empty third bar would read as "0% used".
    $('frow').hidden = codex;
    if (codex) $('tokval').textContent = sessionTokens ? fmt(sessionTokens) : '—';
    // Both engines now feed the same bars from the same snapshot (P16-S08) — one renderer, no
    // engine branch. Each bar carries its OWN limit, so over/warn is per-row: whichever one trips
    // is the one that pauses, and the loop stays paused until every one of them is back under.
    paintGauge($('srow'), $('sbar'), $('spct'), d.session, d.threshold);
    paintGauge($('wrow'), $('wbar'), $('wpct'), d.week, d.weekThreshold);
    if (!codex) paintGauge($('frow'), $('fbar'), $('fpct'), d.fable, modelScoped ? d.fableThreshold : null);
    m.classList.toggle('paused', !!d.paused);
    // The reset clock (D-076): whatever the snapshot supplied, for whichever engine supplied it.
    setReset($('srst'), d.sessionResets);
    setReset($('wrst'), d.weekResets);
    // The two CLAUDE sources disagreeing, only while they do (P16-S06). Codex has one source, so
    // the host never sends this for it. The host sends a formed sentence or null — this decides
    // nothing, same contract as the reset clock above.
    setReset($('udiv'), d.divergence ? '↯ ' + d.divergence : '');
    paintUsageError(d);
  }
  // Hidden when there is nothing to say — an empty span would still take the row's flex gap, and
  // "no clock" must cost no pixels (never "unknown", never a zero clock).
  function setReset(el, text) { el.textContent = text || ''; el.hidden = !text; }
  // One bar + its own pause limit. A null limit means this bar can't pause the run (Codex, or a
  // model-scoped limit while another model is picked): paint the number, never the alarm.
  function paintGauge(row, bar, txt, v, limit) {
    paintBar(bar, txt, v);
    const live = v != null && limit != null;
    row.classList.toggle('over', live && v >= limit);
    row.classList.toggle('warn', live && v >= limit - 10 && v < limit);
    row.title = limit != null ? `Pauses the loop at ${limit}% — change it in ⚙ Settings` : '';
  }
  // A meter stuck on "—" used to say nothing about WHY (a dead poll, a missing claude, a parse
  // failure all looked identical). Show the reason when there is no reading at all, and date the
  // reading in the tooltip when we're painting a stale one.
  //
  // The ⚠ used to be gated on `blank` — nothing painted yet — which meant it could only ever appear
  // BEFORE the first good reading. After that the bars keep their last-good numbers on every failed
  // poll (the §Usage snapshot anti-flicker rule, still right), so a frozen meter and a live one were
  // pixel-identical and the only tell was a hover tooltip. Two windows on one account then quietly
  // disagree by however much drifted while one of them stopped polling. Say it on EVERY failed poll,
  // and dim the bars so the numbers themselves read as untrustworthy. (D-058)
  //
  // Engine-agnostic since P16-S08: a Codex reading fails the same ways (no rollout yet, a torn
  // file) and its error is worth exactly as much as Claude's — the reader phrases its own reason.
  function paintUsageError(d) {
    const e = $('uerr');
    const painted = d.session != null || d.week != null; // a last-good reading is on screen
    const stale = !!d.error;                             // ...and the latest poll did not refresh it
    const age = d.checked ? ` · reading from ${agoText(Date.now() - d.checked)} ago` : '';
    e.hidden = !stale;
    if (stale) e.textContent = '⚠ ' + d.error + (painted ? ` — showing the last good reading${age}` : '');
    $('meter').classList.toggle('stale', stale && painted);
    $('meter').title = d.error ? `Last usage check failed: ${d.error}${age}`
      : (d.checked ? `Usage checked ${agoText(Date.now() - d.checked)} ago` : '');
  }
  function agoText(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? s + 's' : (s < 3600 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h');
  }
  function paintBar(bar, txt, v) {
    if (v == null) return;            // keep last-good; never blank
    bar.value = v; txt.textContent = v + '%';
  }

  // items are plain strings (model/effort/engine) OR {value,label} objects (permission modes).
  function fill(sel, items, chosen) {
    sel.innerHTML = '';
    (items || []).forEach((it) => {
      const val = typeof it === 'string' ? it : it.value;
      const o = document.createElement('option');
      o.value = val; o.textContent = typeof it === 'string' ? it : it.label;
      if (val === chosen) o.selected = true;
      sel.appendChild(o);
    });
  }

  // The '(default)' option reads just "default" when the dropdown is closed, but "default - <what it
  // resolves to>" when open, so people see what Plan Runner's default actually is (S0093). Native
  // <select> shows the same text open/closed, so we swap it on open (mousedown) and restore on close.
  function defaultOption(sel) { return [...sel.options].find((o) => o.value === '(default)'); }
  function decorateDefault(sel, resolved) {
    const o = defaultOption(sel);
    if (!o) return;
    o.dataset.expanded = resolved ? ('default - ' + resolved) : 'default';
    o.textContent = 'default'; // collapsed form (no parens)
  }
  function wireDefaultSwap(sel) {
    const set = (open) => { const o = defaultOption(sel); if (o) o.textContent = open ? (o.dataset.expanded || 'default') : 'default'; };
    sel.addEventListener('mousedown', () => set(true));
    ['blur', 'change'].forEach((e) => sel.addEventListener(e, () => set(false)));
  }
  // Presence sits under the status line, and only once presence has actually reported (P10-S06).
  let presenceEl = null;
  function presenceSlot() {
    if (!presenceEl) { presenceEl = document.createElement('div'); app.insertBefore(presenceEl, log); }
    return presenceEl;
  }
  // Other lanes (P26-S06, §Lane view): one read-only line each plus the combined count, under the
  // status line. Lane names and pointers come off someone else's branch — textContent only. The
  // `presence` class is deliberate: same quiet advisory look, same layering.
  let lanesEl = null;
  function renderLanes(d) {
    if (!lanesEl) { lanesEl = document.createElement('div'); lanesEl.className = 'presence lanes'; app.insertBefore(lanesEl, log); }
    lanesEl.textContent = '';
    const line = (cls) => lanesEl.appendChild(Object.assign(document.createElement('div'), { className: cls }));
    for (const l of d.lines || []) {
      const row = line('lane' + (l.dim ? ' dim' : ''));
      row.append(l.pre);
      if (l.steps && l.steps.ids.length) {
        const ids = Object.assign(document.createElement('div'), { className: 'laneids', hidden: true,
          textContent: l.steps.ids.join(', ') });
        const b = Object.assign(document.createElement('button'), { className: 'lanesteps', textContent: l.steps.text });
        b.setAttribute('aria-expanded', 'false');
        b.addEventListener('click', () => { ids.hidden = !ids.hidden; b.setAttribute('aria-expanded', String(!ids.hidden)); });
        row.append(b, l.post, ids);
      } else row.append(l.steps ? l.steps.text : '', l.post);
    }
    if (d.combined) line('lane').textContent = d.combined;
  }
  // Needs-you says WHY it waits (P31-S04, D-153): `cause` from the runner; errored keeps its detail.
  function needsYouText(d) {
    if (d.cause === 'asked') return `Needs you: ${String(d.question || '').replace(/^NEEDS OWNER:\s*/, '')}`;
    if (d.cause === 'stopped') return d.retryTier
      ? `Stopped twice on ${d.tier} without finishing. Answer in the chat, or Retry on ${d.retryTier}`
      : 'Stopped without finishing. Tell it what to do in the chat, or Stop.';
    return d.detail || d.state;
  }
  let lastState;
  function setStatus(d) {
    const s = $('status');
    const phrase = hk() && HACKER_STATE[d.state];   // detail rides along, so the step is never lost
    const text = d.state === 'needs-you' ? needsYouText(d) : (d.detail || d.state);
    s.textContent = phrase ? `${phrase} — ${text}` : text;
    if (d.state === 'needs-you' && d.retryTier) { // a fresh session one tier up — the host decides
      const b = document.createElement('button');
      b.textContent = 'Retry';
      b.onclick = () => { b.disabled = true; vscode.postMessage({ type: 'retryUp' }); };
      s.append(' ', b);
    }
    // Three looks, not two: working · stuck-and-switching-method · waiting on you. A `diagnosing`
    // step is still running, so it must not read as a plain `running` one (P22-S02).
    s.className = 'status' + (d.state === 'needs-you' ? ' needs-you'
      : d.state === 'diagnosing' ? ' diagnosing' : '');
    // On ENTERING needs-you, pull attention to the banner and put the cursor in the
    // composer. Guard on the transition so a repeated needs-you doesn't steal focus mid-answer.
    if (d.state === 'needs-you' && lastState !== 'needs-you') { s.scrollIntoView(); $('input').focus(); }
    lastState = d.state;
  }
  function reflect() {
    // Never disable Start — a dead button reads as "broken". If the workspace is Off or
    // not a master-plan project, the click still fires and the host explains why.
    // Three controls used to be a variant of "stop"/"abort" and were trivially mixed up (D-057);
    // each now says WHAT it halts and WHEN. The run toggle escalates on the second click.
    $('run').textContent = hx(!running ? '▶ Start' : (stopping ? '⏹ Stop now' : '■ Stop after step'));
    $('run').classList.toggle('primary', !running);
    $('abort').hidden = !running || stopping; // once the toggle itself reads "⏹ Stop now", don't show two
    $('pause').hidden = !running;               // manual hold, both engines (P07-S02 · P16-S09 D-077)
    $('pause').textContent = hx(paused ? '▶ Resume' : '⏸ Pause');
    // ✋ Interrupt is a CHAT control. During a run Pause is the same interrupt done safely (it holds
    // the step); a raw one desyncs the loop, so the button is not offered while running (D-057).
    $('stop').hidden = running;
    $('run').title = !running ? 'Start the autonomous loop'
      : (stopping ? 'Halt the run now, without finishing the current step'
                  : 'Finish the current step, then halt — click again to halt immediately');
    // Engine is run-scoped (poller + session bind to it) — lock it while running (P09-S04).
    $('engine').disabled = running;
    $('engine').title = running ? 'Stop the run to switch engine' : 'Engine';
  }
  function insertAtCursor(ta, text) {
    const s = ta.selectionStart, e = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    ta.focus(); ta.selectionStart = ta.selectionEnd = s + text.length;
  }

  // ---- Composer wiring ----
  // Codex token counter is per-run: zero it at each run start (and on 'done') so a second run
  // never shows the first run's total (P09-S04).
  function resetTokens() { sessionTokens = 0; $('tokval').textContent = '—'; }
  // The toggle escalates: click 1 = graceful (finish the step, then halt), click 2 = halt now. The
  // escalation itself lives host-side in Runner.stop() so the command palette gets it too — this
  // only relabels the button so the escape hatch is visible before you need it (D-057).
  $('run').onclick = () => {
    if (!running) { stopping = false; resetTokens(); return vscode.postMessage({ type: 'start' }); }
    stopping = true; reflect();
    vscode.postMessage({ type: 'stop' });
  };
  $('abort').onclick = () => vscode.postMessage({ type: 'abort' }); // hard teardown now (P07-S01)
  $('pause').onclick = () => vscode.postMessage({ type: paused ? 'resume' : 'pause' }); // manual hold (P07-S02)
  $('stop').onclick = () => vscode.postMessage({ type: 'interrupt' });

  // Orca has no host file dialog: its shim picks + uploads the bytes, then posts `attached` (P30-S13).
  $('attach').onclick = () => (window.__ORCA__ ? window.__ORCA__.attach() : vscode.postMessage({ type: 'attach' }));
  $('mcp').onclick = () => {
    if (!$('mcpmenu').hidden) return closeMcp();        // toggle closed
    closeSettings(); closeHelp();
    vscode.postMessage({ type: 'mcpList' });            // host replies with {kind:'mcp'} → renderMcp opens it
  };
  $('settings').onclick = () => {
    if (!$('settingsmenu').hidden) return closeSettings();   // toggle closed
    closeMcp(); closeHelp();
    vscode.postMessage({ type: 'getSettings' });        // host replies with {kind:'settings'} → renderSettings opens it
  };
  $('help').onclick = toggleHelp;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMcp(); closeSettings(); closeHelp(); } });
  $('engine').onchange = (e) => vscode.postMessage({ type: 'setEngine', value: e.target.value });
  $('model').onchange = (e) => vscode.postMessage({ type: 'setModel', value: e.target.value });
  $('effort').onchange = (e) => vscode.postMessage({ type: 'setEffort', value: e.target.value });
  wireDefaultSwap($('model')); wireDefaultSwap($('effort')); // collapsed "default" ↔ expanded "default - …" (S0093)
  $('mode').onchange = (e) => vscode.postMessage({ type: 'setMode', value: e.target.value });
  function send() {
    const ta = $('input'); const text = ta.value.trim();
    if (!text) return;
    stuck = true;   // sending your own message always pins back to the latest
    bubble('user', text); ta.value = ''; cur = null; setLive(true);
    vscode.postMessage({ type: 'send', text });
  }
  $('jump').onclick = () => scroll(true);   // jump back to latest and re-stick
  $('send').onclick = send;
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  vscode.postMessage({ type: 'ready' });
})();
