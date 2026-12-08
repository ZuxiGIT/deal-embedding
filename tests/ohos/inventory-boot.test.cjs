'use strict';
// Actual stager -> atomic generator -> production bridge -> compiled controller/application.
// Host-only evidence; generation factories are complete, not generation execution proof.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { build } = require('../../tools/ohos/build-native.cjs');
const { sha256 } = require('../../tools/ohos/native-packaging.cjs');
assert.equal(process.env.DEAL_NATIVE_TEST_MODE, 'local-candidate');
const stage = build();
const inventory = JSON.parse(fs.readFileSync(path.join(stage, 'inventory.json')));
const generated = path.join(stage, 'controller_bundle.h');
const generator = path.join(__dirname, '../../tools/ohos/gen_controller_bundle.py');
function generate(directory = stage, extra = ['--allow-local-candidate']) {
  return spawnSync('python3', [generator, '--stage', directory, ...extra], { encoding: 'utf8' });
}
assert.equal(generate().status, 0);
const header = fs.readFileSync(generated, 'utf8');
// Decode C++ byte literals, including the actual module table, not a parallel JS inventory.
function decode(text) {
  return Buffer.from([...text.matchAll(/\\([0-7]{3})/g)].map(m => parseInt(m[1], 8))).toString('utf8');
}
function constant(name) {
  const match = new RegExp('static const char\\* const ' + name + ' =\\n([\\s\\S]*?);\\n').exec(header);
  assert.ok(match, name); return decode(match[1]);
}
const tables = {};
for (const name of Object.keys(inventory.bundles)) {
  const body = new RegExp('static const Module ' + name + '_modules\\[\\] = \\{\\n([\\s\\S]*?)\\n\\};').exec(header)[1];
  tables[name] = [...body.matchAll(/\{((?:"[^"\n]*"\n?)+),\n((?:"[^"\n]*"\n?)+)\},/g)]
    .map(m => [decode(m[1]), decode(m[2])]);
  assert.equal(tables[name].length, inventory.bundles[name].modules.length + 1);
}
const native = fs.readFileSync(path.join(__dirname, '../../ohos/embedding/src/main/cpp/jsvmhost.cpp'), 'utf8');
const bridge = /const char\* BRIDGE_JS = R"JS\(([\s\S]*?)\)JS";/.exec(native)[1];
function harness(mutate) {
  const context = vm.createContext({});
  for (const name of ['sandbox', 'declarations', 'protocol_host', 'public_protocol', 'generation_session']) {
    vm.runInContext(constant(name), context);
  }
  vm.runInContext(bridge, context);
  const bundles = vm.runInContext('Object.create(null)', context);
  for (const [name, modules] of Object.entries(tables)) {
    const factories = vm.runInContext('Object.create(null)', context);
    for (const [file, source] of modules) factories[file] = vm.runInContext(
      '(function(require,module,exports,process,console){\n' + source + '\n})', context);
    bundles[name] = factories;
  }
  context.__nativeBundles = bundles;
  if (mutate) mutate(context);
  const boot = () => vm.runInContext(constant('bootstrap'), context);
  return { context, boot, call: (name, args = []) => context.protocolInvoke(name, args) };
}
const plain = v => JSON.parse(JSON.stringify(v));
const wire = (kind, fields = []) => ({ kind, fields, element: null, maximum: 100,
  minimumNumber: 0, maximumNumber: 100 });
const schema = wire('record', [{ name: 'text', type: wire('string'), optional: false }]);

test('generated header preserves complete compiled bytes/paths and independent bundle runtimes', () => {
  for (const [name, modules] of Object.entries(tables)) for (const [file, source] of modules) {
    assert.equal(source, fs.readFileSync(path.join(stage, name, 'assets', file), 'utf8'));
    assert.ok(!file.startsWith('std/'));
  }
  assert.notEqual(new Map(tables.application).get('ui/core.js'), new Map(tables.controller).get('ui/core.js'));
  for (const name of ['construction', 'composer', 'generation-guidance.generated']) {
    assert.ok(inventory.bundles.generation.modules.some(m => m.modulePath === name));
  }
  assert.match(native, /for \(const auto& bundle : embedding_native::bundles\)/);
  assert.doesNotMatch(native, /STD_[A-Z]+_JS|GEN_GENERATION_JS|APPLICATION_JS/);
});

