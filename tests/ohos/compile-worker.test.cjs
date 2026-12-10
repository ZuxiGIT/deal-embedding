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
const { compileCandidateWire, boundDiagnosticReport, wireByteLength } = worker.exports;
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
test('worker admits fields imported through another host declaration', () => {
  const hostAssets = JSON.parse(assets);
  hostAssets.hostDecls = {
    'host/types': 'export class Input { id: string; }',
    'host/api': 'import * as types from "./types"; export class Output { input: types.Input; }'
      + ' export function read(): Promise<Output>;',
  };
  const source = 'import * as api from "host/api"; import * as types from "host/types";\n'
    + 'export async function load(): Promise<string> { let value: api.Output = await api.read();'
    + ' return value.input.id; }\nexport function main(): void { return; }\n';
  const reply = JSON.parse(compileCandidateWire(source, '', JSON.stringify(hostAssets)));
  assert.equal(reply.stage, 'compiled');
  assert.equal(reply.result.internalError, null);
  assert.deepEqual(reply.result.diagnostics.diagnostics, []);
  assert.equal(reply.result.modules.length, 1);
  assert.equal(reply.result.modules[0].modulePath, 'Main');
});

test('selected generated entry leaves an imported application main untouched', () => {
  const source = app + 'export function main(): null { return null; }\n';
  const result = accepted(compile(source));
  assert.ok(result.modules.some(module => module.modulePath === 'experience_entry'));
  assert.equal(result.modules.length,
    fs.readdirSync(path.join(ui, 'ui')).filter(name => name.endsWith('.deal')).length + 2);
  const application = result.modules.find(module => module.modulePath === 'app');
  assert.ok(application);
  assert.match(application.js, /\$rt\.publishModule\("app", "main", /);
  assert.ok(source.endsWith('export function main(): null { return null; }\n'));
});

test('supplemental checking is skipped only for generated syntax, entry and accessor dependencies', () => {
  const badView = dealui.replace('state.value', 'state.unknown');
  for (const [extra, reason] of [
    ['function bad(): number { return 1 % 2; }', 'deal-syntax-errors'],
    ['import * as entry from "./experience_entry";', 'generated-entry-dependency'],
    ['import * as entry from "./experience_entry.deal";', 'generated-entry-dependency'],
    ['function uiItems123(): string { return "collision"; }', 'generated-accessor-dependency'],
  ]) {
    const reply = compile(app + extra + '\n', badView);
    assert.equal(reply.stage, 'ui-failed', reason);
    assert.equal(reply.internalError, null, reason);
    assert.equal(reply.supplementalSkipped, reason, reason);
    if (reason === 'deal-syntax-errors') {
      assert.ok(reply.diagnostics.some(d => d.code.startsWith('E10')), reason);
      assert.ok(reply.diagnostics.some(d => d.code === 'UI2024'), reason);
      assert.ok(!reply.diagnostics.some(d => d.code === 'E2001'), reason);
    } else {
      assert.deepEqual(reply.diagnostics.map(d => d.code), ['UI2024'], reason);
    }
  }
  // A comment or string that merely spells an accessor name does not suppress a
  // genuine independent source error.
  const named = app + '// uiItems5\nfunction text(): string { return "uiItems5"; }\n'
    + 'function unrelated(): string { return missing; }\n';
  const reply = compile(named, badView);
  assert.equal(reply.stage, 'ui-failed');
  assert.equal(reply.supplementalSkipped, undefined);
  assert.deepEqual(reply.diagnostics.map(d => d.code), ['UI2024', 'E2001']);
});

test('worker exposes the canonical 32-entry limit without claiming an exact omitted count', () => {
  const badView = dealui.replace('ui.NumberField(', Array.from({ length: 40 }, (_, index) =>
    `ui.Text(value:state.bad${index})\n`).join('') + 'ui.NumberField(');
  const reply = compile(app, badView);
  assert.equal(reply.stage, 'ui-failed');
  assert.equal(reply.internalError, null);
  assert.equal(reply.diagnostics.length, 32);
  assert.equal(reply.truncated, true);
  assert.equal(reply.omittedCount, null);
  assert.equal(reply.omittedAtLeast, 1);
  assert.equal(reply.truncationReason, 'upstream-limit');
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

// The worker and host share this bound. Its count/byte semantics decide what a
// rejected candidate may repair, so they are asserted directly instead of only
// through one compiler path.
function diagnostic(index, message = 'problem') {
  return { code: 'UI2024', severity: 'error', message, range: {
    file: index % 2 ? 'app.deal' : 'app.dealui', startLine: index + 1,
    startColumn: 2, endLine: index + 1, endColumn: 7,
  }, expected: 'value', actual: 'missing' + index, repairArtifact: 'context',
  notes: [{ message: 'detail', range: { file: 'app.deal', startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 } }] };
}

test('wire byte count matches UTF-8 bytes for ASCII, multi-byte and lone surrogate text', () => {
  for (const text of ['', 'abc', 'é漢😀', '\ud800', '\udfff', '\ud83d\ude00', '{"a":"\\ud83d\\ude00"}']) {
    assert.equal(wireByteLength(text), Buffer.byteLength(text, 'utf8'), JSON.stringify(text));
  }
});

test('diagnostic report count bound retains whole diagnostics and explicit omission metadata', () => {
  for (const count of [0, 1, 31, 32, 33, 70]) {
    const diagnostics = Array.from({ length: count }, (_, index) => diagnostic(index));
    const bounded = boundDiagnosticReport({ diagnostics });
    assert.deepEqual(bounded.diagnostics, diagnostics.slice(0, 32));
    assert.equal(bounded.truncated, count > 32 ? true : undefined);
    if (count > 32) {
      assert.equal(bounded.omittedCount, count - 32);
      assert.equal(bounded.truncationReason, 'count-limit');
    }
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 32768);
    assert.deepEqual(boundDiagnosticReport(bounded), bounded);
  }
});

test('diagnostic report UTF-8 byte bound preserves entire metadata and input diagnostics', () => {
  const diagnostics = Array.from({ length: 32 }, (_, index) =>
    diagnostic(index, 'é漢😀\\"\n'.repeat(180)));
  const input = { diagnostics, profile: 'test' };
  const originalInput = JSON.stringify(input);
  const bounded = boundDiagnosticReport(input);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.diagnostics.length > 0 && bounded.diagnostics.length < 32);
  assert.deepEqual(bounded.diagnostics, diagnostics.slice(0, bounded.diagnostics.length));
  assert.equal(bounded.omittedCount, 32 - bounded.diagnostics.length);
  assert.equal(bounded.truncationReason, 'byte-limit');
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 32768);
  assert.equal(JSON.stringify(input), originalInput);
  assert.deepEqual(boundDiagnosticReport(bounded), bounded);
});

