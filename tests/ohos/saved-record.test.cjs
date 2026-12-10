'use strict';
// Test the actual dynamic ArkTS 1.1 file through the existing host-only loader.
// Cases follow android/src/storage/SavedRecord.kt and SavedRecordTest.kt;
// these expected values are source-derived, not a captured JVM execution.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const filename = path.join(embedding, 'ohos/embedding/src/main/ets/SavedRecord.ets');
const mod = { exports: {} };
vm.compileFunction(transpileSource(fs.readFileSync(filename, 'utf8'), filename), ['module', 'exports'])(mod, mod.exports);
const { SavedIdentity, SavedRequest, SavedRecord, SavedRecordCodec, SavedRecordFailure } = mod.exports;
const codec = new SavedRecordCodec(8192);
const manifest = {
  issuedPackVersion: '2', issuedPackDigest: 'a1b2', packVersions: ['2', 'library-3'], packDigests: ['a1b2', 'c3d4'],
  imports: [], providers: [], contracts: 'not-the-caller-contracts', packVersion: 'not-the-issued-version',
};
const identity = {
  packVersion: '2', packDigest: 'a1b2', compilerVersions: ['2', 'library-3'],
  compilerDigests: ['a1b2', 'c3d4'], contracts: 'contracts-7',
};
const request = {
  title: 'Record the value', intent: 'Record the value the operator entered\n"é" 🚀',
  contextSchema: '{"kind":"record","fields":[{"name":"amount","type":{"kind":"number"},"optional":false}]}',
  context: '{ "amount":3.5,"note":"measured \\u00e9 \\ud83d\\ude00 \\ud800 end" }\r\n',
};
const expected = { version: 1, identity, request };
const encoded = JSON.stringify(expected);
const compiled = () => codec.savedIdentity(JSON.stringify(manifest), 'contracts-7');
const shipped = (overrides = {}) => {
  const v = { ...identity, ...overrides };
  return new SavedIdentity(v.packVersion, v.packDigest, v.compilerVersions, v.compilerDigests, v.contracts);
};
const failure = (code, message) => error => error instanceof SavedRecordFailure && error.code === code &&
  (message === undefined || error.message === message);
const incompatible = failure('INCOMPATIBLE_SOURCE');
const noPack = failure('ADMISSION_PACK', 'Compiled pair records no issued pack identity');

// Ordinary wire comparison is semantic JSON comparison rather than key order
// or escape spelling, which are implementation details of org.json.
test('issued pack, ordered compiler metadata and caller contract identity round-trip with frozen request', () => {
  const record = new SavedRecord(new SavedRequest(request.title, request.intent, request.contextSchema, request.context), compiled());
  const wire = codec.encode(record);
  assert.deepEqual(JSON.parse(wire), expected);
  const decoded = codec.decode(encoded);
  assert.deepEqual(decoded, record);
  assert.equal(decoded.incompatibility(shipped()), null);
  assert.equal(codec.encode(decoded), wire);
  assert.equal(decoded.request.context, request.context);
  assert.equal(decoded.request.contextSchema, request.contextSchema);
});

test('wire only carries v1 compatibility metadata, regardless of JSON field order', () => {
  const input = JSON.stringify({ request, identity: { ...identity, extra: 'ignored' }, version: 1, extra: 'ignored' });
  assert.deepEqual(JSON.parse(codec.encode(codec.decode(input))), expected);
});

test('supplied source has no request; text is opaque and original UTF-16 units survive', () => {
  const record = new SavedRecord(null, compiled());
  assert.deepEqual(JSON.parse(codec.encode(record)), { version: 1, identity });
  assert.equal(codec.decode(codec.encode(record)).request, null);
  const exact = new SavedRequest('控制\u0000\ud800', '  no normalization  ', '\r\n', '\udfff🚀');
  assert.deepEqual(codec.decode(codec.encode(new SavedRecord(exact, compiled()))).request, exact);
  const partial = codec.decode(JSON.stringify({ version: 1, identity, request: {} }));
  assert.deepEqual(partial.request, new SavedRequest('', '', '', ''));
  for (const absent of [null, false, 'unused', []]) {
    assert.equal(codec.decode(JSON.stringify({ version: 1, identity, request: absent })).request, null);
  }
});

test('exact JVM mismatch order and messages; comparison neither mutates nor migrates record', () => {
  const record = codec.decode(encoded);
  const cases = [
    [{ packVersion: '1', packDigest: 'ffff', contracts: 'other' }, 'pack version 2 differs from the shipped 1'],
    [{ packDigest: 'ffff', compilerVersions: [] }, 'saved source pack digest differs from the shipped pack'],
    [{ compilerVersions: ['library-3', '2'], compilerDigests: [] }, 'saved source compiler pack versions differ from the shipped vocabulary'],
    [{ compilerVersions: ['2', 'library-3', '2'] }, 'saved source compiler pack versions differ from the shipped vocabulary'],
    [{ compilerDigests: ['c3d4', 'a1b2'], contracts: 'other' }, 'saved source compiler pack digests differ from the shipped vocabulary'],
    [{ contracts: 'contracts-8' }, 'saved source contract identity differs from the accepted contracts'],
  ];
  const before = codec.encode(record);
  for (const [overrides, message] of cases) {
    assert.equal(record.incompatibility(shipped(overrides)), message);
    assert.equal(codec.encode(record), before);
  }
  assert.equal(record.incompatibility(shipped()), null);
});

