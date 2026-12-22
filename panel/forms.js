// In-panel forms for the worker's dialogs (PLAN-30 S16, research 20 gaps #1 and #3). Orca gives a
// worker no dialog and a frame no prompt()/confirm(), so each VS Code showInputBox / modal warning
// becomes an overlay here. Loaded after chat.js and never touches it: it hears the same `message`
// events, renders each item of kind form, and answers with a `msg` of type form. Text is set with
// textContent / .value only — never innerHTML. The validator is shared: router.js requires this
// file, so the worker refuses exactly what the form refuses (INV-8: a break needs both fields).
(function () {
  const FIELDS = {
    breakClaim: [
      { name: 'step', label: 'Which step\'s claim should be broken? (e.g. P18-S04)', error: 'Name the step whose claim you are breaking.' },
      { name: 'reason', label: 'Why are you breaking it?', error: 'A break must be attributed: give a reason.' },
    ],
    laneName: [{ name: 'name', label: 'Your lane name (planRunner presenceName)', error: 'Name your lane.' }],
    presenceToken: [{ name: 'token', label: 'Presence token', secret: true, error: 'Paste the presence token.' }],
  };
  const TITLE = {
    turnOnAndStart: 'Plan Runner is Off', breakClaim: 'Break a Step Claim', breakClaimConfirm: 'Break the claim?',
    laneName: 'Name your lane', presenceToken: 'Presence token', attach: 'Attach files', updateNow: 'Plan Runner update',
  };
  const SUBMIT = {
    turnOnAndStart: 'Turn On & Start', breakClaim: 'Next', breakClaimConfirm: 'Break claim',
    laneName: 'Save & Start', presenceToken: 'Save', attach: 'Choose files…', updateNow: 'Update now',
  };

  // → the first missing field's error, or null. A form with no fields always validates.
  function validate(form, values) {
    for (const f of FIELDS[form] || []) if (!String((values || {})[f.name] || '').trim()) return f.error;
    return null;
  }

  if (typeof module !== 'undefined') module.exports = { validate, FIELDS };
  if (typeof window === 'undefined') return;

  const vscode = window.acquireVsCodeApi();
  const open = new Map(); // form name → its overlay; a replayed form replaces its live twin
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  function close(form) { open.get(form)?.remove(); open.delete(form); }
  function answer(form, extra) { close(form); vscode.postMessage({ type: 'form', form, ...extra }); }

  function render(d) {
    const form = String(d.form || '');
    close(form);
    const box = el('form', 'orca-form');
    box.appendChild(el('div', 'orca-form-title', TITLE[form] || form));
    if (d.text) box.appendChild(el('p', 'orca-form-text', d.text));
    const inputs = (FIELDS[form] || []).map((f) => {
      const label = el('label', 'orca-form-field', f.label);
      const input = el('input');
      input.name = f.name; input.type = f.secret ? 'password' : 'text'; input.autocomplete = 'off';
      label.appendChild(input); box.appendChild(label);
      return input;
    });
    const err = el('p', 'orca-form-error');
    const row = el('div', 'orca-form-actions');
    const ok = el('button', 'primary', SUBMIT[form] || 'OK'); ok.type = 'submit';
    const cancel = el('button', null, 'Cancel'); cancel.type = 'button';
    cancel.onclick = () => answer(form, { cancelled: true });
    row.append(ok, cancel); box.append(err, row);
    box.onsubmit = (e) => {
      e.preventDefault();
      const values = Object.fromEntries(inputs.map((i) => [i.name, i.value.trim()]));
      const why = validate(form, values);
      if (why) { err.textContent = why; return; }
      if (form === 'attach') window.__ORCA__.attach(); // the click is the gesture the picker needs
      answer(form, values);
    };
    const overlay = el('div', 'orca-overlay');
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    open.set(form, overlay);
    (inputs[0] || ok).focus();
  }

  // MCP "Open config" on Orca: the file is outside every workspace, so it is shown read-only in the
  // popover chat.js already owns (#mcpmenu), in place of its server list.
  function mcpConfig(d) {
    const menu = document.getElementById('mcpmenu');
    if (!menu) return;
    menu.textContent = '';
    menu.appendChild(el('div', 'mcp-head', `${d.file} (read-only)`));
    menu.appendChild(el('pre', 'orca-mcp-config', d.text || '(empty)'));
    const row = el('div', 'mcp-actions');
    const done = el('button', null, 'Close');
    done.onclick = () => { menu.hidden = true; };
    row.appendChild(done); menu.appendChild(row);
    menu.hidden = false;
  }

  window.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.kind === 'form') render(d);
    else if (d.kind === 'mcpConfig') mcpConfig(d);
  });
})();
