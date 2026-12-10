'use strict';
// Real consumer-owned Stage worker entry over the existing checked host pool.
//
// This test loads the maintained `ohos/checked-worker/compiler-worker.ets`
// source itself (the same file an application copies to its own Stage worker
// path) with only the platform modules doubled. The unchanged Android numeric
// fixture is submitted through the real `CheckedEmbeddingHost` pool; the real
// worker entry selects the checked lane, runs the genuine
// `compileCheckedWorkerRequest`, and settles genuine compiled artifacts through
// `onCompileReply`. No synthetic success, no test-local compile stand-in.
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
const compileAssets = JSON.parse(compileAssetsText);

const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
// The unchanged Android numeric fixture: NumberField value/minimum/maximum and
// a numeric payload action. Do not edit or normalize it for this route.
const [app, dealui] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
const runtime = read(path.join(deal, 'deal/runtime.js'));
const workerFile = path.join(root, 'ohos/checked-worker/compiler-worker.ets');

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

// Load the staged compile wires exactly as the candidate package places them.
const staged = new Map();
function loadStaged(relative) {
  const file = path.join(root, 'ohos', relative);
  if (staged.has(file)) return staged.get(file).exports;
  const module = { exports: {} };
  staged.set(file, module);
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(
    specifier => {
      if (specifier === './CompileWorkerWire') return loadStaged('embedding/src/main/ets/CompileWorkerWire.ets');
      if (specifier === './PayloadConsumption') return loadStaged('checked-worker/PayloadConsumption.ets');
      const prefix = './deal-compiler/';
      assert.ok(specifier.startsWith(prefix), specifier);
      return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
    }, module, module.exports);
  return module.exports;
}

// Load the real consumer worker entry with only the platform modules doubled.
// `embeddingModule` stands in for the package's Index surface; the integration
// harness supplies the real, staged compile wires.
function loadWorkerEntry(embeddingModule) {
  const replies = [];
  const port = {
    onmessage: null,
    postMessage(text) { replies.push(JSON.parse(text)); }
  };
  const workerModule = { default: { workerPort: port } };
  const module = { exports: {} };
  vm.compileFunction(transpileSource(read(workerFile), workerFile), ['require', 'module', 'exports'])(
    specifier => {
      if (specifier === '@ohos.worker') return workerModule;
      if (specifier === '@ohos.systemDateTime') {
        return { default: { TimeType: { ACTIVE: 0 }, getUptime: () => -1 } };
      }
      if (specifier === 'embedding') return embeddingModule;
      throw new Error('Unexpected worker entry import: ' + specifier);
    }, module, module.exports);
  return { port, replies };
}

function send(port, request) {
  const events = port.onmessage;
  assert.equal(typeof events, 'function', 'worker entry did not install onmessage');
  events({ data: JSON.stringify(request) });
}

