// Orca's stand-in for the VS Code webview host (PLAN-30 §5, research 23 §1), loaded before chat.js
// so chat.js runs unchanged: acquireVsCodeApi() posts to the worker as a `msg` request, and every
// item of a worker `batch` post is re-dispatched as the window `message` event chat.js listens for.
(function () {
  let state;
  const dispatch = (data) => window.dispatchEvent(new MessageEvent('message', { data }));
  const api = {
    postMessage: (m) => {
      // A refused request (rate limit, worker restarting) is said in the log, not thrown at chat.js.
      orca.plugin.request('msg', m).catch((e) => dispatch({ kind: 'info', text: `Plan Runner: ${e.message}` }));
    },
    getState: () => state,
    setState: (s) => (state = s),
  };
  window.acquireVsCodeApi = () => api;
  // Worker posts arrive on orca.plugin.on, not orca.on (the P29-S10 spike's path; A-P30-06).
  orca.plugin.on('batch', (items) => {
    for (const item of items || []) {
      if (item && item.kind === '__reload') return location.reload(); // a focus switch: the new page's `ready` replays
      dispatch(item);
    }
  });
})();
