// PLAN-29 spike worker. Throwaway — the port plan deletes orca/spike/.
// Probe protocol (PLAN-29 §5): every handler returns { ok, question, evidence, runtime, ms }.
// Bundled by `npm run build:spike` to orca/spike/dist/main.mjs (the manifest's `main`).

const runtime = () => (process.versions.bun ? 'bun' : 'node');

export default function activate(orca) {
  orca.panels.handle('probe.ping', async () => {
    const t0 = Date.now();
    return {
      ok: true,
      question: 'ping',
      evidence: { pid: process.pid, execPath: process.execPath },
      runtime: runtime(),
      versions: process.versions,
      ms: Date.now() - t0,
    };
  });
}