// The pool integration harness: the real EmbeddingHost/CheckedEmbeddingHost and
// the real worker entry share one fake @ohos.worker module. The host dispatches
// to the entry through ThreadWorker.postMessage; the entry replies through
// workerPort.postMessage, which settles the host's onCompileReply.
function makeHost(embeddingModule, defer = false) {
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
  const workers = [];
  const deferred = [];
  const entry = loadWorkerEntry(embeddingModule);
  const port = entry.port;
  class FakeWorker {
    constructor(modulePath) {
      this.modulePath = modulePath;
      this.jobs = [];
      this.terminated = false;
      this.onmessage = null;
      workers.push(this);
    }
    postMessage(text) {
      this.jobs.push(JSON.parse(text));
      if (typeof port.onmessage === 'function') port.onmessage({ data: text });
    }
    terminate() { this.terminated = true; }
  }
  // The worker entry posts through its own workerPort; settle the pool through
  // the worker that owns the correlated request.
  port.postMessage = text => {
    const reply = JSON.parse(text);
    const worker = workers.find(item => item.jobs.some(job => job.reqId === reply.reqId)
      && typeof item.onmessage === 'function');
    assert.ok(worker, 'no worker waiting for reply ' + reply.reqId);
    if (defer) deferred.push(() => worker.onmessage({ data: text }));
    else worker.onmessage({ data: text });
  };
  const platform = { default: { ThreadWorker: FakeWorker, workerPort: port }, ThreadWorker: FakeWorker };
  const modules = new Map();
  const deadlines = new Map();
  let deadline = 0;
  let bind;
  class Port {
    onMessageEvent(handler) { this.onmessage = event => handler(event.data); }
    postMessageEvent(raw) { this.postMessage(raw); }
    postMessage(raw) { queueMicrotask(() => this.peer.onmessage?.({data: raw})); }
    close() {}
  }
  class ResourceResponse {
    setResponseData(data) { this.data = data; }
    setResponseCode(code) { this.code = code; }
    setReasonMessage() {} setResponseMimeType() {} setResponseEncoding() {} setResponseHeader() {} setResponseIsReady() {}
  }
  const webview = { RenderProcessMode: {MULTIPLE: 1}, WebviewController: class {
    static getRenderProcessMode() { return 1; }
    createWebMessagePorts() { const a = new Port(), b = new Port(); a.peer = b; b.peer = a; return [a,b]; }
    postMessage(raw, ports, origin) { bind({data: raw, ports, origin, isTrusted: true, source: null}); }
    terminateRenderProcess() { return true; }
  }};
  function load(relative) {
    const file = path.join(root, 'ohos', relative);
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    let source = read(file);
    if (relative.endsWith('/ExecutionWeb.ets')) source = source.split('\n@Component\n')[0];
    vm.compileFunction(transpileSource(source, file),
      ['require', 'module', 'exports', 'Date', 'setTimeout', 'clearTimeout', 'console',
        'WebResourceResponse', 'RenderExitReason'])(
      specifier => {
        if (specifier === 'libjsvmhost.so') return { default: native };
        if (specifier === '@ohos.util') {
          return { default: { generateRandomUUID: () => 'test-uuid', TextEncoder: class {
            encodeInto(text) { return new TextEncoder().encode(text); }
          } } };
        }
        if (specifier === '@ohos.worker') return platform;
        if (specifier === '@ohos.web.webview') return { default: webview };
        if (specifier === './ExecutionWeb') return load('embedding/src/main/ets/ExecutionWeb.ets');
        if (specifier === './Protocol') return load('embedding/src/main/ets/Protocol.ts');
        if (specifier === './OhosEmbedding') return { Delivery: class {} };
        if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
        if (specifier === './GenerationTransport') return { GenerationHandler: class {} };
        if (specifier === './EmbeddingHost') return load('embedding/src/main/ets/EmbeddingHost.ets');
        if (specifier === './CheckedWorkerInputs') return load('checked-worker/CheckedWorkerInputs.ets');
        if (specifier === './CheckedCandidateStage') return load('checked-worker/CheckedCandidateStage.ets');
        if (specifier === './CheckedExecutionOwner') return load('checked-worker/CheckedExecutionOwner.ets');
        if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
        if (specifier === 'embedding') return embeddingModule;
        const prefix = './deal-compiler/';
        assert.ok(specifier.startsWith(prefix), specifier);
        return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
      }, module, module.exports, { now: () => clock.value },
      (callback, delay) => { deadlines.set(++deadline, {callback, delay}); return deadline; },
      id => { deadlines.delete(id); }, { info() {}, error() {} }, ResourceResponse, {ProcessWasKilled: 1});
    return module.exports;
  }
  const { CheckedEmbeddingHost } = load('checked-worker/CheckedEmbeddingHost.ets');
  const { RESOURCE_NAMES, BOOTSTRAP, ORIGIN } = load('embedding/src/main/ets/Protocol.ts');
  const resources = new Map();
  for (const name of RESOURCE_NAMES) {
    resources.set(name, new ArrayBuffer(1));
  }
  const host = new CheckedEmbeddingHost(resources, {}, 'checked-worker.ets');
  host.startCompilePool();
  function submit(id, source = app, view = dealui, generationId = 'gen-' + id) {
    host.handleOp(JSON.stringify({ id, module: 'embedding/checked-compiler', function: 'compile',
      args: [source, view], generationId }));
  }
  function mount(owner) {
    const window = { addEventListener(name, handler) { assert.equal(name, 'message'); bind = handler; } };
    window.top = window;
    const realm = vm.createContext({window, location: {href: BOOTSTRAP, origin: ORIGIN}, MessagePort: Port, TextEncoder});
    const receive = name => {
      const response = owner.route({getRequestUrl: () => ORIGIN + '/' + name, getRequestMethod: () => 'GET',
        isMainFrame: () => name === 'bootstrap.html'});
      assert.equal(response.code, 200);
      return Buffer.from(response.data).toString('utf8');
    };
    owner.begin(BOOTSTRAP);
    const html = receive('bootstrap.html');
    for (const [, name] of html.matchAll(/src="\/([^\"]+)"/g)) vm.runInContext(receive(name), realm);
    owner.end(BOOTSTRAP);
  }
  function elapse(delay) {
    const matching = [...deadlines].filter(([, timer]) => timer.delay === delay);
    assert.ok(matching.length > 0);
    for (const [id, timer] of matching) if (deadlines.delete(id)) timer.callback();
  }
  return { host, native, workers, entry, submit, deferred, mount, elapse, deadlines };
}

