'use strict';
// Panel → worker on Orca (PLAN-30 S10, research 20 §2). One entry per `case` in src/extension.js
// onMessage — the same behaviour, re-expressed for Orca: per-project state from projects.js,
// settings through `settings.get/set`, files through `editor.open` with a WORKSPACE-RELATIVE path,
// MCP CLIs through `terminal.create`. A case that needs a native dialog on VS Code answers with a
// form request ({ kind: 'form', form }, S16 renders it); a research-20 gap answers with an info line.
// The test (test/orca-router.test.js) fails if extension.js gains a case this table lacks.
const path = require('path');
const { guard } = require('./guard');
const { writeChunk } = require('./attach');

const ENGINES = ['claude', 'codex'];

function defaults() {
  return {
    session: require('../../src/session'),
    engine: require('../../src/engine'),
    mcp: require('../../src/mcp'),
    skills: require('../../src/skills'),
    isMasterPlan: require('../../src/progress').isMasterPlan,
    readPointer: require('../../src/progress').readPointer,
    findCodex: require('../../src/codex-path').findCodex,
    answerAsk: require('../../src/agent-ask').answerAsk,
    laneRefresher: require('../../src/lanes').laneRefresher,
    resetText: require('../../src/usage').resetText,
    settingSpec: require('../../src/settings-spec'),
    autoReviewMsg: () => require('../../src/codex').AUTO_REVIEW_UNAVAILABLE_MSG,
  };
}

// Same summary as extension.js installSkills(): a line only when something changed or got stuck.
function installSkills(skills, force) {
  try {
    const results = skills.install({ force });
    const names = [...new Set(results.filter((r) => r.action === 'installed' || r.action === 'updated').map((r) => r.name))];
    const stuck = [...new Set(results.filter((r) => r.action === 'backup-failed').map((r) => r.name))];
    const note = names.length ? `Skills ${force ? 'updated' : 'installed'}: ${names.join(', ')}` : null;
    return stuck.length ? [note, `Skills left as-is (backup failed): ${stuck.join(', ')}`].filter(Boolean).join(' · ') : note;
  } catch (e) {
    return `Could not install skills: ${String((e && e.message) || e)}`;
  }
}

