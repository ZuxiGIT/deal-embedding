'use strict';
// The host's checker settlement is the one place a compiler reply becomes a
// repair request or a stored candidate. These are the ordinary stage, bound and
// operational-failure rules; no compiler output or admission path is mocked.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const { boundDiagnosticReport } = (() => {
  const filename = path.join(embedding, 'ohos/embedding/src/main/ets/CompileWorkerWire.ets');
  const worker = { exports: {} };
  vm.compileFunction(transpileSource(read(filename), filename), ['require', 'module', 'exports'])(specifier => {
    assert.ok(specifier.startsWith('./deal-compiler/'));
    return require(path.join(deal, 'arkts/src', specifier.slice('./deal-compiler/'.length) + '.ets'));
  }, worker, worker.exports);
  return worker.exports;
})();

const filename = path.join(embedding, 'ohos/embedding/src/main/ets/EmbeddingHost.ets');
const source = read(filename);
const methodStart = source.indexOf('  private finishChecker(');
const methodEnd = source.indexOf('  protected reply(');
const classStart = source.indexOf('class CheckerReply {');
const classEnd = source.indexOf('interface MechanismOp {');
assert.ok(methodStart >= 0 && methodEnd > methodStart, 'EmbeddingHost checker settlement seam changed');
assert.ok(classStart >= 0 && classEnd > classStart, 'EmbeddingHost checker reply class changed');
const method = source.slice(methodStart, methodEnd);
const replyClass = source.slice(classStart, classEnd);
const harness = transpileSource(replyClass + '\nexport class TestHost {\n' + method + '\n}', filename);

function diagnostic(index, message = 'problem') {
  return { code: 'UI2024', severity: 'error', message, range: {
    file: index % 2 ? 'app.deal' : 'app.dealui', startLine: index + 1,
    startColumn: 2, endLine: index + 1, endColumn: 7,
  }, expected: 'value', actual: 'missing' + index, repairArtifact: 'context',
  notes: [{ message: 'detail', range: { file: 'app.deal', startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 } }] };
}

function hostReply(stage, envelope, storeCompiled = () => {
  throw Error('Rejected candidate must not be stored');
}) {
  const moduleRecord = { exports: {} };
  vm.compileFunction(harness, ['module', 'exports', 'console', 'jsvmhost', 'boundDiagnosticReport'])(
    moduleRecord, moduleRecord.exports, { info() {} }, { storeCompiled }, boundDiagnosticReport);
  const host = new moduleRecord.exports.TestHost();
  let reply;
  host.reply = (...args) => { reply = args; };
  host.finishChecker({ opId: 42, deal: 'app.deal', dealui: 'app.dealui', generationId: 'g1' }, stage, envelope);
  return reply;
}

test('ui-failed forwards the exact diagnostics and metadata to repair', () => {
  const diagnostics = [diagnostic(0), diagnostic(2)];
  const reply = hostReply('ui-failed', { internalError: null, diagnostics, truncated: false });
  assert.equal(reply[0], 42);
  assert.equal(reply[1], true);
  assert.equal(reply[2].accepted, false);
  assert.equal(reply[2].candidateId, '');
  assert.deepEqual(JSON.parse(reply[2].diagnostics), { diagnostics, truncated: false });
  assert.equal(reply[3], '');
  assert.equal(reply[4], '');
});

test('compiled rejection bounds large arrays, retains metadata and never stores output', () => {
  const diagnostics = Array.from({ length: 40 }, (_, index) => diagnostic(index, '漢😀'.repeat(600)));
  const reply = hostReply('compiled', {
    result: { internalError: null, diagnostics: { diagnostics, truncated: false }, modules: [] },
  });
  assert.equal(reply[1], true);
  assert.equal(reply[2].accepted, false);
  const bounded = JSON.parse(reply[2].diagnostics);
  assert.ok(Buffer.byteLength(reply[2].diagnostics) <= 32768);
  assert.ok(bounded.diagnostics.length < 32);
  assert.deepEqual(bounded.diagnostics, diagnostics.slice(0, bounded.diagnostics.length));
  assert.equal(bounded.omittedCount, 40 - bounded.diagnostics.length);
  assert.equal(bounded.truncationReason, 'count-limit,byte-limit');
});

test('empty truncated reports are rejected with the truncation marker and never stored', () => {
  for (const stage of ['gate-rejected', 'ui-failed', 'compiled']) {
    const report = { diagnostics: [], truncated: true };
    const envelope = stage === 'compiled'
      ? { result: { internalError: null, diagnostics: report, modules: [] } }
      : { ...report, internalError: null };
    let stored = 0;
    const reply = hostReply(stage, envelope, () => { stored += 1; return 'unexpected'; });
    assert.equal(reply[1], true, stage);
    assert.equal(reply[2].accepted, false, stage);
    assert.equal(JSON.parse(reply[2].diagnostics).truncated, true, stage);
    assert.equal(stored, 0, stage);
  }
});

test('legacy complete project reports are forwarded unchanged', () => {
  const report = { diagnostics: [diagnostic(1), diagnostic(2)], profile: 'legacy' };
  const reply = hostReply('compiled', { result: { internalError: null, diagnostics: report, modules: null } });
  assert.deepEqual(JSON.parse(reply[2].diagnostics), report);
});

test('accepted compiled candidates are stored once and return their identity', () => {
  let stored;
  const reply = hostReply('compiled', {
    result: { internalError: null, diagnostics: { diagnostics: [] }, modules: [], value: 'kept' },
  }, (...args) => { stored = args; return 'candidate-7'; });
  assert.equal(reply[1], true);
  assert.equal(reply[2].accepted, true);
  assert.equal(reply[2].candidateId, 'candidate-7');
  assert.equal(reply[3], '');
  assert.equal(reply[4], '');
  assert.deepEqual(stored, ['app.deal', 'app.dealui',
    JSON.stringify({ internalError: null, diagnostics: { diagnostics: [] }, modules: [], value: 'kept' })]);
});

test('malformed stages, missing modules and oversized metadata fail operationally', () => {
  for (const [stage, envelope] of [
    ['unknown', {}],
    ['compiled', { result: { internalError: null, diagnostics: { diagnostics: [] }, modules: null } }],
    ['compiled', { result: { internalError: null,
      diagnostics: { diagnostics: [], metadata: 'x'.repeat(32768) }, modules: [] } }],
    ['ui-failed', { internalError: null, diagnostics: [] }],
  ]) {
    const reply = hostReply(stage, envelope);
    assert.equal(reply[1], false, stage);
    assert.equal(reply[2], null, stage);
    assert.equal(reply[3], 'GENERATION_FAILED', stage);
  }
});

test('outer and result internal failures dominate diagnostics and request no repair', () => {
  for (const stage of ['gate-rejected', 'ui-failed', 'compiled']) {
    for (const internalError of ['Compiler defect: "bad"\nstack', 'project defect']) {
      const envelope = stage === 'compiled'
        ? { result: { internalError, diagnostics: { diagnostics: [diagnostic(1)] }, modules: [] } }
        : { internalError, diagnostics: [diagnostic(1)] };
      assert.deepEqual(hostReply(stage, envelope), [42, false, null, 'GENERATION_FAILED', internalError]);
    }
  }
});