test('production native inventory bootstrap invokes actual current create with waits=8 and typed roundtrip', () => {
  let input;
  const h = harness(context => {
    const initialize = context.protocolInitialize;
    context.protocolInitialize = (factories, consumer, actual) => {
      input = plain(actual); return initialize(factories, consumer, actual);
    };
  });
  assert.equal(h.boot(), ''); assert.equal(input.waits, 8);
  assert.deepEqual(plain(h.call('saved')), []);
  assert.throws(() => h.call('snapshot', [schema, '{"text":"\\ud800"}']),
    error => error.message === 'Invalid Unicode encoding');
  const snapshot = h.call('snapshot', [schema, '{"text":"UTF-16 😀 exact"}']);
  assert.equal(typeof snapshot.id, 'string');
  assert.deepEqual(plain(h.context.protocolPlain(h.call('contextSchema', [snapshot.id]))), schema);
  assert.equal(h.call('contextJson', [snapshot.id]), '{"text":"UTF-16 😀 exact"}');
  const request = h.call('request', ['Inventory boot', 'Typed boundary only', snapshot.id]);
  assert.equal(typeof request.id, 'string'); assert.notEqual(h.call('requestTrace', [request.id]), '');
  assert.deepEqual(JSON.parse(h.context.dealCapabilities.take()), []);
});

test('real runtime host loader refuses missing declared function and incorrect nominal identity', () => {
  for (const defect of ['function', 'class']) {
    const h = harness(context => {
      const provider = context.protocolHost;
      context.protocolHost = (id, declarations, rt) => {
        const raw = provider(id, declarations, rt);
        if (id === 'embedding') {
          if (defect === 'function') delete raw.snapshot;
          else raw.WireType = { $kind: 'class', $classname: '@wrong/WireType' };
        }
        return raw;
      };
    });
    assert.throws(h.boot, error => error.code === 'E8011');
  }
});

for (const [label, change] of [
  ['missing entry', inv => { inv.bundles.application.entryModule = 'absent'; }],
  ['corrupt hash', inv => { inv.bundles.controller.runtime.sha256 = '0'.repeat(64); }],
  ['incomplete bundle', inv => { delete inv.bundles.logging; }],
  ['incomplete reachable graph', inv => { inv.bundles.generation.modules.pop(); }],
  ['duplicate paths', inv => { inv.bundles.application.modules.push(inv.bundles.application.modules[0]); }],
  ['unknown ABI', inv => { inv.bundles.controller.hosts.embedding = '{bad:true}'; }],
  ['path escape', inv => { inv.bindings.sandbox.path = '../outside'; }],
  ['candidate marker removal', inv => { inv.testOnly = false; }],
  ['provenance corruption', inv => { inv.provenance['dependencies.json'] = '0'.repeat(64); }],
]) test('atomic header preservation: ' + label, () => {
  const copy = fs.mkdtempSync('/tmp/opencode/messenger-inventory-negative-');
  fs.cpSync(stage, copy, { recursive: true });
  const inv = JSON.parse(JSON.stringify(inventory)); change(inv);
  fs.writeFileSync(path.join(copy, 'inventory.json'), JSON.stringify(inv));
  const before = sha256(fs.readFileSync(path.join(copy, 'controller_bundle.h')));
  const result = generate(copy);
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(sha256(fs.readFileSync(path.join(copy, 'controller_bundle.h'))), before);
});

// QC repros change the self-declared inventory consistently but deliberately
// retain the independent recorded dependency provenance. Header must survive.
for (const [label, change] of [
  ['reviewer missing all non-core framework inputs', (inv) => {
    for (const key of Object.keys(inv.compileInputs)) {
      if (key !== 'pack' && key !== 'framework/core.deal') delete inv.compileInputs[key];
    }
  }],
  ['unexpected compiler input', inv => { inv.compileInputs['framework/unissued.deal'] = inv.compileInputs['framework/core.deal']; }],
  ['reviewer changed binding with updated self hash', (inv, copy) => {
    const item = inv.bindings.sandbox;
    const file = path.join(copy, item.path);
    fs.appendFileSync(file, '\n// changed but independently recorded source hash retained\n');
    item.sha256 = sha256(fs.readFileSync(file));
  }],
  ['wrong binding source path with same bytes', inv => { inv.bindings.sandbox.source = inv.bindings.sandbox.source.replace('/sandbox.js', '/protocol-host.js'); }],
  ['wrong compiler input source path with same bytes', inv => { inv.compileInputs['framework/core.deal'].source = inv.compileInputs.pack.source; }],
  ['changed framework with updated self hash', (inv, copy) => {
    const item = inv.compileInputs['framework/core.deal'];
    fs.appendFileSync(path.join(copy, item.path), '\n// changed framework\n');
    item.sha256 = sha256(fs.readFileSync(path.join(copy, item.path)));
  }],
  ['changed pack with updated self hash', (inv, copy) => {
    const item = inv.compileInputs.pack;
    fs.appendFileSync(path.join(copy, item.path), '\n// changed pack\n');
    item.sha256 = sha256(fs.readFileSync(path.join(copy, item.path)));
  }],
  ['changed all runtimes with consistent self hashes', (inv, copy) => {
    for (const [name, bundle] of Object.entries(inv.bundles)) {
      const file = path.join(copy, name, 'assets', bundle.runtime.path);
      fs.appendFileSync(file, '\n// changed runtime\n');
      bundle.runtime.sha256 = sha256(fs.readFileSync(file));
    }
  }],
  ['wrong runtime source path with same bytes', inv => {
    for (const bundle of Object.values(inv.bundles)) bundle.runtime.source += '.unissued';
  }],
]) test('QC provenance/header preservation: ' + label, () => {
  const copy = fs.mkdtempSync('/tmp/opencode/messenger-inventory-qc-');
  fs.cpSync(stage, copy, { recursive: true });
  const inv = JSON.parse(JSON.stringify(inventory)); change(inv, copy);
  fs.writeFileSync(path.join(copy, 'inventory.json'), JSON.stringify(inv));
  const before = fs.readFileSync(path.join(copy, 'controller_bundle.h'));
  const result = generate(copy);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /compiler input closure|Direct source provenance mismatch/);
  assert.deepEqual(fs.readFileSync(path.join(copy, 'controller_bundle.h')), before);
});

