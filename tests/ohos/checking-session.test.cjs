'use strict';
// Host linkage oracle. The generation module bytes, runtime, declarations and
// portable policy are real. Only the isolated candidate execution is doubled;
// this test does NOT establish device isolation, rendering, or public load.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(file, 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const stage = process.env.DEAL_NATIVE_CHECKING_STAGE;
assert.ok(stage && path.isAbsolute(stage), 'Supply the validated native inventory stage');
const inventory = JSON.parse(read(path.join(stage, 'inventory.json')));
const generation = inventory.bundles.generation;
function provenance(name) {
  const text = read(path.join(stage, name));
  assert.equal(hash(text), inventory.provenance[name]);
  return JSON.parse(text);
}
for (const input of provenance('inputs.json')) {
  const match = /\/project\/src\/(.*)\.deal$/.exec(input.staged || '');
  if (!match) continue;
  const current = path.join(root, 'core', match[1] + '.deal');
  if (fs.existsSync(current)) assert.equal(hash(read(current)), input.sha256, current);
}
const [, deal, , dealui] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""');
const source = {deal: deal.trim() + '\n', dealui: dealui.trim() + '\n'};
const shared = name => read(path.join(root, 'android/assets/embedding/bindings', name + '.js'));
const context = vm.createContext({});
vm.runInContext(read(path.join(root, 'ohos/bindings/checking-session.js')), context);
const installShared = vm.runInContext(`(function(scope) {
  const globalThis = scope;
  let protocolDeclarations = scope.protocolDeclarations;
  const generationDeclarations = scope.generationDeclarations;
  const dealCapabilities = scope.dealCapabilities;
  const dealLoad = scope.dealLoad;
  const protocolPlain = value => scope.protocolPlain(value);
  ${shared('protocol-host')}
  ${shared('checking-policy')}
})`, context);
const declarations = vm.runInContext('({' + Object.entries(generation.hosts)
  .map(([id, expression]) => JSON.stringify(id) + ':' + expression).join(',') + '})', context);
const factories = vm.runInContext('Object.create(null)', context);
const loaded = [];
for (const item of [...generation.modules, generation.runtime]) {
  const text = read(path.join(stage, 'generation/assets', item.path));
  assert.equal(hash(text), item.sha256, item.path);
  const fn = vm.runInContext('(function(require,module,exports,process,console){\n' + text + '\n})', context);
  factories[item.path] = (...args) => { loaded.push(item.path); return fn(...args); };
}
Object.freeze(factories);
const plain = value => JSON.parse(JSON.stringify(value));
const open = callbacks => context.createOhosChecking(factories, declarations, installShared, callbacks);