test('real worker entry over the checked host pool returns genuine artifacts', () => {
  const embeddingModule = {
    compileCandidateWire: loadStaged('embedding/src/main/ets/CompileWorkerWire.ets').compileCandidateWire,
    compileCheckedWorkerRequest: loadStaged('checked-worker/CheckedCompileWorkerWire.ets').compileCheckedWorkerRequest
  };
  const { host, native, submit } = makeHost(embeddingModule);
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
  assert.deepEqual(assets.importTargets['experience.deal'], {});

  assert.equal(host.compilePending.size, 0, 'the real worker entry must settle the request');
  assert.equal(host.compileActive[0], '');
  assert.equal(native.stored.length, 0, 'checked compilation must never store a candidate');
  assert.equal(native.mechanisms.length, 1);
  const settlement = native.mechanisms[0];
  assert.equal(settlement.id, 7);
  assert.equal(settlement.ok, true, JSON.stringify(settlement));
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

function realCompiler() {
  return {
    compileCandidateWire: loadStaged('embedding/src/main/ets/CompileWorkerWire.ets').compileCandidateWire,
    compileCheckedWorkerRequest: loadStaged('checked-worker/CheckedCompileWorkerWire.ets').compileCheckedWorkerRequest
  };
}

function configure(host, attach, detach) {
  const renderer = require('../../tools/fixtures/renderer-contract.js')('screen');
  const projections = new Map([
    ['prop-constraints.json', JSON.stringify(renderer.constraints)],
    ['card-profile.json', JSON.stringify(renderer.card)],
    ['prop-declarations.json', JSON.stringify(renderer.declarations)]
  ]);
  const assets = new Map([
    ['bootstrap.html', 'tools/ohos/web/bootstrap.html'],
    ['checkpoint.js', path.join(ui, 'runtime-js/checkpoint.js')],
    ['checking-adapter.js', 'ohos/checked-worker/checking-adapter.js'],
    ...['sandbox', 'persisted-copy', 'text-pattern', 'renderer-admission', 'checking-session'].map(name =>
      [name + '.js', 'android/assets/embedding/bindings/' + name + '.js'])
  ].map(([name, file]) => [name, read(path.resolve(root, file))]));
  host.configureSuppliedChecking('screen', projections, assets, attach, detach);
  projections.clear(); // The trusted inputs were frozen by configuration.
  assets.clear();
}

function numberField(reportJson) {
  const report = JSON.parse(reportJson);
  assert.equal(report.ok, true, report.diagnostics);
  assert.equal(report.providerCalls, 0);
  assert.equal(report.handlers, 1);
  const props = JSON.parse(report.tree).children.find(item => item.component === 'ui.NumberField').props;
  return {value: props.find(prop => prop.name === 'value').numberValue,
    slot: props.find(prop => prop.name === 'onChange').actionSlot};
}

test('supplied request joins the real Stage worker, staging and numeric execution; finish awaits both lifecycle events', async () => {
  const { host, native, mount, deadlines, elapse } = makeHost(realCompiler());
  let owner;
  let detachCalls = 0;
  configure(host, item => { owner = item; mount(item); }, item => { assert.equal(item, owner); detachCalls++; });
  const request = host.beginSuppliedCheck();
  const compiled = JSON.parse(await request.compile(app, dealui));
  assert.deepEqual(Object.keys(compiled).sort(), ['accepted', 'candidateId', 'diagnostics', 'manifest']);
  assert.equal(compiled.accepted, true);
  assert.deepEqual(compiled.manifest.providers, []);
  assert.equal(compiled.manifest.target, 'screen');
  assert.equal(owner, undefined);
  assert.equal(host.compileWorkers[0].jobs[0].checked, true);
  const id = compiled.candidateId;
  const first = numberField(await request.step(id, 'start', 0, 'null'));
  assert.equal(first.value, 3);
  for (let i = 0; i < 2; i++) assert.equal(numberField(await request.step(id, 'handler', 0, 'null')).value, 1);
  assert.equal(numberField(await request.step(id, 'event', first.slot, '9')).value, 9);
  let finished = false;
  const finish = request.finish(id).then(result => { finished = true; return result; });
  await Promise.resolve();
  assert.equal(owner.terminationAccepted, true);
  assert.equal(detachCalls, 0);
  assert.equal(finished, false);
  owner.exited(1);
  await Promise.resolve();
  assert.equal(detachCalls, 0, 'exit callback must leave its render task before detach');
  elapse(0);
  await Promise.resolve();
  assert.equal(detachCalls, 1);
  assert.equal(finished, false);
  owner.disposed();
  await Promise.resolve();
  assert.equal(finished, false, 'disposal receipt does not authorize settlement within render task');
  assert.throws(() => host.beginSuppliedCheck(), /already active/);
  elapse(0);
  assert.equal(await finish, null);
  assert.deepEqual(native.stored, []);
  assert.deepEqual(native.mechanisms, []);
  assert.equal(deadlines.size, 0);
  await request.dispose();
  await host.beginSuppliedCheck().dispose();
});

test('disposing during compile drops the real late worker result; unstarted staging discards without mounting', async () => {
  const { host, native, deferred, deadlines } = makeHost(realCompiler(), true);
  let attached = 0;
  configure(host, () => { attached++; }, () => {});
  const old = host.beginSuppliedCheck();
  const abandoned = assert.rejects(old.compile(app, dealui), {code: 'CANCELLED'});
  await old.dispose();
  await abandoned;
  const next = host.beginSuppliedCheck();
  const compilation = next.compile(app, dealui);
  assert.equal(deferred.length, 2);
  deferred.shift()(); // abandoned slot gets released; this result cannot stage or settle `next`.
  assert.deepEqual(host.compileActive, ['', 'c2', '']);
  deferred.shift()();
  const {accepted, candidateId} = JSON.parse(await compilation);
  assert.equal(accepted, true);
  assert.equal(await next.discard(candidateId), null);
  await next.dispose();
  assert.equal(attached, 0);
  assert.deepEqual(native.mechanisms, []);
  assert.deepEqual(native.stored, []);
  assert.equal(deadlines.size, 0);
});

test('disposing during a normal in-flight handler holds the lane through the teardown task', async () => {
  const { host, mount, elapse, deadlines } = makeHost(realCompiler());
  let owner;
  configure(host, item => { owner = item; mount(item); }, item => item.disposed());
  const request = host.beginSuppliedCheck();
  const {candidateId} = JSON.parse(await request.compile(app, dealui));
  assert.equal(numberField(await request.step(candidateId, 'start', 0, 'null')).value, 3);
  const step = assert.rejects(request.step(candidateId, 'handler', 0, 'null'), {code: 'CANCELLED'});
  let closed = false;
  const dispose = request.dispose().then(() => { closed = true; });
  await step;
  assert.equal(owner.terminationAccepted, true);
  assert.equal(owner.componentDisposed, false);
  owner.exited(1);
  await Promise.resolve();
  elapse(0);
  // The detach callback and already-observed disposal can settle in separate
  // promise jobs. Drain the current task before advancing the UI timer.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.componentDisposed, true);
  assert.equal(closed, false);
  assert.throws(() => host.beginSuppliedCheck(), /already active/);
  elapse(0);
  await dispose;
  await host.beginSuppliedCheck().dispose();
  assert.equal(deadlines.size, 0);
});

test('provider declarations refuse before queuing; unobserved exit prevents finish and disables further checking', async () => {
  const { host, native, mount, elapse, deadlines } = makeHost(realCompiler());
  let owner;
  configure(host, item => { owner = item; mount(item); }, item => item.disposed());
  const original = native.getCompileAssets;
  native.getCompileAssets = () => JSON.stringify({...compileAssets, hostDecls: {provider: 'declaration'}});
  const blocked = host.beginSuppliedCheck();
  await assert.rejects(blocked.compile(app, dealui), /Unsupported compile assets host declarations/);
  assert.equal(host.compileWorkers.every(w => w.jobs.length === 0), true);
  await blocked.dispose();
  native.getCompileAssets = original;
  const request = host.beginSuppliedCheck();
  const {candidateId} = JSON.parse(await request.compile(app, dealui));
  assert.equal(numberField(await request.step(candidateId, 'start', 0, 'null')).value, 3);
  const finish = assert.rejects(request.finish(candidateId), {code: 'CLEANUP', message: /renderer exit not observed/});
  await Promise.resolve();
  elapse(5000);
  await Promise.resolve();
  elapse(0);
  await new Promise(resolve => setImmediate(resolve));
  elapse(0);
  await finish;
  assert.equal(owner.componentDisposed, true);
  await assert.rejects(request.dispose(), {code: 'CLEANUP'});
  assert.throws(() => host.beginSuppliedCheck(), {code: 'CLEANUP'});
  assert.equal(deadlines.size, 0);
});

test('checked requests never fall back to the legacy compile lane', () => {
  const calls = { checked: 0, legacy: 0 };
  const embeddingModule = {
    compileCandidateWire: () => { calls.legacy++; throw new Error('legacy lane called'); },
    compileCheckedWorkerRequest: requestJson => {
      calls.checked++;
      const id = JSON.parse(requestJson).reqId;
      return JSON.stringify({ reqId: id,
        resultJson: JSON.stringify({ stage: 'checked-artifacts', marker: id }) });
    }
  };
  const { port, replies } = loadWorkerEntry(embeddingModule);
  send(port, { reqId: 'x1', deal: 'deal', dealui: 'view', assets: '{}', checked: true });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].reqId, 'x1');
  assert.equal(Object.hasOwn(replies[0], 'error'), false);
  assert.deepEqual(JSON.parse(replies[0].resultJson), { stage: 'checked-artifacts', marker: 'x1' });
  assert.deepEqual(calls, { checked: 1, legacy: 0 });
});