test('missing identity fields keep JVM defaults and are compared in order', () => {
  const empty = codec.decode('{"version":1,"identity":{}}');
  assert.equal(empty.incompatibility(shipped()), 'pack version unrecorded differs from the shipped 2');
  assert.deepEqual(empty.identity, new SavedIdentity('', '', [], [], ''));
  const reasons = [
    ['packDigest', 'saved source pack digest differs from the shipped pack'],
    ['compilerVersions', 'saved source compiler pack versions differ from the shipped vocabulary'],
    ['compilerDigests', 'saved source compiler pack digests differ from the shipped vocabulary'],
    ['contracts', 'saved source contract identity differs from the accepted contracts'],
  ];
  for (const [key, reason] of reasons) {
    const partial = { ...identity };
    delete partial[key];
    assert.equal(codec.decode(JSON.stringify({ version: 1, identity: partial })).incompatibility(shipped()), reason);
  }
  const defaults = codec.decode('{"version":1,"identity":{"packVersion":null,"compilerVersions":{},"compilerDigests":null}}');
  assert.deepEqual(defaults.identity, empty.identity);
});

test('unreadable, unknown-version and absent identity record failures are classified', () => {
  const messages = [
    ['not json', 'Saved record is unreadable: it is not JSON'],
    ['', 'Saved record is unreadable: it is not JSON'],
    ['[]', 'Saved record is unreadable: it is not JSON'],
    ['null', 'Saved record is unreadable: it is not JSON'],
    ['{}', 'Saved record is incompatible: unknown saved-record version'],
    [JSON.stringify({ ...expected, version: 9 }), 'Saved record is incompatible: unknown saved-record version'],
    ['{"version":1}', 'Saved record is incompatible: it records no compiler, pack and contract identity'],
    ['{"version":1,"identity":null}', 'Saved record is incompatible: it records no compiler, pack and contract identity'],
  ];
  for (const [wire, message] of messages) assert.throws(() => codec.decode(wire), failure('INCOMPATIBLE_SOURCE', message));
});

test('manifest requires both issued pack fields; missing compiler lists are not guessed', () => {
  assert.throws(() => codec.savedIdentity('{}', 'contracts-7'), noPack);
  assert.throws(() => codec.savedIdentity(JSON.stringify({ ...manifest, issuedPackVersion: '' }), 'contracts-7'), noPack);
  assert.throws(() => codec.savedIdentity(JSON.stringify({ ...manifest, issuedPackDigest: '' }), 'contracts-7'), noPack);
  const minimal = codec.savedIdentity('{"issuedPackVersion":"2","issuedPackDigest":"a1b2"}', 'caller');
  assert.deepEqual(minimal, new SavedIdentity('2', 'a1b2', [], [], 'caller'));
  assert.equal(new SavedRecord(null, minimal).incompatibility(shipped()), 'saved source compiler pack versions differ from the shipped vocabulary');
});

test('unsupported non-string identity/request fields refuse instead of guessing org.json coercion', () => {
  assert.throws(() => codec.decode(JSON.stringify({ ...expected, version: '1' })), incompatible);
  assert.throws(() => codec.decode(JSON.stringify({ ...expected, identity: { ...identity, packVersion: 2 } })), incompatible);
  assert.throws(() => codec.decode(JSON.stringify({ ...expected, identity: { ...identity, compilerDigests: [null] } })), incompatible);
  assert.throws(() => codec.decode(JSON.stringify({ ...expected, request: { ...request, context: {} } })), incompatible);
});

test('caller text bound covers decode, encode including escapes, and manifest identity extraction', () => {
  for (const bound of [0, -1, 2.5, Infinity, NaN]) assert.throws(() => new SavedRecordCodec(bound), incompatible);
  const wire = codec.encode(codec.decode(encoded));
  const record = codec.decode(wire);
  assert.equal(new SavedRecordCodec(wire.length).encode(record), wire);
  assert.deepEqual(new SavedRecordCodec(wire.length).decode(wire), record);
  assert.throws(() => new SavedRecordCodec(wire.length - 1).encode(record), incompatible);
  assert.throws(() => new SavedRecordCodec(wire.length - 1).decode(wire), incompatible);
  const huge = new SavedRecord(new SavedRequest('', '', '', '\u0000'.repeat(4096)), compiled());
  assert.throws(() => codec.encode(huge), incompatible);
  const lists = new SavedIdentity('2', 'a1b2', Array(8192).fill(''), [], 'caller');
  assert.throws(() => codec.encode(new SavedRecord(null, lists)), incompatible);
  assert.throws(() => new SavedRecordCodec(64).savedIdentity(JSON.stringify(manifest), 'caller'), failure('ADMISSION_PACK'));
  assert.throws(() => codec.savedIdentity(JSON.stringify(manifest), 'x'.repeat(8193)), failure('ADMISSION_PACK'));
});