test('diagnostic byte budget is inclusive and one oversized diagnostic has an explicit empty marker', () => {
  const base = { diagnostics: [diagnostic(0, '')] };
  const remaining = 32768 - Buffer.byteLength(JSON.stringify(base));
  const exact = boundDiagnosticReport({ diagnostics: [diagnostic(0, 'x'.repeat(remaining))] });
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 32768);
  assert.equal(exact.diagnostics.length, 1);
  const over = boundDiagnosticReport({ diagnostics: [diagnostic(0, 'x'.repeat(remaining + 1))] });
  assert.deepEqual(over, { diagnostics: [], truncated: true, omittedCount: 1, truncationReason: 'byte-limit' });
});

test('unknown upstream omission count stays explicitly unknown across bounds', () => {
  const diagnostics = Array.from({ length: 32 }, (_, index) => diagnostic(index, '漢'.repeat(1000)));
  const bounded = boundDiagnosticReport({ diagnostics, truncated: true });
  assert.equal(bounded.omittedCount, null);
  assert.equal(bounded.omittedAtLeast, 1 + 32 - bounded.diagnostics.length);
  assert.equal(bounded.truncationReason, 'upstream-limit,byte-limit');
  assert.deepEqual(boundDiagnosticReport(bounded), bounded);
});

test('nullable report metadata survives bounding without mutating the input', () => {
  const input = { diagnostics: [diagnostic(1)], truncated: true,
    omittedCount: null, metadata: null, truncationReason: 'upstream-limit' };
  const original = JSON.stringify(input);
  const bounded = boundDiagnosticReport(input);
  assert.equal(JSON.stringify(input), original);
  assert.equal(bounded.omittedCount, null);
  assert.equal(bounded.metadata, null);
  assert.equal(bounded.omittedAtLeast, 1);
  assert.deepEqual(boundDiagnosticReport(bounded), bounded);
});

test('invalid diagnostic collections are refused by the shared bound', () => {
  for (const diagnostics of [null, {}, 'malformed', [null]]) {
    if (Array.isArray(diagnostics)) {
      assert.equal(boundDiagnosticReport({ diagnostics }).diagnostics.length, 1);
    } else {
      assert.throws(() => boundDiagnosticReport({ diagnostics }),
        /Compiler diagnostics must be an array/);
    }
  }
});
