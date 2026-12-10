'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, ui, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const main = path.join(embedding, 'ohos/embedding/src/main');
const raw = name => read(path.join(main, 'resources/rawfile/generated', name));

function load(relative) {
  const file = path.join(embedding, relative);
  const module = { exports: {} };
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(specifier => {
    if (specifier === './CompileWorkerWire') return load('ohos/embedding/src/main/ets/CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load('ohos/checked-worker/PayloadConsumption.ets');
    assert.ok(specifier.startsWith('./deal-compiler/'), specifier);
    return require(path.join(deal, 'arkts/src', specifier.slice('./deal-compiler/'.length) + '.ets'));
  }, module, module.exports);
  return module.exports;
}
const bindings = name => read(path.join(embedding, 'android/assets/embedding/bindings', name));

function numericArtifacts() {
  const [dealSource, dealui] = read(path.join(embedding, 'tests/android/TargetTransportChecks.kt')).split('"""')
    .filter((_, i) => i === 1 || i === 3).map(text => text.trim() + '\n');
  const assets = {
    modules: { experience: dealSource }, sourceFiles: { experience: 'experience.deal' }, externals: {},
    externalSourceFiles: {}, frameworkModules: {}, importTargets: { 'experience.deal': {} },
    entryDeclarationSpecifiers: {}, pack: read(path.join(embedding, 'ui/platform.dealui-pack'))
  };
  for (const file of fs.readdirSync(path.join(ui, 'ui')).filter(name => name.endsWith('.deal')).sort()) {
    const name = file.slice(0, -5), relative = `ui/${file}`;
    assets.modules['ui.' + name] = read(path.join(ui, relative));
    assets.sourceFiles['ui.' + name] = relative;
    assets.frameworkModules[name] = relative;
    assets.importTargets[relative] = {};
  }
  assets.importTargets['ui/reconcile.deal']['./core'] = 'ui/core.deal';
  const worker = load('ohos/checked-worker/CheckedCompileWorkerWire.ets');
  const reply = JSON.parse(worker.compileCheckedWorkerRequest(JSON.stringify({ reqId: 'numeric-ingress',
    deal: dealSource, dealui, assets: JSON.stringify(assets) })));
  assert.equal(reply.reqId, 'numeric-ingress');
  const result = JSON.parse(reply.resultJson);
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  return [...result.artifacts, { sourcePath: 'checkpoint-schema.js', js: result.checkpointSchemaJs },
    { sourcePath: 'deal/runtime.js', js: read(path.join(deal, 'deal/runtime.js')) }];
}

const plain = value => JSON.parse(JSON.stringify(value));
const prop = (node, name) => node.props.find(field => field.name === name);

test('generated Protocol source embeds the exact packaged declaration text', () => {
  const source = read(path.join(main, 'ets/Protocol.ts'));
  const authored = read(path.join(embedding, 'tools/ohos/bridge/Protocol.ts'));
  assert.ok(source.startsWith(authored));
  const initializer = /^\s*installSnapshotDeclarations\((".*")\);\s*$/.exec(source.slice(authored.length));
  assert.ok(initializer);
  assert.equal(JSON.parse(initializer[1]), raw('prop-declarations.json'));
});

test('compiled pack-v2 numeric snapshots pass shared admission and the bounded ArkWeb wire', () => {
  const page = vm.createContext({});
  vm.runInContext(raw('protocol.js'), page);
  const sender = page.ArkProtocol;
  const host = load('ohos/embedding/src/main/ets/Protocol.ts');
  const projections = new Map(sender.RENDERER_PROJECTIONS.map(name => [name, raw(name)]));
  vm.runInContext(sender.rendererContractScript('screen', projections), page);
  for (const name of sender.RENDERER_BINDINGS) vm.runInContext(raw(name), page);
  vm.runInContext(bindings('sandbox.js'), page);
  for (const name of ['checkpoint.js', 'session.js']) vm.runInContext(raw(name), page);
  vm.runInContext(bindings('ui-session.js'), page);
  page.factories = {};
  for (const artifact of numericArtifacts()) {
    page.factories[artifact.sourcePath] = vm.runInContext('(function(require,module,exports,process,console){\n'
      + artifact.js + '\n})', page);
  }
  vm.runInContext('mountDealUi(factories,"experience_entry.js",null,"experience.js")', page);
  // Mirror the existing page adapter's nominal-metadata removal. Session itself
  // has already stripped private action binding values from the display tree.
  function snapshot() {
    return JSON.parse(page.dealUi.snapshot(), (_key, value) => {
      if (value && value.$kind === 'class') {
        assert.match(value.$classname, /ViewNode|Prop/);
        delete value.$kind;
        delete value.$classname;
      }
      return value;
    });
  }
  const sent = [], rendered = [];
  const session = new host.HostSession(1, raw => sent.push(host.decode(raw, 'host')),
    (snap, serial) => rendered.push([plain(snap), serial]), () => {}, () => {}, work => work());
  session.receive(sender.encode({v: 1, epoch: 1, kind: 'ready'}));
  function publish(serial) {
    const snap = snapshot();
    assert.equal(page.validateRendererValues(snap.tree), true);
    assert.deepEqual(plain(sender.checkSnapshot(snap)), snap);
    const raw = sender.encode({v: 1, epoch: 1, kind: 'snapshot', serial, snapshot: snap});
    assert.ok(sender.byteLength(raw) <= sender.MAX_BYTES);
    session.receive(raw);
    assert.deepEqual(rendered.at(-1), [snap, serial]);
    session.published(serial);
    assert.equal(session.publishedSerial, serial);
    return snap;
  }
  const initial = publish(1);
  const field = initial.tree.children[0];
  assert.equal(field.component, 'ui.NumberField');
  assert.equal(prop(field, 'value').numberValue, 3);
  const slot = prop(field, 'onChange').actionSlot;
  assert.ok(host.hasSlot(initial.tree, slot));
  assert.deepEqual(prop(field, 'onChange').actionBindings, {});
  page.dealUi.dispatch(slot, '9');
  const updated = publish(2);
  assert.equal(updated.fault, '');
  assert.ok(updated.version > initial.version);
  assert.equal(prop(updated.tree.children[0], 'value').numberValue, 9);
  assert.equal(sent.filter(message => message.kind === 'published').length, 2);
  page.dealUi.dispose();
});