// The actual stager is the positive control above. For provenance mutations,
// keep all emitted bytes intact and update the outer provenance hash so that
// rejection must come from admission consistency, not a stale checksum.
const provenance = JSON.parse(fs.readFileSync(path.join(stage, 'dependencies.json')));
for (const [label, change, diagnostic, flags] of [
  ['unknown mode', (p, inv) => { p.mode = 'unknown'; inv.testOnly = false; }, /Unsupported dependency provenance mode/, []],
  ['string test marker', (p, inv) => { inv.testOnly = 'true'; }, /test-only mismatch/],
  ['missing test marker', (p, inv) => { delete inv.testOnly; }, /test-only mismatch/],
  ['numeric test marker', (p, inv) => { inv.testOnly = 1; }, /test-only mismatch/],
  ['candidate fields in pinned mode', (p, inv) => { p.mode = 'pinned'; inv.testOnly = false; }, /mode-specific/],
  ['missing compiler base', p => { delete p.compilerBase; }, /mode-specific/],
  ['wrong production pins', p => { p.productionPins.deal = p.candidatePins.deal; }, /production pins mismatch/],
  ['wrong embedding revision', p => { p.inputs.embedding.revision = p.candidatePins.deal; }, /embedding revision\/lock/],
  ['wrong recorded lock digest', p => { p.inputs.embedding.files['dependencies.lock.json'] = '0'.repeat(64); }, /embedding revision\/lock/],
  ['wrong candidate pins', p => { p.candidatePins.deal = p.productionPins.deal; }, /candidate pins\/manifest/],
  ['wrong candidate manifest', p => { p.candidateManifestSha256 = '0'.repeat(64); }, /candidate pins\/manifest/],
  ['wrong candidate revision', p => { p.inputs.deal.revision = p.productionPins.deal; }, /compiler candidate revision\/cleanliness\/manifest/],
  ['wrong candidate file set', p => { p.inputs.deal.files['unexpected'] = '0'.repeat(64); }, /compiler candidate revision\/cleanliness\/manifest/],
  ['wrong UI file set', p => { p.inputs.ui.files['unexpected'] = '0'.repeat(64); }, /UI revision\/cleanliness\/manifest/],
  ['dirty UI', p => { p.inputs.ui.status = ' M ui/core.deal\n'; }, /UI revision\/cleanliness\/manifest/],
  ['dirty compiler base', p => { p.compilerBase.status = ' M README.md\n'; }, /compiler base revision\/cleanliness\/manifest/],
  ['wrong compiler base file set', p => { p.compilerBase.files['unexpected'] = '0'.repeat(64); }, /compiler base revision\/cleanliness\/manifest/],
  ['wrong compiler base revision', p => { p.compilerBase.revision = p.productionPins.deal; }, /compiler base revision\/cleanliness\/manifest/],
  ['aliased compiler base root', p => { p.compilerBase.path = p.inputs.deal.path; }, /base root must be distinct/],
  ['malformed source record', p => { p.inputs.deal.status = false; }, /Invalid dependency source record/],
  ['malformed recorded digest', p => { p.inputs.embedding.files['unexpected'] = 3; }, /Invalid dependency source digest/],
]) test('mode-specific provenance/header preservation: ' + label, () => {
  const copy = fs.mkdtempSync('/tmp/opencode/embedding-ohos-provenance-negative-');
  try {
    fs.cpSync(stage, copy, { recursive: true });
    const p = plain(provenance), inv = plain(inventory);
    change(p, inv);
    const bytes = JSON.stringify(p);
    fs.writeFileSync(path.join(copy, 'dependencies.json'), bytes);
    inv.provenance['dependencies.json'] = sha256(Buffer.from(bytes));
    fs.writeFileSync(path.join(copy, 'inventory.json'), JSON.stringify(inv));
    const target = path.join(copy, 'controller_bundle.h');
    const before = fs.readFileSync(target);
    const result = generate(copy, flags);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(fs.readFileSync(target), before);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});

test('pinned and candidate provenance shape controls (no pinned compilation or publication)', () => {
  // Shape-only pinned fixture: use the current lock and embedding identity,
  // not a relabeled candidate compiler inventory. The genuine pinned producer
  // still has to admit clean checkouts in a real build.
  const pinned = { mode: 'pinned', productionPins: provenance.productionPins, inputs: {
    embedding: provenance.inputs.embedding,
    deal: { path: '/shape-control/deal', revision: provenance.productionPins.deal, status: '', files: { 'file.txt': '0'.repeat(64) } },
    ui: { path: '/shape-control/ui', revision: provenance.productionPins.ui, status: '', files: { 'file.txt': '1'.repeat(64) } },
  } };
  const check = (p, marker) => spawnSync('python3', ['-c',
    'import sys,json;sys.path.insert(0,sys.argv[1]);from gen_controller_bundle import dependency_sources;p,m=json.load(sys.stdin);dependency_sources(p,m)',
    path.dirname(generator)], { input: JSON.stringify([p, marker]), encoding: 'utf8' });
  for (const [p, marker] of [[provenance, true], [pinned, false]]) {
    const result = check(p, marker);
    assert.equal(result.status, 0, result.stderr);
  }
  for (const [p, marker, diagnostic] of [
    [pinned, 'false', /test-only mismatch/],
    [pinned, null, /test-only mismatch/],
    [pinned, 0, /test-only mismatch/],
    [{ ...pinned, inputs: { ...pinned.inputs, deal: { ...pinned.inputs.deal, status: ' M file.txt\n' } } }, false, /production pin\/cleanliness/],
    [{ ...pinned, inputs: { ...pinned.inputs, ui: { ...pinned.inputs.ui, revision: provenance.candidatePins.ui } } }, false, /production pin\/cleanliness/],
  ]) {
    const result = check(p, marker);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, diagnostic);
  }
});

