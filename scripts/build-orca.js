#!/usr/bin/env node
// `npm run build:orca` (PLAN-30 §5): builds orca/dist/, the complete Orca plugin root.
// Never committed on main (dist/ is gitignored); the release workflow publishes it to `orca`.
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const orca = path.join(root, 'orca');
const dist = path.join(orca, 'dist');
const { version } = require(path.join(root, 'package.json'));

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'panel'), { recursive: true });

const manifest = JSON.parse(fs.readFileSync(path.join(orca, 'orca-plugin.json'), 'utf8'));
manifest.version = version;
fs.writeFileSync(path.join(dist, 'orca-plugin.json'), JSON.stringify(manifest, null, 2) + '\n');

// The banner restores require/__filename/__dirname for the bundled CJS engine (research 24 §6).
// Aliased imports, as the spike proved, so no bundled top-level name can collide with them.
esbuild.buildSync({
  entryPoints: [path.join(orca, 'main.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: path.join(dist, 'main.mjs'),
  define: { __PLAN_RUNNER_VERSION__: JSON.stringify(version) },
  // src/mcp.js requires 'vscode' lazily, inside runCli/openConfig only — the Orca router never
  // calls either (it uses terminal.create, P30-S10), so the require stays unresolved and unreached.
  external: ['vscode'],
  banner: { js: "import { createRequire as __cr } from 'module'; import { fileURLToPath as __fu } from 'url'; "
    + "import { dirname as __dn } from 'path'; const require = __cr(import.meta.url); "
    + 'const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);' },
  logLevel: 'warning',
});

const copy = (from, to) => fs.cpSync(from, path.join(dist, to), { recursive: true });
for (const f of fs.readdirSync(path.join(orca, 'panel'))) copy(path.join(orca, 'panel', f), `panel/${f}`);
for (const f of ['chat.js', 'chat.css', 'markdown.js', 'tool-view.js', 'presence-view.js']) {
  copy(path.join(root, 'src', 'webview', f), `panel/${f}`);
}
for (const f of fs.readdirSync(path.join(root, 'media'))) copy(path.join(root, 'media', f), `panel/${f}`);
copy(path.join(root, 'resources'), 'resources');
for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) copy(path.join(root, f), f);

console.log(`orca/dist built (v${version})`);
