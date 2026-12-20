// P30-S15: orca/lib/import-vscode.js — the one-time VS Code settings import (D-138, research 24 §5).
const test = require('node:test');
const assert = require('node:assert');
const { importVscode, importLine, stripJsonc, NOTE } = require('../orca/lib/import-vscode.js');
const { createSettings } = require('../orca/lib/settings.js');
const { fakeOrca } = require('./helpers/fake-orca.js');

const FIXTURE = `\uFEFF{
  // editor stuff
  "editor.fontSize": 14, /* a block
     comment */
  "planRunner.pauseThresholdPct": 500,          // out of range → clamped to 100
  "planRunner.usagePollSeconds": 60,             // the default → skipped
  "planRunner.stopAtTime": "25:99",              // malformed → skipped
  "planRunner.maxTurns": 40,
  "planRunner.presenceUrl": "http://100.103.193.24:8787", // a // inside a string survives
  "planRunner.presenceName": "tyler, // not a comment",
  "planRunner.presenceToken": "tok-123",
  "other.list": [1, 2, 3,],
}
`;

async function run(opts = {}, text = FIXTURE) {
  const orca = fakeOrca(opts);
  const settings = createSettings({ orca, log: () => {} });
  await settings.load();
  const note = await importVscode({ orca, settings, read: () => text, now: () => 'T0' });
  return { orca, settings, note };
}

test('stripJsonc keeps strings intact and drops comments and trailing commas', () => {
  assert.deepStrictEqual(JSON.parse(stripJsonc('{"a": "x//y", /* c */ "b": [1,], // z\n}')), { a: 'x//y', b: [1] });
  assert.deepStrictEqual(JSON.parse(stripJsonc('{"q": "say \\"hi,\\" }",}')), { q: 'say "hi," }' });
});

test('a JSONC fixture imports clamped values, skips defaults and malformed ones, and records it', async () => {
  const { orca, settings, note } = await run();
  assert.deepStrictEqual(orca.settingWrites, [
    ['pauseThresholdPct', 100], ['maxTurns', 40],
    ['presenceUrl', 'http://100.103.193.24:8787'], ['presenceName', 'tyler, // not a comment'],
  ]);
  assert.strictEqual(orca.secretStore.get('presenceToken'), 'tok-123');
  assert.strictEqual(settings.token(), 'tok-123');
  assert.deepStrictEqual(note, { at: 'T0',
    imported: ['pauseThresholdPct', 'maxTurns', 'presenceUrl', 'presenceName', 'presenceToken'],
    skipped: ['usagePollSeconds', 'stopAtTime'] });
  assert.deepStrictEqual(orca.store.get(NOTE), note);
  assert.strictEqual(importLine(note),
    'Imported 5 settings from VS Code: pauseThresholdPct, maxTurns, presenceUrl, presenceName, presenceToken');
});

test('it runs once: a recorded import:vscode key means no second read', async () => {
  const { orca, settings } = await run();
  let reads = 0;
  assert.strictEqual(await importVscode({ orca, settings, read: () => { reads++; return '{}'; } }), null);
  assert.strictEqual(reads, 0);
});

test('a missing file records an error and moves on', async () => {
  const orca = fakeOrca();
  const settings = createSettings({ orca, log: () => {} });
  await settings.load();
  const note = await importVscode({ orca, settings, file: 'C:\\nowhere\\settings.json', now: () => 'T0' });
  assert.match(note.error, /ENOENT/);
  assert.deepStrictEqual([note.imported, note.skipped], [[], []]);
  assert.deepStrictEqual(orca.store.get(NOTE), note);
  assert.deepStrictEqual(orca.settingWrites, []);
  assert.strictEqual(importLine(note), null);
});

test('with protection unavailable the token never reaches storage (or secrets)', async () => {
  const { orca, settings, note } = await run({ protection: 'unavailable' });
  assert.ok(note.skipped.includes('presenceToken'));
  assert.ok(!note.imported.includes('presenceToken'));
  assert.strictEqual(orca.secretStore.size, 0);
  assert.ok(!JSON.stringify([...orca.store]).includes('tok-123'), 'token found in storage');
  assert.ok(!JSON.stringify(orca.settingWrites).includes('tok-123'), 'token found in settings');
  assert.strictEqual(settings.needsToken(), true); // presenceUrl came across, so the panel must ask
  assert.match(settings.tokenWhy(), /no OS keyring/);
});
