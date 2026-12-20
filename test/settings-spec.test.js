// P30-S06: the ⚙ clamp table is one shared module (the Orca import reuses it). Every key's
// min / max / default / wrong type, plus a lockstep check against package.json's own bounds.
const test = require('node:test');
const assert = require('node:assert');
const { SETTING_SPEC, clampSetting } = require('../src/settings-spec');
const props = require('../package.json').contributes.configuration.properties;

const NUMERIC = Object.keys(SETTING_SPEC).filter((k) => !SETTING_SPEC[k].time);

test('the table matches package.json: ten clamped keys, the three presence keys left out', () => {
  const declared = Object.keys(props).map((k) => k.replace(/^planRunner\./, ''));
  assert.strictEqual(declared.length, 13);
  assert.deepStrictEqual(declared.filter((k) => !(k in SETTING_SPEC)),
    ['presenceUrl', 'presenceToken', 'presenceName']);
  assert.strictEqual(Object.keys(SETTING_SPEC).length, 10);
  for (const k of NUMERIC) {
    const p = props[`planRunner.${k}`];
    assert.deepStrictEqual([SETTING_SPEC[k].min, SETTING_SPEC[k].max, SETTING_SPEC[k].def],
      [p.minimum, p.maximum, p.default], k);
  }
  assert.strictEqual(SETTING_SPEC.stopAtTime.def, props['planRunner.stopAtTime'].default);
});

test('numeric keys: min, max, default, rounding and wrong type', () => {
  for (const k of NUMERIC) {
    const { min, max, def } = SETTING_SPEC[k];
    assert.strictEqual(clampSetting(k, min - 1), min, `${k} below min`);
    assert.strictEqual(clampSetting(k, max + 1), max, `${k} above max`);
    assert.strictEqual(clampSetting(k, def), def, `${k} default`);
    assert.strictEqual(clampSetting(k, String(def)), def, `${k} numeric string`);
    assert.strictEqual(clampSetting(k, min + 0.4), min, `${k} rounds`);
    assert.strictEqual(clampSetting(k, 'abc'), undefined, `${k} wrong type`);
    assert.strictEqual(clampSetting(k, undefined), undefined, `${k} missing`);
  }
});

test('stopAtTime: HH:MM or empty, anything else ignored', () => {
  assert.strictEqual(clampSetting('stopAtTime', '07:30'), '07:30');
  assert.strictEqual(clampSetting('stopAtTime', '7:05'), '7:05');
  assert.strictEqual(clampSetting('stopAtTime', ''), '');
  assert.strictEqual(clampSetting('stopAtTime', null), '');
  assert.strictEqual(clampSetting('stopAtTime', '24:00'), undefined);
  assert.strictEqual(clampSetting('stopAtTime', 730), undefined);
});

test('unknown, presence and prototype keys are refused', () => {
  for (const k of ['presenceUrl', 'presenceToken', 'presenceName', 'nope', 'toString', '__proto__']) {
    assert.strictEqual(clampSetting(k, 5), undefined, k);
  }
});

test('extension.js keeps no table of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'extension.js'), 'utf8');
  assert.doesNotMatch(src, /SETTING_SPEC = \{/);
  assert.match(src, /require\('\.\/settings-spec'\)/);
});
