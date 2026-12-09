'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { deal, embedding, ui, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const rendererContract = require('../tools/fixtures/renderer-contract.js');
const raw = path.join(embedding, 'ohos/embedding/src/main/resources/rawfile/generated');
const rawText = name => read(path.join(raw, name));
const plain = value => JSON.parse(JSON.stringify(value));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function issue(target) {
  const context = vm.createContext({});
  vm.runInContext(rawText('protocol.js'), context);
  const api = context.ArkProtocol;
  const projections = new Map(api.RENDERER_PROJECTIONS.map(name => [name, rawText(name)]));
  vm.runInContext(api.rendererContractScript(target, projections), context);
  for (const name of api.RENDERER_BINDINGS) vm.runInContext(rawText(name), context);
  return { context, api, projections };
}

test('pack-v2 metadata matches canonical Android issue and exact shared bindings', () => {
  const manifest = JSON.parse(rawText('manifest.json'));
  const sources = manifest.sourceProvenance.inputs.embedding.files;
  for (const name of ['screen', 'chat', 'card']) {
    const { context, api } = issue(name);
    assert.deepEqual(plain(context.rendererContract), rendererContract(name));
    assert.equal(context.rendererContract.declarations.version, 2);
    assert.equal(context.rendererContract.declarations.components.length, 64);
    assert.ok(vm.runInContext('Object.isFrozen(rendererContract.declarations.components[0].props[0])', context));
    assert.throws(() => vm.runInContext('"use strict"; rendererContract = {};', context), /read only/);
    assert.throws(() => vm.runInContext('"use strict"; rendererContract.target = "other";', context), /read only/);
    for (const file of [...api.RENDERER_BINDINGS, ...api.RENDERER_PROJECTIONS]) {
      assert.equal(hash(fs.readFileSync(path.join(raw, file))), manifest.resources[file]);
    }
    for (const file of api.RENDERER_BINDINGS) {
      const relative = 'android/assets/embedding/bindings/' + file;
      assert.equal(manifest.resources[file], sources[relative]);
      assert.equal(rawText(file), read(path.join(embedding, relative)));
    }
  }
  for (const file of ['tools/pack-conformance.py', 'tools/ui-vocabulary.json',
    'ui/platform.dealui-pack', 'ui/theme.json', 'ui/prop-constraints.json']) {
    assert.equal(sources[file], hash(fs.readFileSync(path.join(embedding, file))));
  }
});

test('issuer rejects missing, malformed, wrong-version projections and absent target', () => {
  const { api, projections } = issue('screen');
  for (const name of api.RENDERER_PROJECTIONS) {
    const missing = new Map(projections); missing.delete(name);
    assert.throws(() => api.rendererContractScript('screen', missing), /ADMISSION_PACK/);
    for (const invalid of ['{', 'null', '[]', '{"version":1}']) {
      const changed = new Map(projections); changed.set(name, invalid);
      assert.throws(() => api.rendererContractScript('screen', changed), /ADMISSION_PACK/);
    }
  }
  assert.throws(() => api.rendererContractScript('', projections), /ADMISSION_TARGET/);
  const broken = new Map(projections);
  broken.set('prop-constraints.json', '{"version":2,"constraints":[]}');
  const context = vm.createContext({});
  vm.runInContext(api.rendererContractScript('screen', broken), context);
  for (const name of api.RENDERER_BINDINGS) vm.runInContext(rawText(name), context);
  assert.throws(() => context.validateRendererValues({component:'root', children:[]}), /ADMISSION_PACK/);
});

// Compile the existing Android target-transport fixture with the actual
// dynamic worker compiler. Obtain its generated entry tree, without inventing
// a compiler manifest or claiming checked Session startup.
const workerFile = path.join(embedding, 'ohos/embedding/src/main/ets/CompileWorkerWire.ets');
const worker = { exports: {} };
vm.compileFunction(transpileSource(read(workerFile), workerFile), ['require', 'module', 'exports'])(specifier => {
  assert.ok(specifier.startsWith('./deal-compiler/'));
  return require(path.join(deal, 'arkts/src', specifier.slice('./deal-compiler/'.length) + '.ets'));
}, worker, worker.exports);
const assets = JSON.stringify({
  runtime: read(path.join(deal, 'deal/runtime.js')),
  pack: read(path.join(embedding, 'ui/platform.dealui-pack')),
  framework: Object.fromEntries(fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal'))
    .map(n => [n.slice(0, -5), read(path.join(ui, 'ui', n))])),
  hostDecls: { 'embedding/graphics': read(path.join(embedding, 'api/graphics.d.deal')) }, std: {}
});
function compileTree(context, source, view) {
  const envelope = JSON.parse(worker.exports.compileCandidateWire(source, view.replace('"./experience"', '"./app"'), assets));
  assert.equal(envelope.stage, 'compiled', JSON.stringify(envelope));
  const result = envelope.result;
  assert.equal(result.internalError, null);
  assert.equal(result.diagnostics.status, 'accepted', JSON.stringify(result.diagnostics));
  vm.runInContext(read(path.join(embedding, 'android/assets/embedding/bindings/sandbox.js')), context);
  vm.runInContext(result.fixtureJs, context);
  return vm.runInContext(`(() => {
    const {entry} = dealLoad(fixtureFactories, 'experience_entry.js', 'app.js');
    return entry.initial.$f(entry.bridgeInitialState.$f(), entry.initialStore.$f()).tree;
  })()`, context);
}
function prop(node, name) { return node.props.find(value => value.name === name); }

test('actual target-transport fixture reaches pack-v2 validation before any Session mount', () => {
  const { context } = issue('screen');
  const [source, view] = read(path.join(embedding, 'tests/android/TargetTransportChecks.kt'))
    .split('"""').filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
  const tree = compileTree(context, source, view);
  assert.equal(context.validateRendererValues(tree), true);
  assert.equal(tree.component, 'ui.Column');
  const field = tree.children[0];
  assert.equal(field.component, 'ui.NumberField');
  assert.equal(prop(field, 'value').numberValue, 3);
  assert.equal(prop(tree.children[1], 'text').stringValue, 'Target transport ready');
  const before = plain(tree);
  context.validateRendererValues(tree);
  assert.deepEqual(plain(tree), before, 'admission changes no committed input');
  const rejected = plain(tree);
  prop(rejected.children[0], 'maximum').numberValue = 2;
  assert.throws(() => context.validateRendererValues(rejected), /PROP_FAULT: NumberField\.value.*range/);
  assert.deepEqual(plain(tree), before);
});

test('packaged pattern mechanism preserves Unicode behavior from existing renderer cases', () => {
  const { context } = issue('screen');
  const fixture = JSON.parse(read(path.join(embedding, 'tests/tools/fixtures/renderer-patterns.json')));
  assert.ok(fixture.cases.length > 0);
  for (const entry of fixture.cases) {
    for (const sample of entry.samples) {
      const result = JSON.parse(context.textPattern(entry.pattern, sample.value));
      assert.equal(result.valid, entry.esValid, entry.pattern);
      if (result.valid) assert.equal(result.matches, sample.matches, entry.pattern);
    }
  }
});
