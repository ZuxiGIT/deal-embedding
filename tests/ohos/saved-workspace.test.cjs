'use strict';
// Host-only test of the actual internal SavedWorkspace codec through the same
// TypeScript-erasing host loader used by the existing saved-record test. The
// record part is the real SavedRecordCodec; no checkpoint/authority codec is
// mocked. Cases follow android/src/storage/SavedRecord.kt and ExperienceStorage.kt
// semantics for an ordinary whole-record commit, not the Android preference XML.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));

const ets = path.join(embedding, 'ohos/embedding/src/main/ets');

function load(file, cache) {
  if (cache.has(file)) return cache.get(file);
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const localRequire = name => {
    if (name.startsWith('./')) {
      return load(path.resolve(path.dirname(file), name) + '.ets', cache);
    }
    if (name === '@ohos.base') return {};
    throw new Error('Unexpected module ' + name);
  };
  vm.compileFunction(transpileSource(fs.readFileSync(file, 'utf8'), file),
    ['require', 'module', 'exports'])(localRequire, mod, mod.exports);
  cache.set(file, mod.exports);
  return mod.exports;
}

const cache = new Map();
const workspaceModule = load(path.join(ets, 'SavedWorkspace.ets'), cache);
const recordModule = load(path.join(ets, 'SavedRecord.ets'), cache);
const {
  SavedWorkspace, SavedSource, SavedWorkspaceCodec, SavedWorkspaceFailure,
  SAVED_WORKSPACE_VERSION, WORKSPACE_ORIGIN_AI_SOURCE, WORKSPACE_ORIGIN_CATALOGUE,
  WORKSPACE_ORIGIN_SAVED_SOURCE,
} = workspaceModule;
const { SavedRecord, SavedIdentity, SavedRequest, SavedRecordCodec, SavedRecordFailure } = recordModule;

const INCOMPATIBLE = 'INCOMPATIBLE_SOURCE';
const recordCodec = new SavedRecordCodec(65536);
const codec = new SavedWorkspaceCodec(65536, recordCodec);

const identity = new SavedIdentity('2', 'a1b2', ['2', 'library-3'], ['a1b2', 'c3d4'], 'contracts-7');
const request = new SavedRequest('Record the value', 'Record the value the operator entered\n"é" 🚀',
  '{"kind":"record","fields":[{"name":"amount","type":{"kind":"number"},"optional":false}]}',
  '{ "amount":3.5,"note":"measured \\u00e9 \\ud83d\\ude00 \\ud800 end" }\r\n');
const savedRecord = new SavedRecord(request, identity);
const source = new SavedSource('deal\r\n\u0000é🚀\ud800', 'ui\t\n\udfff');
const checkpoint = 'opaque checkpoint \u0000\r\n{"schemaDigest":"not decoded"}🚀';

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function make(overrides = {}) {
  return new SavedWorkspace(
    has(overrides, 'id') ? overrides.id : 'workspace-1',
    has(overrides, 'title') ? overrides.title : 'Saved workspace',
    has(overrides, 'origin') ? overrides.origin : WORKSPACE_ORIGIN_AI_SOURCE,
    has(overrides, 'attempts') ? overrides.attempts : 3,
    has(overrides, 'target') ? overrides.target : 'screen',
    has(overrides, 'source') ? overrides.source : source,
    has(overrides, 'record') ? overrides.record : savedRecord,
    has(overrides, 'checkpoint') ? overrides.checkpoint : checkpoint);
}

const recordWire = () => JSON.parse(codec.encode(make())).record;
const failure = (code, message) => error => error instanceof SavedWorkspaceFailure &&
  error.code === code && (message === undefined || error.message === message);
const incompatible = failure(INCOMPATIBLE);

function raw(overrides = {}) {
  const wire = JSON.parse(codec.encode(make()));
  for (const key of Object.keys(overrides)) wire[key] = overrides[key];
  return wire;
}

test('whole record round-trips the exact source pair, metadata, target, record and opaque checkpoint', () => {
  const workspace = make();
  const wire = codec.encode(workspace);
  const parsed = JSON.parse(wire);
  assert.equal(parsed.version, SAVED_WORKSPACE_VERSION);
  assert.equal(parsed.id, 'workspace-1');
  assert.equal(parsed.title, 'Saved workspace');
  assert.equal(parsed.origin, WORKSPACE_ORIGIN_AI_SOURCE);
  assert.equal(parsed.attempts, 3);
  assert.equal(parsed.target, 'screen');
  assert.deepEqual(parsed.source, { deal: source.deal, ui: source.ui });
  assert.deepEqual(parsed.record, {
    version: 1,
    identity: {
      packVersion: '2', packDigest: 'a1b2', compilerVersions: ['2', 'library-3'],
      compilerDigests: ['a1b2', 'c3d4'], contracts: 'contracts-7',
    },
    request: {
      title: request.title, intent: request.intent, contextSchema: request.contextSchema,
      context: request.context,
    },
  });
  assert.equal(parsed.checkpoint, checkpoint);

  const decoded = codec.decode(wire);
  assert.deepEqual(decoded, workspace);
  assert.equal(decoded.source.deal, source.deal);
  assert.equal(decoded.source.ui, source.ui);
  assert.equal(decoded.checkpoint, checkpoint);
  assert.equal(decoded.record.incompatibility(identity), null);
  assert.equal(codec.encode(decoded), wire);
});

