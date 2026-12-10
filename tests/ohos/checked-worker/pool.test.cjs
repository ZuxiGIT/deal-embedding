'use strict';
// The private checked compile lane over the existing EmbeddingHost worker pool.
// The host builds the immutable checked inputs from the exact packaged
// accessors, the pool dispatches them with its existing reqId correlation,
// scheduling and timeout, and the settled mechanism reply carries compilation
// output only. No candidate is stored, admitted, mounted or executed here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

assert.equal(process.env.DEAL_NATIVE_TEST_MODE, 'local-candidate');
const { DEAL_NATIVE_COMPILER_ROOT: deal, DEAL_NATIVE_UI_ROOT: ui,
  DEAL_NATIVE_CHECKED_COMMIT_REPOSITORY: commitRepository } = process.env;
for (const [checkout, repository, revision] of [
  [deal, commitRepository, process.env.DEAL_NATIVE_CHECKED_COMPILER_REVISION],
  [ui, process.env.DEAL_NATIVE_CHECKED_UI_REPOSITORY, process.env.DEAL_NATIVE_CHECKED_UI_REVISION]]) {
  assert.ok(checkout && repository && path.isAbsolute(checkout) && path.isAbsolute(repository));
  assert.match(revision, /^[0-9a-f]{40}$/);
  assert.equal(fs.realpathSync(checkout), checkout);
  const entries = execFileSync('git', ['--no-optional-locks', '-C', repository,
    'ls-tree', '-r', '-z', revision], { encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    const [metadata, name] = entry.split('\t');
    const [mode, kind, id] = metadata.split(' ');
    assert.ok(mode === '100644' || mode === '100755');
    assert.equal(kind, 'blob');
    const file = path.join(checkout, name);
    assert.equal(fs.realpathSync(file), file);
    const bytes = fs.readFileSync(file);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), id, name);
  }
  const actual = fs.readdirSync(checkout, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => path.relative(checkout, path.join(entry.parentPath, entry.name)))
    .filter(name => !(checkout === repository && (name === '.git' || name.startsWith('.git' + path.sep))));
  assert.deepEqual(actual.sort(), entries.map(entry => entry.split('\t')[1]).sort());
}

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(file, 'utf8');
const headerPath = process.env.DEAL_NATIVE_CHECKED_HEADER;
assert.ok(headerPath && path.isAbsolute(headerPath),
  'Set DEAL_NATIVE_CHECKED_HEADER to the generated controller_bundle.h');

function decode(text) {
  return Buffer.from([...text.matchAll(/\\([0-7]{3})/g)].map(m => parseInt(m[1], 8))).toString('utf8');
}
function constant(name) {
  const header = read(headerPath);
  const match = new RegExp('static const char\\* const ' + name + ' =\\n([\\s\\S]*?);\\n').exec(header);
  assert.ok(match, name);
  return decode(match[1]);
}
const checkedInputsText = constant('checked_inputs');
const packagedCompileAssetsText = constant('compile_assets');
const compileAssetsText = packagedCompileAssetsText.slice(0, -1) + ',"hostDecls":{}}';
const checkedInputs = JSON.parse(checkedInputsText);
const compileAssets = JSON.parse(compileAssetsText);

const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const [app, dealui] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
const runtime = read(path.join(deal, 'deal/runtime.js'));

class FakeWorker {
  constructor() {
    this.jobs = [];
    this.terminated = false;
  }
  postMessage(text) { this.jobs.push(JSON.parse(text)); }
  terminate() { this.terminated = true; }
}