test('a checked handler failure is surfaced without a legacy retry', () => {
  const calls = { checked: 0, legacy: 0 };
  const embeddingModule = {
    compileCandidateWire: () => { calls.legacy++; return '{"stage":"compiled"}'; },
    compileCheckedWorkerRequest: () => { calls.checked++; throw new Error('checked failed'); }
  };
  const { port, replies } = loadWorkerEntry(embeddingModule);
  send(port, { reqId: 'x2', deal: 'deal', dealui: 'view', assets: '{}', checked: true });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].reqId, 'x2');
  assert.match(replies[0].error, /checked failed/);
  assert.equal(Object.hasOwn(replies[0], 'resultJson'), false);
  assert.deepEqual(calls, { checked: 1, legacy: 0 });
});

test('the legacy lane stays available when no checked flag is present', () => {
  const calls = { checked: 0, legacy: 0 };
  const embeddingModule = {
    compileCandidateWire: () => { calls.legacy++; return '{"stage":"compiled","legacy":true}'; },
    compileCheckedWorkerRequest: () => { calls.checked++; throw new Error('checked lane called'); }
  };
  const { port, replies } = loadWorkerEntry(embeddingModule);
  send(port, { reqId: 'x3', deal: 'deal', dealui: 'view', assets: '{}' });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].reqId, 'x3');
  assert.equal(replies[0].resultJson, '{"stage":"compiled","legacy":true}');
  assert.equal(Object.hasOwn(replies[0], 'error'), false);
  assert.deepEqual(calls, { checked: 0, legacy: 1 });
});

test('an unsupported checked flag value is refused, not routed to either lane', () => {
  const calls = { checked: 0, legacy: 0 };
  const embeddingModule = {
    compileCandidateWire: () => { calls.legacy++; return '{"stage":"compiled"}'; },
    compileCheckedWorkerRequest: () => { calls.checked++; return '{"reqId":"x4","resultJson":"{}"}'; }
  };
  const { port, replies } = loadWorkerEntry(embeddingModule);
  send(port, { reqId: 'x4', deal: 'deal', dealui: 'view', assets: '{}', checked: false });
  assert.equal(replies.length, 1);
  assert.match(replies[0].error, /Unsupported checked compile flag/);
  assert.deepEqual(calls, { checked: 0, legacy: 0 });
});
