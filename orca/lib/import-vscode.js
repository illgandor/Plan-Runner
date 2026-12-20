'use strict';
// The one-time VS Code settings import (D-138, research 24 §5). First activate with no
// `import:vscode` key: read VS Code's user settings.json (JSONC), clamp each of the 13
// planRunner.* keys like the ⚙ popover does, skip defaults, token → secrets (only with a keyring,
// D-142), then record what happened so it never runs again. A missing or broken file is recorded
// as an error and the worker moves on with Orca's defaults.
const fs = require('fs');
const path = require('path');
const { SETTING_SPEC, clampSetting } = require('../../src/settings-spec');
const { TOKEN } = require('./settings');

const NOTE = 'import:vscode';
const KEYS = [...Object.keys(SETTING_SPEC), 'presenceUrl', 'presenceName', TOKEN];

const vscodeSettingsFile = (env = process.env) => path.join(env.APPDATA || '', 'Code', 'User', 'settings.json');

// The index just past the string literal that opens at `i`.
function stringEnd(s, i) {
  let j = i + 1;
  while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
  return j + 1;
}

// JSONC → JSON: drop // and /* */ comments, then trailing commas — both outside strings only, so
// "http://host" survives.
function stripJsonc(text) {
  const s = String(text).replace(/^\uFEFF/, '');
  let a = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"') { const j = stringEnd(s, i); a += s.slice(i, j); i = j - 1; }
    else if (s[i] === '/' && s[i + 1] === '/') { while (i + 1 < s.length && s[i + 1] !== '\n') i++; }
    else if (s[i] === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 1; }
    else a += s[i];
  }
  const closer = /\s*[}\]]/y;
  let b = '';
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '"') { const j = stringEnd(a, i); b += a.slice(i, j); i = j - 1; continue; }
    closer.lastIndex = i + 1;
    if (a[i] === ',' && closer.test(a)) continue;
    b += a[i];
  }
  return b;
}

// The value to import for `key`, or undefined (bad type / malformed). Presence keys are free strings.
function importValue(key, raw) {
  if (Object.hasOwn(SETTING_SPEC, key)) return clampSetting(key, raw);
  return typeof raw === 'string' ? raw.trim() : undefined;
}

// Runs once per Orca profile; returns the recorded note, or null when it already ran.
async function importVscode({ orca, settings, file = vscodeSettingsFile(),
  read = (f) => fs.readFileSync(f, 'utf8'), now = () => new Date().toISOString() }) {
  if (await orca.storage.get(NOTE)) return null;
  const note = { at: now(), imported: [], skipped: [] };
  let json = null;
  try {
    json = JSON.parse(stripJsonc(read(file)));
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('settings.json is not an object');
  } catch (e) {
    note.error = String((e && e.message) || e);
    json = null;
  }
  for (const key of json ? KEYS : []) {
    const raw = json['planRunner.' + key];
    if (raw === undefined) continue;
    const v = importValue(key, raw);
    const def = Object.hasOwn(SETTING_SPEC, key) ? SETTING_SPEC[key].def : '';
    // No keyring → the token is NOT imported; the panel asks for it and says why (D-142).
    if (v === undefined || v === def || (key === TOKEN && !settings.keyring())) { note.skipped.push(key); continue; }
    if (key === TOKEN) await settings.setToken(v);
    else await settings.set(key, v);
    note.imported.push(key);
  }
  await orca.storage.set(NOTE, note);
  return note;
}

// The one panel line a fresh import earns; null when nothing came across.
function importLine(note) {
  const n = note && Array.isArray(note.imported) ? note.imported.length : 0;
  return n ? `Imported ${n} setting${n === 1 ? '' : 's'} from VS Code: ${note.imported.join(', ')}` : null;
}

module.exports = { importVscode, importLine, stripJsonc, vscodeSettingsFile, KEYS, NOTE };