// `post` records into the focused project's replay and posts; `send` only posts (main.mjs).
function createRouter({ orca, projects, post, send = post, version = '', log = console.error, ...over }) {
  const d = { ...defaults(), ...over };
  const { SETTING_SPEC, clampSetting } = d.settingSpec;
  const call = (method, params) => orca.host.call(method, params);
  const info = (text) => post({ kind: 'info', text });
  // S17 owns the per-project title; until then one title, never a button (22 H6).
  const notify = (body) => Promise.resolve().then(() => call('notifications.show', { title: 'Plan Runner', body }))
    .catch((e) => log('[plan-runner] notifications.show failed:', e));
  const refreshLanes = d.laneRefresher((item) => projects.postFor(projects.focused(), item));

  const caps = (rec) => d.engine.capabilities(rec.state.engine, null); // S15 persists the model catalog
  const runner = (p) => (p && projects.records.get(p)?.runner) || null;
  const running = (p) => !!runner(p)?.running;
  const wsId = (rec) => rec.workspaceIds.values().next().value || null;

  async function settings() {
    const r = await call('settings.get', {});
    return (r && r.settings) || {};
  }

  // extension.js clampSelections(): snap picks the engine no longer offers back to its first item.
  function clampSelections(rec) {
    const c = caps(rec), s = rec.state;
    const ids = d.engine.modelValues(c.models);
    if (!ids.includes(s.model)) s.model = ids.includes(s.model + '[1m]') ? s.model + '[1m]' : ids[0];
    if (!c.efforts.includes(s.effort)) s.effort = c.efforts[0];
    if (!c.permissionModes.some((pm) => pm.value === s.mode)) s.mode = c.permissionModes[0].value;
  }

  async function configItem(rec) {
    const c = caps(rec), s = rec.state, set = await settings();
    return { kind: 'config', enabled: s.enabled, engine: s.engine, model: s.model, effort: s.effort, mode: s.mode,
      version, engines: ENGINES, models: c.models, efforts: c.efforts, modes: c.permissionModes,
      defaultModelResolved: null, defaultEffort: s.engine === 'claude' ? 'high' : null,
      autoSkipQuestionSeconds: set.autoSkipQuestionSeconds ?? SETTING_SPEC.autoSkipQuestionSeconds.def,
      finalizeQuietSeconds: set.finalizeQuietSeconds ?? SETTING_SPEC.finalizeQuietSeconds.def };
  }
  const sendConfig = async (rec) => post(await configItem(rec));

  // extension.js postUsage(): the frozen §Webview⇄host usage shape.
  function usageItem(rec) {
    const s = projects.usage(rec.state.engine).snapshot() || {};
    const r = rec.runner;
    return { kind: 'usage', engine: rec.state.engine, session: s.session, week: s.week,
      fable: s.fable, fableLabel: s.fableLabel, max: s.max, threshold: s.threshold,
      weekThreshold: s.weekThreshold, fableThreshold: s.fableThreshold,
      model: r && r.running ? r.gateModel() : projects.project(rec).model,
      paused: !!(r && r.paused), error: s.error, checked: s.checked,
      sessionResets: d.resetText(s.sessionResetsAt), weekResets: d.resetText(s.weekResetsAt),
      divergence: s.divergence };
  }
  const postUsage = (rec) => post(usageItem(rec));

  async function postSettings() {
    const set = await settings();
    const values = {};
    for (const [key, spec] of Object.entries(SETTING_SPEC)) values[key] = set[key] ?? spec.def;
    post({ kind: 'settings', values });
  }

  // `out` = post, or `send` on ready: re-said on every page load, so never kept in the replay log.
  function notifyIfAutoReviewGated(rec, out = post) {
    if (rec.state.engine === 'codex' && caps(rec).autoReviewUnavailable) out({ kind: 'info', text: d.autoReviewMsg() });
  }

  // P09-S12 on Orca: editor.open takes a workspace id and a path RELATIVE to it (research 20 §4).
  async function openFile(p, raw) {
    if (!raw || !p) return;
    const rel = path.isAbsolute(raw) ? path.relative(p, raw) : path.normalize(raw);
    const id = wsId(projects.record(p));
    if (!id || !rel || rel.startsWith('..') || path.isAbsolute(rel))
      return info(`Could not open ${raw} — Orca opens only files inside this workspace.`);
    try { await call('editor.open', { workspaceId: id, path: rel.split(path.sep).join('/') }); }
    catch { info(`Could not open ${raw}.`); }
  }

  async function mcpAction(p, rec, m) {
    const eng = rec.state.engine;
    if (m.action === 'reconnect') {
      d.engine.provider(eng).stop(p);
      return info('MCP: session reset — reconnects on the next run.');
    }
    if (m.action === 'open') // research 20 gap 3: the file is outside every workspace
      return info('MCP config: Orca cannot open a file outside the workspace (research 20 gap 3) — run `claude mcp list` in a terminal.');
    if (!['add', 'remove', 'get'].includes(m.action) || (m.action !== 'add' && !m.server)) return;
    const arg = d.mcp.serverArg(m.action, m.server);
    if (arg == null) return info(`Refusing MCP server name "${m.server}" — unexpected characters.`);
    let exe = 'claude';
    if (eng === 'codex') {
      const c = d.findCodex();
      if (!c) return info('Codex CLI not found — install it and run `codex login`, then try again.');
      exe = `"${c}"`;
    }
    const id = wsId(rec);
    if (!id) return info('Open this project as an Orca workspace to run the MCP CLI.');
    await call('terminal.create', { workspaceId: id, title: `${eng} mcp`, command: `${exe} mcp ${arg}` });
  }

  // One entry per `case` in extension.js onMessage. `p` = the focused project's path (or null).
  const handlers = {
    // A page (re)loaded: fresh config/usage/opening refresh the snapshot, then the replay rebuilds
    // the transcript and the cards still waiting (S11). Nothing focused → just the opening splash.
    async ready(p) {
      if (!p) { for (const item of projects.opening()) post(item); return; }
      const rec = projects.record(p);
      projects.replay(p, [await configItem(rec), usageItem(rec), ...projects.opening()]);
      notifyIfAutoReviewGated(rec, send);
      if (d.isMasterPlan(p)) refreshLanes(p, '');
    },
    async start(p) {
      if (!p) { const msg = 'Open a project folder first.'; info(msg); notify(msg); return; }
      const rec = projects.record(p);
      if (!d.isMasterPlan(p)) {
        const msg = `No PROGRESS.md in ${rec.name} — not a master-plan project. Run the master-plan skill here first.`;
        info(msg); notify(msg); return;
      }
      // VS Code's "Turn On & Start" warning button has no worker dialog on Orca → an in-panel form.
      if (!rec.state.enabled) return post({ kind: 'form', form: 'turnOnAndStart', text: 'Plan Runner is Off for this workspace.' });
      if (!running(p)) rec.replay.reset(); // a new run starts a new transcript (research 24 §2)
      info(`Starting — NEXT: ${d.readPointer(p, '')}`);
      projects.runnerFor(p)?.start();
    },
    stop: (p) => runner(p)?.stop(),           // graceful (D-022)
    abort: (p) => runner(p)?.abort(),         // hard, mid-step
    pause: (p) => runner(p)?.pauseManual(),   // either engine (D-077)
    resume: (p) => runner(p)?.resumeManual(),
    send(p, m) {
      if (!p) return;
      if (running(p)) return runner(p).answer(m.text);
      const pr = projects.project(projects.record(p));
      d.engine.provider(pr.engine).chat({ id: p, cwd: p, prompt: m.text,
        options: { model: pr.model, effort: pr.effort, permissionMode: pr.mode } });
    },
    interrupt(p) {
      // During a run the loop must hear it (extension.js 'interrupt'); with no run, the raw interrupt.
      if (running(p)) runner(p).interruptTurn();
      else if (p) d.engine.provider(projects.record(p).state.engine).interrupt(p);
    },
    openFile: (p, m) => openFile(p, String(m.path || '')),
    askAgent(p, m) {
      d.answerAsk(m, p, (item) => projects.postFor(p, item)).catch((e) => log('[plan-runner] answerAsk failed:', e));
    },
    permission(p, m) {
      projects.answered(m.requestId);
      d.session.resolvePermission({ requestId: m.requestId, decision: m.decision });
    },
    dialog(p, m) {
      projects.answered(m.requestId);
      d.session.resolveDialog({ requestId: m.requestId, answers: m.answers, cancelled: m.cancelled });
    },
    async setEngine(p, m) {
      if (!p) return;
      const rec = projects.record(p);
      if (running(p)) { info('Stop the run to switch engine.'); return sendConfig(rec); }
      const next = ENGINES.includes(m.value) ? m.value : 'claude';
      if (next === 'codex' && !d.findCodex()) {
        info('Codex CLI not found. Install it and run `codex login`, then pick Codex again.');
        return sendConfig(rec);
      }
      rec.state.engine = next;
      clampSelections(rec);
      if (rec.runner) rec.runner.usageGate = projects.usage(next); // its own engine's meter (P30-S03)
      await sendConfig(rec);
      notifyIfAutoReviewGated(rec);
      postUsage(rec);
    },
    setModel(p, m) {
      if (!p) return;
      const rec = projects.record(p);
      const ids = d.engine.modelValues(caps(rec).models);
      rec.state.model = ids.includes(m.value) ? m.value : ids[0];
      postUsage(rec); // the per-model bar is scoped to the pick
    },
    setEffort(p, m) {
      if (!p) return;
      const rec = projects.record(p), efforts = caps(rec).efforts;
      rec.state.effort = efforts.includes(m.value) ? m.value : efforts[0];
    },
    setMode(p, m) {
      if (!p) return;
      const rec = projects.record(p), modes = caps(rec).permissionModes.map((pm) => pm.value);
      rec.state.mode = modes.includes(m.value) ? m.value : modes[0];
    },
    getSettings: () => postSettings(),
    async setSetting(p, m) {
      const v = clampSetting(m.key, m.value);
      if (v === undefined) return; // unknown key / invalid value
      await call('settings.set', { key: m.key, value: v });
      await postSettings();
    },
    // showOpenDialog has no worker twin: on Orca the frame's 📎 uploads `attach.chunk`s instead (S13),
    // so this message only arrives from an older page; the form is its fallback.
    attach: () => post({ kind: 'form', form: 'attach' }),
    mcpList(p) {
      const eng = p ? projects.record(p).state.engine : 'claude';
      post({ kind: 'mcp', engine: eng, servers: d.mcp.servers(eng, p ? d.session.mcpStatus(p) : {}) });
    },
    mcpAction(p, m) { if (p) return mcpAction(p, projects.record(p), m); },
  };

  async function route(p, m) {
    const h = m && Object.hasOwn(handlers, m.type) ? handlers[m.type] : null;
    if (h) await h(p, m);
  }

  // The 5 manifest commands. Each acts on the FOCUSED project.
  const commands = {
    'planRunner.toggle': () => {
      const p = projects.focused();
      if (!p) return notify('Open a project folder first.');
      projects.setEnabled(p, !projects.record(p).state.enabled);
    },
    'planRunner.start': () => route(projects.focused(), { type: 'start' }),
    'planRunner.stop': () => route(projects.focused(), { type: 'stop' }),
    // INV-8: a human types the step id and the reason — on Orca in the panel's form (S16). The
    // worker cannot open the panel (no host method), so it posts the form and says where it is.
    'planRunner.breakClaim': () => {
      if (!projects.focused()) return notify('Open a project folder first.');
      post({ kind: 'form', form: 'breakClaim' });
      notify('Break a step claim: open the Plan Runner panel to name the step and the reason.');
    },
    'planRunner.installSkills': () => {
      const note = installSkills(d.skills, true) || 'Skills already up to date.';
      notify(note); info(note);
    },
  };

  // 📎's bytes from the frame (S13): one `attach.chunk` request per ≤ 48 KiB, into the FOCUSED project.
  async function attachChunk(m) {
    const p = projects.focused();
    if (!p) throw new Error('Open a project folder first.');
    return writeChunk(p, m);
  }

  function register() {
    for (const [id, fn] of Object.entries(commands)) orca.commands.register(id, guard(fn, id, log));
    orca.panels.handle('attach.chunk', guard(attachChunk, 'attach.chunk', log));
  }

  return { route, register, handlers, commands, attachChunk };
}

module.exports = { createRouter, installSkills };