test('target, origin, attempts and title follow stored-value semantics without inventing values', () => {
  const supplied = make({
    origin: WORKSPACE_ORIGIN_CATALOGUE, attempts: 0, target: null, checkpoint: null,
    record: new SavedRecord(null, identity),
  });
  // A historical record may carry no target; the update path preserves that
  // fact without turning it into a new-write target.
  const decoded = codec.decode(codec.encodeHistorical(supplied));
  assert.equal(decoded.origin, WORKSPACE_ORIGIN_CATALOGUE);
  assert.equal(decoded.attempts, 0);
  assert.equal(decoded.target, null);
  assert.equal(decoded.checkpoint, null);
  assert.equal(decoded.record.request, null);

  // Android reads absent title/origin/attempts with defaults and clamps a
  // negative attempt count; an explicit empty target stays explicit.
  const partial = codec.decode(JSON.stringify({
    version: 1, id: 'x', target: '', source: { deal: '', ui: '' }, record: recordWire(),
  }));
  assert.equal(partial.title, 'Workspace');
  assert.equal(partial.origin, WORKSPACE_ORIGIN_SAVED_SOURCE);
  assert.equal(partial.attempts, 0);
  assert.equal(partial.target, '');
  assert.equal(partial.checkpoint, null);

  const unknown = codec.decode(JSON.stringify({
    version: 1, id: 'x', title: 't', origin: 'NOT_AN_ORIGIN', attempts: -4,
    target: null, source: { deal: 'd', ui: 'u' }, record: recordWire(),
  }));
  assert.equal(unknown.origin, WORKSPACE_ORIGIN_SAVED_SOURCE);
  assert.equal(unknown.attempts, 0);
});

test('empty checkpoint and empty target remain facts, distinct from absence', () => {
  const empty = make({ target: '', checkpoint: '' });
  const decoded = codec.decode(codec.encodeHistorical(empty));
  assert.equal(decoded.target, '');
  assert.equal(decoded.checkpoint, '');
  const absent = make({ target: null, checkpoint: null });
  const absentDecoded = codec.decode(codec.encodeHistorical(absent));
  assert.equal(absentDecoded.target, null);
  assert.equal(absentDecoded.checkpoint, null);
  const missingKeys = raw();
  delete missingKeys.target;
  delete missingKeys.checkpoint;
  const missing = codec.decode(JSON.stringify(missingKeys));
  assert.equal(missing.target, null);
  assert.equal(missing.checkpoint, null);
});

test('new writes require an explicit issued screen, chat or card target', () => {
  for (const target of ['screen', 'chat', 'card']) {
    assert.equal(codec.decode(codec.encode(make({ target }))).target, target);
  }
  for (const target of [null, '', 'generated', 'SCREEN', 'screen ', 'catalogue']) {
    assert.throws(() => codec.encode(make({ target })), incompatible);
  }
  // The historical update path preserves the stored fact exactly and does not
  // turn it into an issued target or an admission decision.
  assert.equal(codec.decode(codec.encodeHistorical(make({ target: null }))).target, null);
  assert.equal(codec.decode(codec.encodeHistorical(make({ target: '' }))).target, '');
  assert.equal(codec.decode(codec.encodeHistorical(make({ target: 'legacy' }))).target, 'legacy');
});

test('writes reject nonintegral, negative and unsafe attempts; reads keep historical normalization', () => {
  for (const attempts of [0, 3, Number.MAX_SAFE_INTEGER]) {
    assert.equal(codec.decode(codec.encode(make({ attempts }))).attempts, attempts);
    assert.equal(codec.decode(codec.encodeHistorical(make({ attempts }))).attempts, attempts);
  }
  for (const attempts of [-1, -4, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => codec.encode(make({ attempts })), incompatible);
    assert.throws(() => codec.encodeHistorical(make({ attempts })), incompatible);
  }
  // Android's read path still normalizes a stored negative count to zero.
  assert.equal(codec.decode(JSON.stringify({ ...raw(), attempts: -4 })).attempts, 0);
  // Stored nonintegral and unsafe values remain unreadable, not guessed.
  assert.throws(() => codec.decode(JSON.stringify({ ...raw(), attempts: 1.5 })), incompatible);
  assert.throws(() => codec.decode(JSON.stringify({ ...raw(), attempts: Number.MAX_SAFE_INTEGER + 1 })),
    incompatible);
});