// Load the staged checked host/Pool integration and its compiler/helper inputs
// exactly as the candidate package places them, with only native/ArkWeb modules
// doubled. The external worker fixture is the test's Stage worker stand-in.
function makeHost() {
  const native = {
    mechanisms: [], stored: [],
    registerGeneration: () => true,
    registerEmbedding: () => {},
    deliverGeneration: () => true,
    deliverMechanism: json => native.mechanisms.push(JSON.parse(json)),
    getCompileAssets: () => compileAssetsText,
    getCheckedInputs: () => checkedInputsText,
    storeCompiled: (requestDeal, requestView, json) => {
      native.stored.push({ requestDeal, requestView, json });
      return 'candidate-id';
    },
    getCompiled: () => ''
  };
  const clock = { value: 1000 };
  const timers = [], cleared = [];
  const modules = new Map();
  function load(relative) {
    const file = path.join(root, 'ohos', relative);
    if (modules.has(file)) return modules.get(file).exports;
    const mod = { exports: {} };
    modules.set(file, mod);
    vm.compileFunction(transpileSource(read(file), file),
      ['require', 'module', 'exports', 'Date', 'setTimeout', 'clearTimeout', 'console'])(
      specifier => {
        if (specifier === 'libjsvmhost.so') return { default: native };
        if (specifier === '@ohos.util') {
          return { default: { generateRandomUUID: () => 'test-uuid', TextEncoder: class {} } };
        }
        if (specifier === '@ohos.worker') return { default: { ThreadWorker: FakeWorker }, ThreadWorker: FakeWorker };
        if (specifier === './ExecutionWeb') return { NativeOwner: class {} };
        if (specifier === './Protocol') {
          return { RESOURCE_NAMES: ['bootstrap.html', 'protocol.js', 'session.js', 'adapter.js'],
            capabilityEndpoints: () => [] };
        }
        if (specifier === './OhosEmbedding') return { Delivery: class {} };
        if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
        if (specifier === './GenerationTransport') return { GenerationHandler: class {} };
        if (specifier === './EmbeddingHost') return load('embedding/src/main/ets/EmbeddingHost.ets');
        if (specifier === './CheckedWorkerInputs') return load('checked-worker/CheckedWorkerInputs.ets');
        if (specifier === './CheckedCandidateStage') return load('checked-worker/CheckedCandidateStage.ets');
        // This lane does not create an execution owner; its full lifecycle is exercised by worker-entry.test.cjs.
        if (specifier === './CheckedExecutionOwner') return {};
        if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
        const prefix = './deal-compiler/';
        assert.ok(specifier.startsWith(prefix), specifier);
        return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
      }, mod, mod.exports, { now: () => clock.value },
      callback => { timers.push(callback); return timers.length; },
      id => { cleared.push(id); }, { info() {}, error() {} });
    return mod.exports;
  }

  const { CheckedEmbeddingHost } = load('checked-worker/CheckedEmbeddingHost.ets');
  const resources = new Map();
  for (const name of ['bootstrap.html', 'protocol.js', 'session.js', 'adapter.js']) {
    resources.set(name, new ArrayBuffer(1));
  }
  const host = new CheckedEmbeddingHost(resources, {}, 'checked-worker.ets');
  host.startCompilePool();
  const { compileCheckedWorkerRequest } = load('checked-worker/CheckedCompileWorkerWire.ets');

  function compile(job) {
    return JSON.parse(compileCheckedWorkerRequest(JSON.stringify({
      reqId: job.reqId, deal: job.deal, dealui: job.dealui, assets: job.assets }))).resultJson;
  }
  function submit(id, source = app, view = dealui, generationId = 'gen-' + id) {
    host.handleOp(JSON.stringify({ id, module: 'embedding/checked-compiler', function: 'compile',
      args: [source, view], generationId }));
  }
  function settle(job, workMs = 12) {
    host.onCompileReply(JSON.stringify({ reqId: job.reqId, workMs, resultJson: compile(job) }));
  }
  return { host, native, clock, timers, cleared, compile, submit, settle };
}

function artifactContext(artifacts) {
  const context = vm.createContext({});
  vm.runInContext(read(path.join(root, 'android/assets/embedding/bindings/sandbox.js')), context);
  context.factories = {};
  for (const artifact of artifacts) {
    context.factories[artifact.sourcePath] = vm.runInContext(
      '(function(require,module,exports,process,console){\n' + artifact.js + '\n})', context);
  }
  return context;
}
function loadArtifacts(artifacts) {
  const context = artifactContext(artifacts);
  return context.dealLoad(context.factories, 'experience_entry.js', 'experience.js');
}