// Use the actual checked worker compiler (from the same inventory's source
// snapshot), not a fabricated admission manifest. The separate candidate
// mechanism is the only doubled execution boundary below.
const runtime = read(path.join(stage, 'generation/assets', generation.runtime.path));
const compiler = path.dirname(path.dirname(generation.runtime.source));
assert.equal(hash(read(generation.runtime.source)), generation.runtime.sha256);
const compilerInventory = provenance('dependencies.json').inputs.deal;
assert.equal(compiler, compilerInventory.path);
// Verify the existing compiler snapshot without changing pins. In particular,
// the worker's compiler and syntax-erasure host adapter must match the staged
// inventory, even for a local-candidate revision containing reviewed changes.
const compilerFiles = Object.entries(compilerInventory.files).filter(([name]) => name.startsWith('arkts/'));
assert.ok(compilerFiles.length > 0);
for (const [name, digest] of compilerFiles) {
  const file = path.join(compiler, name);
  assert.equal(fs.realpathSync(file), file);
  assert.equal(hash(fs.readFileSync(file)), digest, name);
}
const { transpileSource } = require(path.join(compiler, 'arkts/host-loader.cjs'));
function load(relative) {
  const file = path.join(root, relative);
  const module = {exports:{}};
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(specifier => {
    if (specifier === './CompileWorkerWire') return load('ohos/embedding/src/main/ets/CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load('ohos/checked-worker/PayloadConsumption.ets');
    if (specifier === './Protocol') return load('tools/ohos/bridge/Protocol.ts');
    const prefix = './deal-compiler/';
    assert.ok(specifier.startsWith(prefix), specifier);
    return require(path.join(compiler, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
  }, module, module.exports);
  return module.exports;
}
const { buildCheckedWorkerInputs } = load('ohos/checked-worker/CheckedWorkerInputs.ets');
const { compileCheckedWorkerRequest } = load('ohos/checked-worker/CheckedCompileWorkerWire.ets');
const { stageSuppliedCandidate } = load('ohos/checked-worker/CheckedCandidateStage.ets');
function itemBytes(item) {
  const text = read(path.join(stage, item.path));
  assert.equal(hash(text), item.sha256, item.path);
  return text;
}
const framework = {};
for (const [key, item] of Object.entries(inventory.compileInputs)) if (key.startsWith('framework/')) {
  framework[key.slice('framework/'.length, -'.deal'.length)] = itemBytes(item);
}
const assets = JSON.stringify({runtime, framework, pack:itemBytes(inventory.compileInputs.pack), std:{}, hostDecls:{}});
const checked = JSON.stringify({...inventory.checkedInputs, externals:Object.fromEntries(
  Object.entries(inventory.checkedInputs.externals).map(([id, item]) => [id, {
    file:item.file, path:item.path, sha256:item.sha256, sourceText:itemBytes(item)
  }])), implementations:Object.fromEntries(
  Object.entries(inventory.checkedInputs.implementations).map(([id, item]) => [id, {
    file:item.file, path:item.path, sha256:item.sha256, sourceText:itemBytes(item)
  }]))});
const renderer = require('../tools/fixtures/renderer-contract.js')('screen');
const projections = new Map([
  ['prop-constraints.json', JSON.stringify(renderer.constraints)],
  ['card-profile.json', JSON.stringify(renderer.card)],
  ['prop-declarations.json', JSON.stringify(renderer.declarations)]
]);
function compile(pair) {
  const input = buildCheckedWorkerInputs(checked, assets, pair.deal, pair.dealui);
  const reply = JSON.parse(compileCheckedWorkerRequest(JSON.stringify({reqId:'checking-policy-test', ...pair, assets:input})));
  assert.equal(reply.reqId, 'checking-policy-test');
  return stageSuppliedCandidate('private-numeric', 'screen', pair.deal, pair.dealui,
    assets, projections, reply.resultJson);
}
const staged = compile(source);
const compiled = JSON.parse(staged.checkerReplyJson);
assert.equal(compiled.accepted, true);
assert.deepEqual(compiled.manifest.imports, []);
// Exercise real compilation facts; these reports represent only the deliberately
// doubled isolated execution boundary for the numeric fixture (one handler).
const report = {ok:true, diagnostics:'', tree:JSON.stringify({component:'ui.Column', props:[], children:[
  {component:'ui.NumberField', props:[], children:[]}, {component:'ui.Text', props:[], children:[]}
]}), handlers:1, providerCalls:0};
const expected = {accepted:true, candidateId:'private-numeric', diagnostics:''};
function mechanisms(overrides = {}) {
  const calls = [];
  const methods = {
    compile(...args) { calls.push(['compile', ...args]); return compiled; },
    step(...args) { calls.push(['step', ...args]); return report; },
    finish(...args) { calls.push(['finish', ...args]); return null; },
    discard(...args) { calls.push(['discard', ...args]); return null; },
    ...overrides
  };
  return {calls, invocation:open(methods)};
}
const step = (op, index = 0) => ['step', compiled.candidateId, op, index, 'null'];

test('supplied source runs real compiled admission and check script; preparation restarts in a distinct graph', async () => {
  const first = mechanisms();
  assert.deepEqual(plain(await first.invocation.check(source)), expected);
  assert.deepEqual(first.calls, [['compile', source.deal, source.dealui, '', false, ''],
    step('start'), step('handler'), step('handler'), ['finish', compiled.candidateId]]);
  const firstGraph = loaded.splice(0);
  assert.ok(firstGraph.includes('deal/runtime.js') && firstGraph.includes('isolated-check.js'));
  assert.equal(new Set(firstGraph).size, firstGraph.length);
  const second = mechanisms();
  assert.deepEqual(plain(await second.invocation.prepare(compiled.candidateId)), expected);
  assert.deepEqual(second.calls, [step('start'), ['finish', compiled.candidateId]]);
  assert.deepEqual(loaded.splice(0), firstGraph);
  await assert.rejects(first.invocation.check(source), {code:'CHECK_FAILED'});
});

test('execution diagnostic goes through the actual policy discard; operational failure rejects instead', async () => {
  const refused = mechanisms({step(...args) {
    refused.calls.push(['step', ...args]);
    return {...report, ok:false, diagnostics:'CHECK_RENDER: fixture rendering unavailable', tree:''};
  }});
  assert.deepEqual(plain(await refused.invocation.check(source)),
    {accepted:false, candidateId:'', diagnostics:'CHECK_RENDER: fixture rendering unavailable'});
  assert.deepEqual(refused.calls, [['compile', source.deal, source.dealui, '', false, ''],
    step('start'), ['discard', compiled.candidateId]]);
  const failed = mechanisms({step() { throw {code:'E8001', message:'Fixture transport failed'}; }});
  // The actual policy catches E8001 in its candidate validator; transport
  // exceptions with the same code must not become source feedback/discard.
  await assert.rejects(failed.invocation.check(source), {code:'E8001', message:'Fixture transport failed'});
  assert.deepEqual(failed.calls, [['compile', source.deal, source.dealui, '', false, '']]);

  const prepared = mechanisms({step(...args) {
    prepared.calls.push(['step', ...args]);
    return {...report, ok:false, diagnostics:'CHECK_RENDER: fixture preparation unavailable', tree:''};
  }});
  assert.deepEqual(plain(await prepared.invocation.prepare(compiled.candidateId)),
    {accepted:false, candidateId:compiled.candidateId, diagnostics:'CHECK_RENDER: fixture preparation unavailable'});
  assert.deepEqual(prepared.calls, [step('start'), ['finish', compiled.candidateId]]);
});

test('a source compile rejection remains the complete compiler diagnostic, without staging or execution', async () => {
  const invalid = {...source, deal: source.deal + '\nexport function invalid(): number { return missing; }\n'};
  const rejected = compile(invalid);
  assert.equal(rejected.candidate, null);
  const result = JSON.parse(rejected.checkerReplyJson);
  assert.equal(result.accepted, false);
  const methods = mechanisms({compile(deal, dealui, composition, fresh, restored) {
    assert.deepEqual({deal, dealui, composition, fresh, restored}, {...invalid, composition:'', fresh:false, restored:''});
    return result;
  }});
  assert.deepEqual(plain(await methods.invocation.check(invalid)), result);
  assert.deepEqual(methods.calls, []);
});

test('overlapping checks keep transport and runtime invocation-local; disposal prevents late steps', async () => {
  let complete;
  const blocked = mechanisms({compile:() => new Promise(resolve => { complete = resolve; })});
  const result = blocked.invocation.check(source);
  assert.equal(typeof complete, 'function');
  const second = mechanisms();
  assert.deepEqual(plain(await second.invocation.check(source)), expected);
  blocked.invocation.dispose({code:'CANCELLED', message:'Fixture owner closed'});
  await assert.rejects(result, {code:'CANCELLED', message:'Fixture owner closed'});
  complete(compiled);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(blocked.calls, []);
});
