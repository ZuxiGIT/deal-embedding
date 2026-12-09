'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, ui, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const filename = path.join(embedding, 'ohos/embedding/src/main/ets/CompileWorkerWire.ets');
const worker = { exports: {} };
// Same host-only syntax erasure and compiler import substitution as the historical worker tests.
// No compiler calls or output are mocked.
vm.compileFunction(transpileSource(read(filename), filename), ['require', 'module', 'exports'])(specifier => {
  assert.ok(specifier.startsWith('./deal-compiler/'));
  return require(path.join(deal, 'arkts/src', specifier.slice('./deal-compiler/'.length) + '.ets'));
}, worker, worker.exports);
const { compileCandidateWire } = worker.exports;
const assets = JSON.stringify({
  runtime: read(path.join(deal, 'deal/runtime.js')),
  pack: read(path.join(embedding, 'ui/platform.dealui-pack')),
  framework: Object.fromEntries(fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal'))
    .sort().map(n => [n.slice(0, -5), read(path.join(ui, 'ui', n))])),
  hostDecls: { 'embedding/graphics': read(path.join(embedding, 'api/graphics.d.deal')) },
  std: {}
});
// Same ordinary typed fixture used by Android targetTransportSource, with the
// worker's app module name instead of experience. No application main is needed.
const [app, view] = read(path.join(embedding, 'tests/android/TargetTransportChecks.kt'))
  .split('"""').filter((_, i) => i === 1 || i === 3).map(text => text.trim() + '\n');
const dealui = view.replace('"./experience"', '"./app"');
const compile = (source, uiSource = dealui) => JSON.parse(compileCandidateWire(source, uiSource, assets));
function accepted(envelope) {
  assert.equal(envelope.stage, 'compiled');
  const result = envelope.result;
  assert.equal(result.internalError, null, JSON.stringify(result.diagnostics));
  assert.equal(result.profile, 'DEAL_V1_6');
  assert.equal(result.diagnostics.version, 3);
  assert.equal(result.diagnostics.status, 'accepted');
  assert.deepEqual(result.diagnostics.diagnostics, []);
  return result;
}
test('worker compiles typed UI fixture with selected generated v1.6 entry and executes existing exports', () => {
  const result = accepted(compile(app));
  assert.ok(result.fixtureJs);
  const paths = result.modules.map(m => m.sourcePath);
  assert.ok(paths.includes('experience_entry.js'));
  assert.ok(paths.includes('app.js'));
  assert.ok(paths.includes('ui/core.js'));
  assert.equal(Object.hasOwn(result, 'manifest'), false);
  const context = vm.createContext({});
  vm.runInContext(read(path.join(embedding, 'android/assets/embedding/bindings/sandbox.js')), context);
  vm.runInContext(result.fixtureJs, context);
  assert.deepEqual(Object.keys(context.fixtureFactories).sort(), ['deal/runtime.js', ...paths].sort());
  const { entry, app: loadedApp } = context.dealLoad(context.fixtureFactories, 'experience_entry.js', 'app.js');
  const initial = entry.bridgeInitialState.$f();
  assert.equal(initial.value, 3);
  const action = loadedApp['Change$new'](vm.runInContext('({value: 7})', context));
  const updated = loadedApp.change.$f(initial, action);
  assert.equal(updated.value, 7);
  assert.equal(initial.value, 3);
  const tree = entry.initial.$f(initial, entry.initialStore.$f()).tree;
  assert.equal(tree.component, 'ui.Column');
  assert.equal(tree.children[0].component, 'ui.NumberField');
  assert.equal(tree.children[0].props.find(p => p.name === 'value').numberValue, 3);
});
test('worker preserves genuine v3 source diagnostic and emits no artifacts on rejection', () => {
  const result = compile(app.replace('return {value:action.value};', 'return {value:missing};')).result;
  assert.equal(result.internalError, null);
  assert.equal(result.profile, 'DEAL_V1_6');
  assert.equal(result.modules, null);
  assert.equal(result.fixtureJs, null);
  assert.equal(result.diagnostics.version, 3);
  assert.equal(result.diagnostics.status, 'rejected');
  const diagnostic = result.diagnostics.diagnostics.find(d => d.code === 'E2001');
  assert.ok(diagnostic);
  assert.equal(result.diagnostics.files[diagnostic.range.file].file, 'app.deal');
});
test('worker retains standalone Main artifact ownership and enforces v1.6 main ABI', () => {
  const result = accepted(compile('export function main(): void { return; }', ''));
  assert.equal(result.modules.length, 1);
  assert.equal(result.modules[0].modulePath, 'Main');
  assert.equal(result.source, null);
  assert.equal(result.augmentation, null);
  assert.equal(result.fixtureJs, null);
  const rejected = compile('export function main(): null { return null; }', '').result;
  assert.equal(rejected.internalError, null);
  assert.equal(rejected.modules, null);
  assert.equal(rejected.diagnostics.version, 3);
  assert.equal(rejected.diagnostics.status, 'rejected');
  assert.ok(rejected.diagnostics.diagnostics.some(d => d.code === 'E2011'));
});
test('worker retains supplemental partial-source diagnostics when UI lowering fails', () => {
  const rejection = compile(app + '\nfunction unrelated(): string { return missing; }\n', dealui.replace('state.value', 'state.unknown'));
  assert.equal(rejection.stage, 'ui-failed');
  assert.equal(rejection.internalError, null);
  assert.ok(rejection.diagnostics.some(d => d.code === 'UI2024'));
  assert.ok(rejection.diagnostics.some(d => d.code === 'E2001'));
  assert.ok(!rejection.diagnostics.some(d => d.code === 'E2012'));
  assert.equal(Object.hasOwn(rejection, 'result'), false);
});
