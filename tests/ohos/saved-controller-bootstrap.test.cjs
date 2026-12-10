'use strict';
// Host oracle: executes the bridge's real saved bootstrap through the compiled
// controller/application. It does not claim JSVM device or filesystem coverage.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { deal: compiler, embedding, ui } = require('../../tools/ohos/compiler.cjs');
const { compileController, plain } = require('./compiled-controller-harness.cjs');
const revision = dir => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
const { harness, verifyInputs } = compileController({ compiler, embedding, ui,
  revisions: { compiler: revision(compiler), embedding: revision(embedding), ui: revision(ui) },
  testFile: __filename });

const experience = { id: 'existing-id', title: 'Saved 😀', origin: 'generated', attempts: 2 };
const record = () => ({ experience: { ...experience }, source: {
  deal: '// 😀 \u2028\r\nexport function main(): void { return; }\r\n',
  dealui: 'View "雪"\n\u0000\\end\ud800',
} });
const stage = (h, text, seed = 'configured-seed') => h.context.__configureSavedBootstrap(seed, text);
const contextSchema = { kind: 'string', fields: [], element: null, maximum: 12,
  minimumNumber: 0, maximumNumber: 0 };

test('configured inventory is snapshotted and restores exact durable metadata and source', () => {
  const h = harness();
  const saved = [record()];
  const snapshot = plain(saved);
  const text = JSON.stringify(saved);
  assert.ok(text.includes('\\ud800'), 'wire uses a JSON escape for the lone surrogate');
  assert.equal(stage(h, text), '');
  assert.equal(h.context.__configureSavedBootstrap, undefined, 'staging is single-use');
  saved[0].experience.title = 'Edited after submission';
  saved[0].source.dealui = '';
  saved.push(record());
  assert.equal(h.boot(), '');
  assert.deepEqual(h.input().saved, snapshot);
  assert.deepEqual(JSON.parse(h.context.__doInvoke('saved', '[]')).value,
    plain(h.call('saved')), 'existing sync path uses the nominal public result');
  assert.deepEqual(plain(h.context.protocolPlain(h.call('saved'))), [experience]);
  // The real existing sync JSON result is what crosses the native UTF-8 lane.
  const wire = h.context.__doInvoke('source', JSON.stringify([experience.id]));
  assert.ok(wire.includes('\\ud800'), 'result JSON escapes the lone surrogate');
  const response = JSON.parse(Buffer.from(wire, 'utf8').toString('utf8'));
  assert.equal(response.ok, true);
  assert.deepEqual(plain(h.context.protocolPlain(response.value)), snapshot[0].source);
  assert.match(h.call('snapshot', [contextSchema, '"ready"']).id, /^configured-seed-/);
  assert.deepEqual(h.take(), [], 'restoration does not invoke a platform mechanism');
});

test('explicitly empty inventory still uses the configured seed', () => {
  const h = harness();
  assert.equal(stage(h, '[]', 'fresh-seed'), '');
  assert.equal(h.boot(), '');
  assert.deepEqual(plain(h.call('saved')), []);
  assert.match(h.call('snapshot', [contextSchema, '"ready"']).id, /^fresh-seed-/);
  assert.equal(h.context.__configureSavedBootstrap, undefined);
});

test('unconfigured boot consumes the installer; late configuration is unavailable', () => {
  const h = harness();
  assert.equal(h.boot(), '');
  assert.equal(h.context.__configureSavedBootstrap, undefined);
  assert.deepEqual(plain(h.call('saved')), []);
});

test('storage transport failure is classified independently of controller retention', () => {
  assert.match(stage(harness(), '['), /^INVALID_ARGUMENT:/);
  assert.match(stage(harness(), '{}'), /^INVALID_ARGUMENT:/);
  assert.match(stage(harness(), '[{"experience":{}}]'), /^INVALID_ARGUMENT:/);
  assert.match(stage(harness(), JSON.stringify(Array.from({ length: 257 }, record))), /^LIMIT:/);
  const h = harness();
  assert.equal(stage(h, JSON.stringify(Array.from({ length: 256 }, record))), '', 'max-sized envelope stages');
  assert.throws(h.boot, error => (error.code || error.name) === 'INVALID_HANDLE' &&
    error.message === 'Duplicate Experience identity', 'the real controller still owns duplicate identity policy');
});

test('verify recorded inputs', verifyInputs);