test('canonical runtime rejects an unsupported invocation ABI re-extracted from emitted bytes before publication', () => {
  const copy = fs.mkdtempSync('/tmp/opencode/messenger-inventory-abi-');
  fs.cpSync(stage, copy, { recursive: true });
  const inv = JSON.parse(JSON.stringify(inventory));
  const resultPath = path.join(copy, 'application/result.json');
  const result = JSON.parse(fs.readFileSync(resultPath));
  const module = result.modules.find(m => m.modulePath === 'application');
  const previous = inv.bundles.application.hosts.embedding;
  const changed = previous.replace('async(string)->@$external/embedding/Artifact', 'unsupported(string)->null');
  assert.notEqual(changed, previous);
  module.js = module.js.replace(previous, changed);
  inv.bundles.application.hosts.embedding = changed;
  const item = inv.bundles.application.modules.find(m => m.modulePath === 'application');
  item.sha256 = sha256(module.js);
  fs.writeFileSync(path.join(copy, 'application/assets', item.path), module.js);
  fs.writeFileSync(resultPath, JSON.stringify(result));
  fs.writeFileSync(path.join(copy, 'inventory.json'), JSON.stringify(inv));
  const before = sha256(fs.readFileSync(path.join(copy, 'controller_bundle.h')));
  assert.notEqual(generate(copy).status, 0);
  assert.equal(sha256(fs.readFileSync(path.join(copy, 'controller_bundle.h'))), before);
});

test('header literals preserve source UTF-16 escapes, delimiter bytes and compiler diagnostics exactly', () => {
  const result = spawnSync('python3', ['-c',
    'import sys;sys.path.insert(0,sys.argv[1]);from gen_controller_bundle import c_string;print(c_string(sys.stdin.read()))',
    path.join(__dirname, '../../tools/ohos')], { input: '😀 \\ud800 \\u0000 " )JS" \\n\r\n\t', encoding: 'utf8' });
  assert.equal(result.status, 0); assert.equal(decode(result.stdout), '😀 \\ud800 \\u0000 " )JS" \\n\r\n\t');
  const config = JSON.parse(constant('compile_assets'));
  assert.deepEqual(config.std, {});
  for (const [name, bundle] of Object.entries(inventory.bundles)) {
    const result = JSON.parse(fs.readFileSync(path.join(stage, name, 'result.json')));
    assert.deepEqual(result.diagnostics.diagnostics, []); assert.equal(result.internalError, null);
    assert.equal(result.modules.length, bundle.modules.length);
  }
});

test('candidate publication requires explicit opt-in and ordinary production packaging rejects it', () => {
  const result = spawnSync('python3', [generator, '--stage', stage], { encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /test-only/);
});
console.log('Retained inventory/header boot stage: ' + stage);