test('checked compile-only request reuses the existing pool and never admits', () => {
  const { host, native, settle, submit } = makeHost();
  submit(7);
  const worker = host.compileWorkers[0];
  assert.equal(worker.jobs.length, 1);
  const job = worker.jobs[0];
  assert.equal(job.reqId, 'c1');
  assert.equal(job.deal, app);
  assert.equal(job.dealui, dealui);
  assert.equal(job.checked, true);
  const assets = JSON.parse(job.assets);
  assert.equal(assets.modules.experience, app);
  assert.equal(assets.sourceFiles.experience, 'experience.deal');
  assert.equal(assets.pack, compileAssets.pack);
  assert.deepEqual(Object.keys(assets.externals).sort(), Object.keys(checkedInputs.externals).sort());
  assert.deepEqual(assets.importTargets['experience.deal'], {});

  assert.equal(host.compilePending.size, 1);
  settle(job);
  assert.equal(host.compilePending.size, 0);
  assert.equal(host.compileActive[0], '');
  assert.equal(native.stored.length, 0);
  assert.equal(native.mechanisms.length, 1);
  const settlement = native.mechanisms[0];
  assert.equal(settlement.id, 7);
  assert.equal(settlement.ok, true);
  assert.equal(settlement.error, null);
  assert.equal(settlement.timing.phase, 'compile');
  const result = settlement.value;
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.equal(Object.hasOwn(result, 'candidateId'), false);
  assert.equal(Object.hasOwn(result, 'accepted'), false);
  assert.deepEqual(result.compilerFacts.imports, []);
  assert.deepEqual(result.compilerFacts.declarations, ['value']);
  assert.ok(result.artifacts.some(module => module.modulePath === 'experience'
    && module.sourcePath === 'experience.js'));
  assert.match(result.checkpointSchemaJs, /^"use strict";\nmodule\.exports=/);

  const { entry } = loadArtifacts([...result.artifacts,
    { sourcePath: 'deal/runtime.js', js: runtime }]);
  const initial = entry.bridgeInitialState.$f();
  assert.equal(initial.value, 3);
  assert.equal(entry.checkHandlerCount.$f(), 1);
  assert.equal(entry.nextState.$f(initial, entry.checkAction_0.$f()).value, 1);
  assert.equal(entry.bridgeSchemaDigest.$f(),
    'b0eaaa69f08be77410cc6ce40f3430c8daddbb76e6e2e997c322c6c85b922385');
});

test('checked compile-only request resolves an ordinary framework import through the pool', () => {
  const source = 'import * as values from "./ui/values";\n' + app.replace(
    'return {value:action.value};',
    'return {value:values.inBounds(action.value, 0, 99) ? action.value : state.value};');
  const { host, native, settle, submit } = makeHost();
  submit(11, source);
  const job = host.compileWorkers[0].jobs[0];
  assert.equal(job.checked, true);
  assert.deepEqual(JSON.parse(job.assets).importTargets['experience.deal'],
    { './ui/values': 'ui/values.deal' });
  settle(job);
  assert.equal(native.stored.length, 0);
  const result = native.mechanisms[0].value;
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.deepEqual(result.compilerFacts.imports, ['./ui/values']);
});

test('checked requests keep the existing round-robin queue and settled delivery', () => {
  const { host, native, submit } = makeHost();
  for (let id = 1; id <= 4; id++) submit(id);
  assert.deepEqual(host.compileWorkers.map(worker => worker.jobs.map(job => job.reqId)),
    [['c1'], ['c2'], ['c3']]);
  assert.deepEqual(host.compileQueue, ['c4']);
  assert.ok(host.compileWorkers.every(worker => worker.jobs[0].checked === true));
  // Complete c1 with a bounded lane refusal: scheduling must hand c4 to the
  // freed worker, and the refusal must still settle as compilation only.
  host.onCompileReply(JSON.stringify({ reqId: 'c1', workMs: 1,
    resultJson: JSON.stringify({ stage: 'checked-refused', reason: 'test-scheduling', detail: 'synthetic' }) }));
  assert.deepEqual(host.compileWorkers.map(worker => worker.jobs.map(job => job.reqId)),
    [['c1', 'c4'], ['c2'], ['c3']]);
  assert.equal(native.stored.length, 0);
  assert.equal(native.mechanisms[0].ok, true);
  assert.equal(native.mechanisms[0].value.stage, 'checked-refused');
  assert.equal(host.compilePending.has('c4'), true);
});

test('a legacy compiled envelope cannot fall back into checked admission', () => {
  const { host, native, submit } = makeHost();
  submit(21);
  const job = host.compileWorkers[0].jobs[0];
  host.onCompileReply(JSON.stringify({ reqId: job.reqId, workMs: 1,
    resultJson: JSON.stringify({ stage: 'compiled', result: { internalError: null, modules: [] } }) }));
  assert.equal(native.stored.length, 0);
  assert.equal(native.mechanisms.length, 1);
  assert.equal(native.mechanisms[0].ok, false);
  assert.match(native.mechanisms[0].error.message, /Unknown checked compile worker stage/);
  assert.equal(host.compilePending.size, 0);
  assert.equal(host.compileActive[0], '');
});

test('checked input construction refusal releases the request without occupying a worker', () => {
  const { host, native, submit } = makeHost();
  const before = host.compileWorkers.slice();
  submit(31, 'import * as missing from "./missing";\n' + app);
  assert.equal(native.mechanisms.length, 1);
  assert.equal(native.mechanisms[0].ok, false);
  assert.match(native.mechanisms[0].error.message, /Unsupported import/);
  assert.equal(host.compilePending.size, 0);
  assert.equal(host.compileQueue.length, 0);
  assert.ok(host.compileWorkers.every((worker, index) => worker === before[index]
    && worker.jobs.length === 0 && !worker.terminated));
  assert.equal(native.stored.length, 0);
});