test('checkpoint is opaque authoritative text, never decoded as application state', () => {
  for (const value of ['not json', '{', '{"schemaDigest":"x","value":["record",1]}', '\u0000\r\n\ud800🚀']) {
    const workspace = make({ checkpoint: value });
    assert.equal(codec.decode(codec.encode(workspace)).checkpoint, value);
  }
});

test('withCheckpoint keeps every unchanged field and preserves an unavailable checkpoint', () => {
  const original = make({ checkpoint: 'first' });
  const kept = original.withCheckpoint(null);
  assert.notEqual(kept, original);
  assert.equal(kept.checkpoint, 'first');
  assert.equal(kept.id, original.id);
  assert.equal(kept.title, original.title);
  assert.equal(kept.origin, original.origin);
  assert.equal(kept.attempts, original.attempts);
  assert.equal(kept.target, original.target);
  assert.equal(kept.source.deal, original.source.deal);
  assert.equal(kept.source.ui, original.source.ui);
  assert.equal(kept.record, original.record);

  assert.equal(original.withCheckpoint('second').checkpoint, 'second');
  assert.equal(original.withCheckpoint('').checkpoint, '');
  // An existing empty checkpoint is also not cleared by an unavailable update.
  const empty = make({ checkpoint: '' });
  assert.equal(empty.withCheckpoint(null).checkpoint, '');
});

test('unreadable workspace data is refused, distinct from absent optional facts', () => {
  const messages = [
    ['', 'Saved workspace is unreadable: it is not JSON'],
    ['not json', 'Saved workspace is unreadable: it is not JSON'],
    ['[]', 'Saved workspace is unreadable: it is not JSON'],
    ['null', 'Saved workspace is unreadable: it is not JSON'],
    ['{}', 'Saved workspace is incompatible: unknown saved-workspace version'],
    [JSON.stringify({ ...raw(), version: 9 }), 'Saved workspace is incompatible: unknown saved-workspace version'],
    [JSON.stringify({ ...raw(), id: null }), 'Saved workspace id is missing'],
    [JSON.stringify({ ...raw(), source: null }), 'Saved workspace is incompatible: it records no source pair'],
    [JSON.stringify({ ...raw(), record: null }), 'Saved workspace is incompatible: it records no saved record'],
  ];
  for (const [wire, message] of messages) assert.throws(() => codec.decode(wire), failure(INCOMPATIBLE, message));

  // A record that is present but unreadable is the existing record codec's
  // refusal, not a missing optional fact and not a fresh workspace.
  assert.throws(() => codec.decode(JSON.stringify({ ...raw(), record: { version: 9 } })),
    error => error instanceof SavedRecordFailure && error.code === INCOMPATIBLE);
});

test('unsupported scalar and container types refuse instead of guessing', () => {
  for (const broken of [
    { version: '1' }, { id: 1 }, { title: 1 }, { origin: 1 }, { attempts: 1.5 }, { attempts: '1' },
    { target: 1 }, { source: [] }, { source: { deal: 1, ui: 'u' } }, { source: { deal: 'd', ui: 1 } },
    { record: [] }, { record: 'text' }, { checkpoint: 1 }, { checkpoint: [] },
  ]) {
    assert.throws(() => codec.decode(JSON.stringify({ ...raw(), ...broken })), incompatible);
  }
});

test('caller text bound covers encode, decode and the embedded record text', () => {
  for (const bound of [0, -1, 2.5, Infinity, NaN]) {
    assert.throws(() => new SavedWorkspaceCodec(bound, recordCodec), incompatible);
  }
  const wire = codec.encode(make());
  assert.equal(new SavedWorkspaceCodec(wire.length, recordCodec).encode(make()), wire);
  assert.deepEqual(new SavedWorkspaceCodec(wire.length, recordCodec).decode(wire), make());
  assert.throws(() => new SavedWorkspaceCodec(wire.length - 1, recordCodec).encode(make()), incompatible);
  assert.throws(() => new SavedWorkspaceCodec(wire.length - 1, recordCodec).decode(wire), incompatible);
  assert.throws(() => codec.encode(make({ checkpoint: 'x'.repeat(70000) })), incompatible);
  assert.throws(() => codec.encode(make({ source: new SavedSource('d'.repeat(70000), 'u') })), incompatible);
  assert.throws(() => codec.encode(make({ title: 't'.repeat(70000) })), incompatible);
  assert.throws(() => codec.encode(make({ origin: 'unknown' })), incompatible);
});
