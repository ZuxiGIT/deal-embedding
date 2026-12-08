'use strict';
// External host oracle only; not device or packaged HAR evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const test = require('node:test');
const { spawnSync, execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(file, 'utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const {deal: compiler, embedding, ui} = require('../../tools/ohos/compiler.cjs');
const stage = fs.mkdtempSync('/tmp/opencode/embedding-ohos-bootstrap-test-');
const inputs = [];
function source(file) {
  const bytes = fs.readFileSync(file);
  inputs.push({ source: file, sha256: hash(bytes) });
  return bytes.toString('utf8');
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
}
// HEAD alone does not identify a reviewed, uncommitted compiler candidate.
for (const relative of fs.readdirSync(path.join(compiler, 'arkts/src'), { recursive: true })
  .filter(file => file.endsWith('.ets')).sort()) source(path.join(compiler, 'arkts/src', relative));
for (const file of ['arkts/host-loader.cjs', 'arkts/host-run.cjs', 'arkts/host-publication.cjs']) {
  source(path.join(compiler, file));
}
source(path.join(embedding, 'docs/spec-v0.8.md'));
source(__filename);
const project = path.join(stage, 'project');
for (const [file, relative] of [
  [path.join(embedding, 'core/controller.deal'), 'controller.deal'],
  [path.join(embedding, 'tools/application-consumer.deal'), 'application.deal'],
  [path.join(embedding, 'core/host/embedding.d.deal'), 'embedding.d.deal'],
  [path.join(embedding, 'tools/controller-mechanisms.d.deal'), 'controller-mechanisms.d.deal'],
  [path.join(ui, 'ui/core.deal'), 'ui/core.deal']
]) write(path.join(project, 'src', relative), source(file));
write(path.join(project, 'deal.json'), JSON.stringify({ languageVersion: '1.6', backend: 'js',
  moduleRoots: ['src'], externals: {
    embedding: { declaration: 'src/embedding.d.deal' },
    'embedding/controller-mechanisms': { declaration: 'src/controller-mechanisms.d.deal' }
  } }, null, 2));
const bundles = {}, declarations = {};
for (const name of ['controller', 'application']) {
  const output = path.join(stage, name, 'assets'), diagnostics = path.join(stage, name, 'diagnostics.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const command = [path.join(compiler, 'arkts/host-run.cjs'), 'compile',
    path.join(project, 'src', name + '.deal'), '--backend', 'js', '--output', output,
    '--diagnostics-json', diagnostics];
  const compiled = spawnSync(process.execPath, command, { encoding: 'utf8', timeout: 90000,
    maxBuffer: 64 * 1024 * 1024 });
  write(path.join(stage, name, 'command.json'), JSON.stringify({ command: [process.execPath, ...command],
    status: compiled.status, signal: compiled.signal, stdout: compiled.stdout, stderr: compiled.stderr }, null, 2));
  assert.equal(compiled.status, 0, compiled.stderr);
  const report = JSON.parse(read(diagnostics));
  assert.deepEqual(report.diagnostics, []);
  const modules = {};
  for (const relative of fs.readdirSync(output, { recursive: true }).filter(file => file.endsWith('.js'))) {
    const js = read(path.join(output, relative)); modules[relative] = js;
    // Same emitted-expression inventory mechanism as native-packaging.cjs, not
    // hand-authored declarations or a synthetic controller surface.
    for (const line of js.split('\n')) {
      const match = /\$rt\.loadHost\(\$[A-Za-z0-9]+, (.*), "(embedding[^"]*)", /.exec(line);
      if (!match) continue;
      if (declarations[match[2]]) assert.equal(declarations[match[2]], match[1]);
      declarations[match[2]] = match[1];
    }
  }
  modules['deal/runtime.js'] = source(path.join(compiler, 'deal/runtime.js'));
  write(path.join(stage, name, 'artifact-hashes.json'), JSON.stringify(Object.fromEntries(
    Object.entries(modules).map(([file, text]) => [file, hash(text)])), null, 2));
  bundles[name] = modules;
}
const nativeFile = path.join(root, 'ohos/embedding/src/main/cpp/jsvmhost.cpp');
const native = source(nativeFile);
const bridge = /const char\* BRIDGE_JS = R"JS\(([\s\S]*?)\)JS";/.exec(native)[1];
const scripts = Object.fromEntries(['sandbox', 'protocol-host', 'public-protocol'].map(name =>
  [name, source(path.join(embedding, 'android/assets/embedding/bindings', name + '.js'))]));
const revision = directory => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
const provenance = { compiler: { path: compiler, revision: revision(compiler) },
  embedding: { path: embedding, revision: revision(embedding) }, ui: { path: ui, revision: revision(ui) }, inputs };
write(path.join(stage, 'inputs.json'), JSON.stringify(provenance, null, 2));
console.log('Retained bootstrap compile/oracle evidence: ' + stage);
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function harness(configure = input => input) {
  const context = vm.createContext({__generationRetire: () => {}});
  for (const name of ['sandbox', 'protocol-host', 'public-protocol']) vm.runInContext(scripts[name], context);
  vm.runInContext('globalThis.protocolDeclarations = {' + Object.entries(declarations)
    .map(([id, expression]) => JSON.stringify(id) + ':' + expression).join(',') + '};', context);
  vm.runInContext(bridge, context);
  const factories = vm.runInContext('Object.create(null)', context);
  for (const modules of Object.values(bundles)) for (const [file, js] of Object.entries(modules)) {
    factories[file] = vm.runInContext('(function(require,module,exports,process,console) {\n' + js + '\n})', context);
  }
  let input;
  const initialize = context.protocolInitialize;
  context.protocolInitialize = (actualFactories, consumer, bootstrap) => {
    input = plain(bootstrap);
    // Only host configuration/input injection. All module loading, nominal
    // conversion, create(), controller state and consumer exports remain real.
    return initialize(actualFactories, consumer, configure(bootstrap));
  };
  function boot() { return context.__bootController(factories, 'application.js'); }
  const call = (name, args = []) => context.protocolInvoke(name, args);
  const take = () => JSON.parse(context.dealCapabilities.take());
  function deliver(op, value, error) {
    context.dealCapabilities.deliver([{ id: op.id, ok: !error, ...(error ? { error } : { value }) }]);
  }
  return { context, boot, call, take, deliver, input: () => input };
}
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
  for (const input of inputs) assert.equal(hash(fs.readFileSync(input.source)), input.sha256, input.source);
  write(path.join(stage, 'inputs.json'), JSON.stringify(provenance, null, 2));
});
