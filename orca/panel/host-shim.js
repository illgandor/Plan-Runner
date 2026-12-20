// Orca's stand-in for the VS Code webview host (PLAN-30 §5, research 23 §1), loaded before chat.js
// so chat.js runs unchanged: acquireVsCodeApi() posts to the worker as a `msg` request, and every
// item of a worker `batch` post is re-dispatched as the window `message` event chat.js listens for.
// It also sets window.__ORCA__, the flag chat.js checks for the panel edits only a frame needs (S13).
(function () {
  let state;
  const MAX_SEND = 60 * 1024;   // a request is capped at 64 KiB (research 23 §3b)
  const CHUNK = 36 * 1024;      // 36 KiB of bytes = 48 KiB of base64 per attach.chunk
  const dispatch = (data) => window.dispatchEvent(new MessageEvent('message', { data }));
  const say = (text) => dispatch({ kind: 'info', text: `Plan Runner: ${text}` });
  const api = {
    postMessage: (m) => {
      if (m && m.type === 'send' && new TextEncoder().encode(m.text || '').length > MAX_SEND)
        return say('that message is over 60 KiB, too big to send on Orca — attach it as a file (📎) instead.');
      // A refused request (rate limit, worker restarting) is said in the log, not thrown at chat.js.
      orca.plugin.request('msg', m).catch((e) => say(e.message));
    },
    getState: () => state,
    setState: (s) => (state = s),
  };
  window.acquireVsCodeApi = () => api;

  // A guarded worker handler answers a failure as { ok: false, error } rather than rejecting.
  async function request(name, params) {
    const r = await orca.plugin.request(name, params);
    if (r && r.ok === false) throw new Error(r.error);
    return r;
  }
  const b64 = (blob) => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result.slice(fr.result.indexOf(',') + 1)); // strip the data: prefix
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
  // One file, in order; seq 0 always goes so an empty file is still written. → its worker path.
  async function upload(file) {
    for (let seq = 0, off = 0; ; seq++, off += CHUNK) {
      const last = off + CHUNK >= file.size;
      const r = await request('attach.chunk', { name: file.name, seq, last, b64: await b64(file.slice(off, off + CHUNK)) });
      if (last) return r.path;
    }
  }

  window.__ORCA__ = {
    // The frame refuses navigator.clipboard; execCommand('copy') works inside the click (23 §1).
    copy(text) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok ? Promise.resolve() : Promise.reject(new Error('copy refused'));
    },
    // No host open dialog on Orca: the frame's picker yields bytes, the worker writes them to
    // .plan-runner/attachments/ and the paths come back as today's `attached`.
    attach() {
      const input = document.createElement('input');
      input.type = 'file'; input.multiple = true;
      input.onchange = async () => {
        const paths = [];
        try { for (const f of input.files) paths.push(await upload(f)); }
        catch (e) { say(`could not attach — ${e.message}`); }
        if (paths.length) dispatch({ kind: 'attached', paths });
      };
      input.click();
    },
  };

  // Links: the frame cancels navigation and denies window.open, so a click goes to the system
  // browser through Orca (it asks once per host; needs the click's activation — 22 P7).
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    orca.shell.openExternal(a.href).catch((err) => say(`could not open ${a.href} — ${err.message}`));
  });

  // Worker posts arrive on orca.plugin.on, not orca.on (the P29-S10 spike's path; A-P30-06).
  orca.plugin.on('batch', (items) => {
    for (const item of items || []) {
      if (item && item.kind === '__reload') return location.reload(); // a focus switch: the new page's `ready` replays
      dispatch(item);
    }
  });
})();
