'use strict';
// Actual staged bytes for the fixed supplied-experience declaration closure.
// The source of truth stays the canonical repository/dependency files and the
// frozen Android compiler; this test only checks the staging/identity contract.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { APPLICATION, EXTERNALS, FORMAT, IMPLEMENTATIONS, stage } = require('../../tools/ohos/checked-inputs.cjs');

const embedding = path.resolve(__dirname, '../..');
const ui = process.env.DEAL_NATIVE_UI_ROOT || process.env.DEAL_UI_ROOT;
assert.ok(ui, 'Set DEAL_NATIVE_UI_ROOT or DEAL_UI_ROOT to the selected Deal UI snapshot');
const read = file => fs.readFileSync(file, 'utf8');

function fixedAndroidExternals() {
  const source = read(path.join(embedding, 'android/src/compiler/ExperienceCompiler.kt'));
  return [...source.matchAll(/externals\.put\(\s*"([^"]+)"\s*,\s*JSONObject\(\)\.put\(\s*"declaration"\s*,\s*"([^"]+)"\s*\)\s*\)/g)]
    .map(match => [match[1], match[2]]);
}

test('staged host declarations are the frozen Android capability-free closure', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deal-checked-inputs-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const staged = stage(directory, { embedding, ui });
  assert.equal(staged.format, FORMAT);
  assert.deepEqual(staged.application, APPLICATION);
  assert.deepEqual(Object.entries(staged.externals).map(([specifier, item]) => [specifier, item.file]),
    fixedAndroidExternals());
  assert.deepEqual(Object.keys(staged.externals).sort(), EXTERNALS.map(item => item.specifier).sort());
  assert.deepEqual(Object.keys(staged.implementations).sort(),
    IMPLEMENTATIONS.map(item => item.identity).sort());
  const stagedFiles = [];
  function walk(current, prefix = '') {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), relative);
      else stagedFiles.push(relative);
    }
  }
  walk(path.join(directory, 'checked-inputs'));
  assert.deepEqual(stagedFiles.sort(), [...EXTERNALS.map(item => item.file),
    ...IMPLEMENTATIONS.map(item => item.file)].sort());
  for (const item of EXTERNALS) {
    const record = staged.externals[item.specifier];
    const source = path.join(item.dependency === 'ui' ? ui : embedding, item.source);
    assert.equal(record.path, 'checked-inputs/' + item.file);
    assert.equal(record.source, source);
    assert.deepEqual(fs.readFileSync(path.join(directory, record.path)), fs.readFileSync(source), item.specifier);
    assert.equal(record.sha256, require('node:crypto').createHash('sha256')
      .update(fs.readFileSync(source)).digest('hex'), item.specifier);
  }
  for (const item of IMPLEMENTATIONS) {
    const record = staged.implementations[item.identity];
    const source = path.join(item.dependency === 'ui' ? ui : embedding, item.source);
    assert.equal(record.path, 'checked-inputs/' + item.file);
    assert.equal(record.file, item.file);
    assert.equal(record.source, source);
    assert.deepEqual(fs.readFileSync(path.join(directory, record.path)), fs.readFileSync(source), item.identity);
    assert.equal(record.sha256, require('node:crypto').createHash('sha256')
      .update(fs.readFileSync(source)).digest('hex'), item.identity);
  }
  // The canonical source paths are the same mapping Android's deterministic
  // compile fixtures use; only the runtime asset wrapper differs.
  const fixtures = read(path.join(embedding, 'tools/FragmentSyntax.java'));
  const block = /for\(var e:Map\.of\((.*?)\)\.entrySet\(\)\)/s.exec(fixtures);
  assert.ok(block);
  const androidSources = new Map([...block[1].matchAll(/"([^"]+)","([^"]+\.d\.deal)"/g)]
    .map(match => [match[1], match[2]]));
  for (const item of EXTERNALS) {
    const android = androidSources.get(item.specifier);
    assert.ok(android, item.specifier);
    assert.ok(android === item.source || android.endsWith(item.source), item.specifier + ': ' + android);
  }
  const androidPolicy = [...block[1].matchAll(/"([^"]+)","([^"]+\.deal)"/g)]
    .find(match => match[1] === 'embedding/policy');
  assert.ok(androidPolicy, 'embedding/policy');
  assert.ok(androidPolicy[2] === IMPLEMENTATIONS[0].source
    || androidPolicy[2].endsWith(IMPLEMENTATIONS[0].source), androidPolicy[2]);
});
