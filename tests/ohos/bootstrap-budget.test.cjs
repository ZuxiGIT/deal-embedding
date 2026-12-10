'use strict';
// External host oracle only; not device or packaged HAR evidence.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const {deal: compiler, embedding, ui} = require('../../tools/ohos/compiler.cjs');
const { compileController, plain, tick } = require('./compiled-controller-harness.cjs');
const revision = directory => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
const { harness, source, verifyInputs } = compileController({ compiler, embedding, ui,
  revisions: { compiler: revision(compiler), embedding: revision(embedding), ui: revision(ui) }, testFile: __filename });
const invalid = error => error.code === 'INVALID_ARGUMENT' &&
  error.message === 'Configured update wait limit must be an integer between 2 and 64';
const limited = error => error.code === 'LIMIT' && error.message === 'Too many pending update waits';
const wire = (kind, fields = []) => ({ kind, fields, element: null, maximum: 100,
  minimumNumber: 0, maximumNumber: 100 });
const schema = wire('record', [{ name: 'text', type: wire('string'), optional: false }]);
const metadata = id => ({ id, title: 'Bootstrap fixture', origin: 'supplied', attempts: 1 });
async function start(h, id) {
  const loading = h.call('load', ['Bootstrap fixture', 'export function main(): void { return; }', '']);
  const [load] = h.take(); assert.equal(load.function, 'load');
  h.deliver(load, { experience: metadata(id), source: { deal: 'fixture', dealui: '' } });
  assert.equal((await loading).id, id);
  const running = h.call('run', [id]);
  await tick();
  const [prepare] = h.take(); assert.equal(prepare.function, 'prepareStart');
  const session = prepare.args[1], store = { id: 'store-' + id, session, trace: 'trace-' + id };
  h.deliver(prepare, store); await tick();
  const [persist] = h.take(); assert.equal(persist.function, 'persistStart'); h.deliver(persist, null); await tick();
  const [activate] = h.take(); assert.equal(activate.function, 'activateStart'); h.deliver(activate, null);
  assert.equal((await running).id, session);
  return session;
}

test('extracted native bootstrap supplies explicit Android-equivalent wait configuration to real create', () => {
  const h = harness(); assert.equal(h.boot(), '');
  assert.equal(h.input().waits, 8);
  const android = source(path.join(embedding, 'android/src/EmbeddingConfig.kt'));
  assert.match(android, /val updateWaits: Int = 8/);
  assert.equal(h.context.__bootController.length, 2, 'unchanged native bootstrap ABI');
  assert.deepEqual(plain(h.call('saved')), []);
});

for (const [label, waits] of [['missing', undefined], ['below', 1], ['fractional', 2.5], ['above', 65]]) {
  test('compiled create rejects ' + label + ' bootstrap capacity without native policy', () => {
    const h = harness(input => { if (waits === undefined) delete input.waits; else input.waits = waits; return input; });
    assert.throws(h.boot, invalid);
  });
}

test('actual application snapshot/request roundtrip accepts current closed record and keeps string-ID ABI', async () => {
  const h = harness(); h.boot();
  const config = { target: 'screen', clockIntervalMs: 1000, clockToleranceMs: 1000 };
  h.context.__doCall('prepared', 'prepareGeneration', JSON.stringify([schema, '{"text":"canonical context"}', 'Title', 'Intent', config]));
  const result = JSON.parse(h.context.__bridgeResult('prepared'));
  assert.equal(result.ok, true); assert.equal(typeof result.value.id, 'string');
  assert.notEqual(h.call('requestTrace', [result.value.id]), '');
  const snapshot = h.call('snapshot', [schema, '{"text":"separate"}']);
  assert.deepEqual(plain(h.context.protocolPlain(h.call('contextSchema', [snapshot.id]))), schema);
  assert.equal(h.call('contextJson', [snapshot.id]), '{"text":"separate"}');
  assert.equal(typeof h.call('request', ['Title', 'Intent', snapshot.id]).id, 'string');
  assert.throws(() => h.call('snapshot', [{ ...schema, kind: 'map' }, '{}']),
    error => error.code === 'INVALID_ARGUMENT' && error.message === 'Wire kind');
  assert.throws(() => h.call('request', ['Title', 'Intent', 'unissued']),
    error => error.code === 'INVALID_HANDLE' && error.message === 'Unissued context');
  assert.deepEqual(h.take(), [], 'snapshot/request have no native side effects or inference');
});

for (const capacity of [2, 8, 64]) {
  test('public next uses compiled per-Session capacity ' + capacity + ' and releases slots on success/failure', async () => {
    // The middle case exercises the unchanged production bootstrap value.
    const h = harness(input => { if (capacity !== 8) input.waits = capacity; return input; }); h.boot();
    const a = await start(h, 'experience-a'), b = await start(h, 'experience-b');
    const pending = Array.from({ length: capacity }, () => h.call('next', [a, 'issued-cursor']));
    await assert.rejects(h.call('next', [a, 'issued-cursor']), limited);
    const other = h.call('next', [b, 'other-cursor']);
    const current = h.call('next', [a, '']);
    const outgoing = h.take();
    assert.equal(outgoing.length, capacity + 2, 'rejected excess never reaches native transport');
    assert.ok(outgoing.every(op => op.function === 'next'));
    // Mechanism failures settle through real public-protocol endWait before the
    // application promise rejects; no copied native counters or native limits.
    const rejected = assert.rejects(pending[0], e => e.code === 'FIXTURE_FAILED');
    h.deliver(outgoing[0], null, { code: 'FIXTURE_FAILED', message: 'Fixture mechanism failure' });
    await rejected;
    const replacement = h.call('next', [a, 'issued-cursor']);
    await assert.rejects(h.call('next', [a, 'issued-cursor']), limited);
    const [replaced] = h.take();
    const update = { snapshot: { tree: { component: 'Text', structural: '', keyKind: 'none', keyNumber: 0,
      keyString: '', props: [], children: [] }, version: 1, fault: '' }, cursor: 'next-cursor' };
    h.deliver(replaced, update); assert.equal((await replacement).snapshot.version, 1);
    const afterSuccess = h.call('next', [a, 'next-cursor']);
    await assert.rejects(h.call('next', [a, 'issued-cursor']), limited);
    const [last] = h.take();
    for (const op of outgoing.slice(1)) h.deliver(op, update);
    h.deliver(last, update);
    await Promise.all([...pending.slice(1), other, current, afterSuccess]);
    assert.deepEqual(h.take(), []);
  });
}

test('oracle preserves every frozen external input byte', () => {
  verifyInputs();
});
