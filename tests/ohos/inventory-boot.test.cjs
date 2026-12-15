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
const { EXTERNALS, IMPLEMENTATIONS } = require('../../tools/ohos/checked-inputs.cjs');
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
  const context = vm.createContext({__generationRetire: () => {}});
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

test('staged checked inputs preserve the frozen Android fixed declaration identity', () => {
  assert.equal(inventory.checkedInputs.format, 'embedding-ohos-checked-inputs-v1');
  assert.deepEqual(inventory.checkedInputs.application,
    { module: 'experience', source: 'experience.deal', view: 'experience.dealui' });
  const android = fs.readFileSync(path.join(__dirname, '../../android/src/compiler/ExperienceCompiler.kt'), 'utf8');
  const fixed = [...android.matchAll(/externals\.put\(\s*"([^"]+)"\s*,\s*JSONObject\(\)\.put\(\s*"declaration"\s*,\s*"([^"]+)"\s*\)\s*\)/g)]
    .map(match => [match[1], match[2]]);
  assert.deepEqual(Object.entries(inventory.checkedInputs.externals)
    .map(([specifier, item]) => [specifier, item.file]), fixed);
  assert.deepEqual(Object.keys(inventory.checkedInputs.externals).sort(),
    EXTERNALS.map(item => item.specifier).sort());
  for (const item of EXTERNALS) {
    const record = inventory.checkedInputs.externals[item.specifier];
    assert.equal(record.path, 'checked-inputs/' + item.file);
    const staged = fs.readFileSync(path.join(stage, record.path));
    assert.equal(sha256(staged), record.sha256, item.specifier);
    assert.deepEqual(staged, fs.readFileSync(record.source), item.specifier);
  }
  assert.deepEqual(Object.keys(inventory.checkedInputs.implementations).sort(),
    IMPLEMENTATIONS.map(item => item.identity).sort());
  for (const item of IMPLEMENTATIONS) {
    const record = inventory.checkedInputs.implementations[item.identity];
    assert.equal(record.file, item.file);
    assert.equal(record.path, 'checked-inputs/' + item.file);
    assert.equal(record.source, path.join(path.resolve(__dirname, '../..'), item.source));
    const staged = fs.readFileSync(path.join(stage, record.path));
    assert.equal(sha256(staged), record.sha256, item.identity);
    assert.deepEqual(staged, fs.readFileSync(record.source), item.identity);
  }
});

test('native checked-input bundle preserves the exact admitted identity and declaration bytes', () => {
  const checked = JSON.parse(constant('checked_inputs'));
  assert.deepEqual(Object.keys(checked).sort(), ['application', 'externals', 'format', 'implementations']);
  assert.equal(checked.format, inventory.checkedInputs.format);
  assert.deepEqual(checked.application, inventory.checkedInputs.application);
  assert.deepEqual(Object.keys(checked.externals), Object.keys(inventory.checkedInputs.externals).sort());
  for (const [specifier, item] of Object.entries(checked.externals)) {
    const record = inventory.checkedInputs.externals[specifier];
    assert.deepEqual(Object.keys(item).sort(), ['file', 'path', 'sha256', 'sourceText']);
    assert.equal(item.file, record.file);
    assert.equal(item.path, record.path);
    assert.equal(item.sha256, record.sha256);
    const staged = fs.readFileSync(path.join(stage, record.path));
    assert.deepEqual(Buffer.from(item.sourceText, 'utf8'), staged, specifier);
    assert.equal(sha256(Buffer.from(item.sourceText, 'utf8')), record.sha256, specifier);
  }
  assert.deepEqual(Object.keys(checked.implementations),
    Object.keys(inventory.checkedInputs.implementations).sort());
  for (const [identity, item] of Object.entries(checked.implementations)) {
    const record = inventory.checkedInputs.implementations[identity];
    assert.deepEqual(Object.keys(item).sort(), ['file', 'path', 'sha256', 'sourceText']);
    assert.equal(item.file, record.file);
    assert.equal(item.path, record.path);
    assert.equal(item.sha256, record.sha256);
    const staged = fs.readFileSync(path.join(stage, record.path));
    assert.deepEqual(Buffer.from(item.sourceText, 'utf8'), staged, identity);
    assert.equal(sha256(Buffer.from(item.sourceText, 'utf8')), record.sha256, identity);
  }
  // The legacy consumer input shape remains unchanged and contains no checked
  // input, application source or provider declarations.
  assert.deepEqual(Object.keys(JSON.parse(constant('compile_assets'))).sort(),
    ['framework', 'pack', 'runtime', 'std']);
  // The host reads the bundle only through the narrow internal accessor.
  assert.match(native, /napi_create_string_utf8\(env, embedding_native::checked_inputs,/);
  assert.match(native, /\{"getCheckedInputs", nullptr, GetCheckedInputs,/);
  assert.match(fs.readFileSync(path.join(__dirname,
    '../../ohos/embedding/src/main/cpp/types/libjsvmhost/index.d.ts'), 'utf8'),
  /getCheckedInputs\(\): string;/);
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

// The checked-input closure is validated against the independent dependency
// source manifest, not just its self-declared hashes.
for (const [label, change, diagnostic] of [
  ['missing fixed declaration', inv => { delete inv.checkedInputs.externals['embedding/day']; },
    /Incomplete\/unexpected checked external inventory/],
  ['unexpected fixed declaration', inv => {
    inv.checkedInputs.externals['host/extra'] = inv.checkedInputs.externals['embedding/day'];
  }, /Incomplete\/unexpected checked external inventory/],
  ['wrong application identity', inv => { inv.checkedInputs.application.module = 'app'; },
    /Unsupported checked input identity/],
  ['wrong fixed filename', inv => {
    inv.checkedInputs.externals['embedding/day'].file = 'graphics.d.deal';
  }, /Invalid checked external input/],
  ['changed declaration with updated self hash', (inv, copy) => {
    const item = inv.checkedInputs.externals['embedding/day'];
    const file = path.join(copy, item.path);
    fs.appendFileSync(file, '\n// changed declaration\n');
    item.sha256 = sha256(fs.readFileSync(file));
  }, /Direct source provenance mismatch/],
  ['wrong declaration source path with same bytes', inv => {
    inv.checkedInputs.externals['embedding/day'].source =
      inv.checkedInputs.externals['embedding/graphics'].source;
  }, /Direct source provenance mismatch/],
  ['missing fixed implementation', inv => { delete inv.checkedInputs.implementations['embedding.policy']; },
    /Incomplete\/unexpected checked implementation inventory/],
  ['unexpected fixed implementation', inv => {
    inv.checkedInputs.implementations['embedding/extra'] =
      inv.checkedInputs.implementations['embedding.policy'];
  }, /Incomplete\/unexpected checked implementation inventory/],
  ['wrong fixed implementation file', inv => {
    inv.checkedInputs.implementations['embedding.policy'].file = 'embedding/other.deal';
  }, /Invalid checked implementation input/],
  ['changed implementation with updated self hash', (inv, copy) => {
    const item = inv.checkedInputs.implementations['embedding.policy'];
    const file = path.join(copy, item.path);
    fs.appendFileSync(file, '\n// changed implementation\n');
    item.sha256 = sha256(fs.readFileSync(file));
  }, /Direct source provenance mismatch/],
  ['wrong implementation source path with same bytes', inv => {
    inv.checkedInputs.implementations['embedding.policy'].source =
      inv.checkedInputs.externals['embedding/graphics'].source;
  }, /Direct source provenance mismatch/],
]) test('checked input identity/provenance preserves the header: ' + label, () => {
  const copy = fs.mkdtempSync('/tmp/opencode/embedding-checked-inputs-negative-');
  try {
    fs.cpSync(stage, copy, { recursive: true });
    const inv = JSON.parse(JSON.stringify(inventory));
    change(inv, copy);
    fs.writeFileSync(path.join(copy, 'inventory.json'), JSON.stringify(inv));
    const target = path.join(copy, 'controller_bundle.h');
    const before = fs.readFileSync(target);
    const result = generate(copy);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(fs.readFileSync(target), before);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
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

// Production bridge + emitted generation factories + actual ArkTS handler and
// task entry body. Native/SDK scheduling and identity/inference are host doubles.
const { deal: candidateCompiler } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(candidateCompiler, 'arkts/host-loader.cjs'));
const handlerPath = path.join(__dirname, '../../ohos/embedding/src/main/ets/GenerationTransport.ets');
// Load the actual synchronized compiler copy used by the HAR, not a parser
// substitute. This test-only loader never enters the shipped library.
const etsRoot = path.dirname(handlerPath);
const loaded = new Map();
// SDK taskpool double: submission never invokes the callable. Tests explicitly
// run pending jobs and can independently fail submission or worker execution.
const background = [];
let submittingFailure;
let inBackground = false;
const pool = {execute(fn, ...args) {
  if (submittingFailure) throw submittingFailure;
  return new Promise((resolve,reject)=>background.push({fn,args,resolve,reject}));
}};
function runBackground(index=0) {
  const [job]=background.splice(index,1);
  assert.ok(job);
  inBackground=true;
  try { job.resolve(job.fn(...job.args)); }
  catch(error) { job.reject(error); }
  finally { inBackground=false; }
}
function loadEts(file) {
  if (loaded.has(file)) return loaded.get(file).exports;
  assert.ok(file.startsWith(etsRoot + path.sep));
  const mod = {exports:{}}; loaded.set(file,mod);
  let source=fs.readFileSync(file,'utf8');
  if (file.endsWith('/AppendViewNodesTask.ets')) {
    assert.match(source,/^@Concurrent\nexport function appendViewNodesTask\(/m);
    // Host TS erasure does not implement the ArkTS function decorator.
    source=source.replace(/^@Concurrent\n/m,'');
  }
  vm.compileFunction(transpileSource(source,file), ['module','exports','require'])(mod,mod.exports,
    name => name==='@ohos.taskpool' ? {default:pool} : loadEts(path.resolve(path.dirname(file),name + '.ets')));
  return mod.exports;
}
const { GenerationHandler, GenerationTransportFailure } = loadEts(handlerPath);
const tick = () => new Promise(resolve => setImmediate(resolve));

// Load the opt-in checked worker from the repository and the exact compiler
// snapshot selected for that lane. This is test-only wiring; production
// EmbeddingHost does not call the accessor or the checked worker yet.
function loadCheckedWorker(compiler, transpile) {
  const moduleRoot = path.join(__dirname, '../../ohos');
  const modules = new Map();
  function load(relative) {
    const file = path.join(moduleRoot, relative);
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    vm.compileFunction(transpile(fs.readFileSync(file, 'utf8'), file),
      ['require', 'module', 'exports'])(specifier => {
        if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
        if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
        const prefix = './deal-compiler/';
        assert.ok(specifier.startsWith(prefix), specifier);
        return require(path.join(compiler, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
      }, module, module.exports);
    return module.exports;
  }
  return load('checked-worker/CheckedCompileWorkerWire.ets');
}

test('native checked-input accessor compiles the neutral numeric application without admission', t => {
  // The candidate admission snapshot and the opt-in checked worker's exact
  // compiler snapshot are independently selected. Use the explicit checked
  // root when provided; otherwise only run if the candidate compiler still
  // carries the checked worker's resolver contract.
  const checkedCompiler = process.env.DEAL_NATIVE_CHECKED_COMPILER_ROOT || candidateCompiler;
  const checkedTranspile = checkedCompiler === candidateCompiler ? transpileSource
    : require(path.join(checkedCompiler, 'arkts/host-loader.cjs')).transpileSource;
  const resolver = require(path.join(checkedCompiler, 'arkts/src/checker/module-resolver.ets'));
  if (typeof resolver.ClosedModuleResolver !== 'function') {
    t.skip('Set DEAL_NATIVE_CHECKED_COMPILER_ROOT to the exact checked worker compiler snapshot');
    return;
  }
  const checked = JSON.parse(constant('checked_inputs'));
  const assets = JSON.parse(constant('compile_assets'));
  const [app, view] = fs.readFileSync(path.join(__dirname, '../android/TargetTransportChecks.kt'), 'utf8')
    .split('"""').filter((_, index) => index === 1 || index === 3)
    .map(text => text.trim() + '\n');
  const imports = Object.keys(checked.externals);
  const source = imports.map((specifier, index) =>
    `import * as host${index} from "${specifier}";\n`).join('') + app;
  const input = { modules: { experience: source }, sourceFiles: { experience: 'experience.deal' },
    externals: {}, externalSourceFiles: {}, frameworkModules: {},
    importTargets: { 'experience.deal': {} }, entryDeclarationSpecifiers: {}, pack: assets.pack };
  for (const [name, framework] of Object.entries(assets.framework)) {
    const file = `ui/${name}.deal`;
    input.modules['ui.' + name] = framework;
    input.sourceFiles['ui.' + name] = file;
    input.frameworkModules[name] = file;
    input.importTargets[file] = {};
  }
  input.importTargets['ui/reconcile.deal']['./core'] = 'ui/core.deal';
  for (const [specifier, item] of Object.entries(checked.externals)) {
    input.externals[specifier] = item.sourceText;
    input.externalSourceFiles[specifier] = item.file;
    input.importTargets[item.file] = {};
  }
  input.importTargets['experience.deal'] = Object.fromEntries(
    Object.entries(checked.externals).map(([specifier, item]) => [specifier, item.file]));
  const { compileCheckedWorkerRequest } = loadCheckedWorker(checkedCompiler, checkedTranspile);
  const reply = JSON.parse(compileCheckedWorkerRequest(JSON.stringify({
    reqId: 'checked-accessor', deal: source, dealui: view, assets: JSON.stringify(input) })));
  assert.deepEqual(Object.keys(reply), ['reqId', 'resultJson']);
  assert.equal(reply.reqId, 'checked-accessor');
  const result = JSON.parse(reply.resultJson);
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.equal(Object.hasOwn(result, 'accepted'), false);
  assert.equal(Object.hasOwn(result, 'candidateId'), false);
  assert.deepEqual(result.compilerFacts.imports, imports);
  assert.ok(result.artifacts.some(module => module.modulePath === 'experience'
    && module.sourcePath === 'experience.js'));
  assert.match(result.checkpointSchemaJs, /^"use strict";\nmodule\.exports=/);

  const artifacts = [...result.artifacts,
    { sourcePath: 'deal/runtime.js', js: assets.runtime },
    { sourcePath: 'checkpoint-schema.js', js: result.checkpointSchemaJs }];
  const context = vm.createContext({});
  vm.runInContext(constant('sandbox'), context);
  context.factories = {};
  for (const artifact of artifacts) {
    context.factories[artifact.sourcePath] = vm.runInContext(
      '(function(require,module,exports,process,console){\n' + artifact.js + '\n})', context);
  }
  const loaded = context.dealLoad(context.factories, 'experience_entry.js', 'experience.js');
  assert.match(loaded.entry.bridgeSchemaDigest.$f(), /^[0-9a-f]{64}$/);
  const initial = loaded.entry.bridgeInitialState.$f();
  assert.equal(initial.value, 3);
  assert.equal(loaded.entry.checkHandlerCount.$f(), 1);
  const sample = loaded.entry.checkAction_0.$f();
  assert.equal(sample.slot, -1);
  assert.equal(loaded.entry.nextState.$f(initial, sample).value, 1);
});
// Native public async command/pump seam: actual bridge and compiled policy,
// not a stub of refresh or a bootstrap injection.
function catalogueHarness() {
  const nativeCalls = [];
  const h = harness(c => {
    c.__mechanism = (fn,args) => {
      nativeCalls.push(fn);
      return JSON.stringify(fn === 'shutdown' ? {ok:true,value:null} : {ok:false,code:'UNSUPPORTED_MECHANISM',message:fn});
    };
  });
  h.boot();
  const c = h.context;
  let seq = 0;
  async function submit(name, json) {
    const key = 'catalogue-' + (++seq);
    c.__doCall(key,name,json);
    await tick(); c.__bridgeTake(); await tick();
    const response = c.__bridgeResult(key);
    assert.notEqual(response, '', 'public result settled');
    return JSON.parse(response);
  }
  // Execute the actual dynamic ArkTS public adapter with only NAPI doubled.
  const file = path.join(etsRoot,'ApplicationProtocol.ets');
  const mod = {exports:{}};
  vm.compileFunction(transpileSource(fs.readFileSync(file,'utf8'),file),['module','exports','require'])(mod,mod.exports,name => {
    assert.equal(name,'libjsvmhost.so');
    return {default:{async:async (op,json) => JSON.stringify(await submit(op,json)),sync:(op,json) => c.__doInvoke(op,json)}};
  });
  return {h,c,submit,api:new mod.exports.ApplicationProtocol(),nativeCalls};
}
const frozenConfig = {target:'screen', clockIntervalMs:1000, clockToleranceMs:1500};
const contract = {module:'host/example', description:'Read labels', version:1, functions:[{
  name:'readLabels',description:'Read labels',parameters:[{name:'query',type:wire('string')}],
  result:{...wire('array'),element:wire('string')}
}]};
test('typed local catalogue publication and refresh leave grants explicit, ordered and isolated', async () => {
  const {h,c,api,nativeCalls} = catalogueHarness();
  assert.deepEqual(await api.refresh(),[]);
  assert.throws(() => api.grant(contract.module), {code:'INVALID_ARGUMENT'});
  const second = {...plain(contract),module:'host/other',description:'Other labels'};
  const input = [plain(contract),second];
  const publication = api.publishCatalogue(input);
  input[0].description = 'caller changed';
  await publication;
  const expected = [contract,second];
  assert.equal(c.publicProtocol.permissionIdentity(),'');
  assert.equal(c.publicProtocol.permitted(contract.module),null);
  const returned = await api.refresh();
  assert.deepEqual(returned,expected);
  returned[0].description = 'changed result';
  assert.deepEqual(await api.refresh(),expected);
  api.grant(contract.module);
  const epoch = c.publicProtocol.permitted(contract.module);
  assert.equal(typeof epoch,'string');
  await api.publishCatalogue(expected);
  assert.equal(c.publicProtocol.permitted(contract.module),epoch);
  api.revoke(contract.module);
  assert.equal(c.publicProtocol.permitted(contract.module),null);
  api.grant(contract.module);
  assert.notEqual(c.publicProtocol.permitted(contract.module),epoch);
  assert.deepEqual(nativeCalls,[]);
  await api.publishCatalogue([]);
  assert.deepEqual(await api.refresh(),[]);
  assert.throws(() => api.grant(contract.module),{code:'INVALID_ARGUMENT'});
  const stopping = h.call('shutdown'); await tick(); c.__bridgeTake(); await stopping;
  await assert.rejects(api.publishCatalogue(expected),{code:'STOPPED'});
  await assert.rejects(api.refresh(),{code:'STOPPED'});
  assert.deepEqual(nativeCalls,['shutdown']);
});

test('invalid entire local catalogue is refused without replacing the accepted snapshot or epochs', async () => {
  const {c,api,submit,nativeCalls} = catalogueHarness();
  await api.publishCatalogue([contract]); api.grant(contract.module);
  const epoch = c.publicProtocol.permissionIdentity();
  const invalid = [
    c => c.module='example', c => c.version=2, c => c.description='', c => c.description='x'.repeat(513),
    c => c.description='\ud800', c => c.functions=[], c => c.functions[0].name='return',
    c => c.functions[0].name='x-y', c => c.functions[0].description=null,
    c => c.functions.push(plain(c.functions[0])),
    c => c.functions[0].parameters.push(plain(c.functions[0].parameters[0])),
    c => c.functions[0].result.element=null, c => c.functions[0].result.maximum=8193,
    c => c.functions[0].result.minimumNumber=101, c => c.functions[0].result.maximum=1.5,
    c => c.functions[0].result.element.kind='map', c => c.functions[0].result.element.extra=1,
    c => delete c.functions[0].result.element.maximum,
    c => c.functions[0].result.element.fields=[{name:'x',type:wire('number'),optional:false}],
    c => { let t=wire('string'); for(let i=0;i<9;i++)t={...wire('array'),element:t}; c.functions[0].result=t; },
    c => { c.functions=Array.from({length:32},(_,i)=>({...plain(c.functions[0]),name:'f'+i,description:'x'.repeat(512)})); }
  ];
  for (const change of invalid) {
    const bad = {...plain(contract),module:'host/invalid'}; change(bad);
    await assert.rejects(api.publishCatalogue([contract,bad]),{code:'INVALID_ARGUMENT'});
    assert.deepEqual(await api.refresh(),[contract]);
    assert.equal(c.publicProtocol.permissionIdentity(),epoch);
  }
  const encoded=JSON.stringify([contract]);
  for (const text of [encoded.replace('"version":1','"version":1,"version":1'), encoded+' trailing', '[null]', '{"functions":[]}', encoded.replace('"maximum":100','"maximum":1e400'), ' '.repeat(32769)]) {
    assert.equal((await submit('publishCatalogue',text)).code,'INVALID_ARGUMENT');
  }
  await assert.rejects(api.publishCatalogue([contract,contract]),{code:'INVALID_ARGUMENT'});
  await assert.rejects(api.publishCatalogue(Array.from({length:33},(_,i)=>({...contract,module:'host/m'+i}))),{code:'INVALID_ARGUMENT'});
  assert.deepEqual(await api.refresh(),[contract]); assert.equal(c.publicProtocol.permissionIdentity(),epoch);
  assert.deepEqual(nativeCalls,[]);
});

function generationHarness(injectedContracts = true, probe = null) {
  const calls = [], events = [], replies = [], results = [];
  const h = harness(c => {
    const init = c.protocolInitialize;
    c.protocolInitialize = (f, e, input) => init(f,e,{...input,contracts:injectedContracts ? [contract] : input.contracts});
    if (probe) {
      // Test-only entry driver, using the actual graph, ABI and scoped bridge.
      // The real writer cannot reach append until describe/check are available.
      const create = c.createOhosGeneration;
      c.createOhosGeneration = (factories, entry, ...args) => {
        const scoped = {...factories, 'append-probe.js':probe.factory(c)};
        scoped[entry] = (require,module,exports,process,console) => {
          factories[entry](require,module,exports,process,console);
          module.exports = {...module.exports, generate:{$f:async input => {
            const syntax = require('./append-probe');
            const value = await syntax.append.$f(probe.inputs.get(input.intent));
            probe.values.push(value);
            throw {code:'PROBE_COMPLETE',message:'Isolated mechanism only'};
          }}};
        };
        return create(scoped,entry,...args);
      };
    }
    c.__mechanism = (fn,args) => JSON.stringify({ok:false,code:'UNSUPPORTED_MECHANISM',message:fn});
  });
  h.boot();
  const c = h.context;
  c.__generationRetire = owner => events.push({kind:"retire",owner});
  let issued = 0;
  const handler = new GenerationHandler({dispatch(request) {
    return new Promise((resolve,reject) => calls.push({request,resolve,reject}));
  }}, () => 'opaque-test-' + (++issued), (owner,ticket,json) => {
    replies.push({owner,ticket,json}); return true;
  });
  const invoke = (name,args) => JSON.parse(c.__doInvoke(name,JSON.stringify(args)));
  function request(text, settings=frozenConfig) {
    const ctx = invoke('snapshot',[schema,JSON.stringify({text})]).value;
    const ref = invoke('request',['Title '+text,'Draw '+text,ctx.id,settings]);
    assert.equal(ref.ok,true,JSON.stringify(ref)); return ref.value.id;
  }
  function generate(id) {
    const promise = h.call('generate',[id]);
    const settled = promise.then(value => ({value}), error => ({code:error.code||error.name,message:error.message}));
    results.push(settled); return settled;
  }
  async function pump({deliver=true, runTasks=true}={}) {
    await tick(); c.__bridgeTake(); await tick();
    for (;;) {
      const event = c.__generationTake(); if (event===null) break;
      events.push(plain(event));
      if(event.kind==='dispatch') handler.handle(event.owner,event.ticket,event.json);
    }
    if (runTasks) while (background.length) runBackground();
    await tick();
    if(deliver) for(const reply of replies.splice(0)) c.__generationDeliver(reply.owner,reply.ticket,reply.json);
    await tick();
  }
  async function until(count) {
    for(let i=0;i<16 && calls.length<count;i++) await pump();
    assert.equal(calls.length,count);
  }
  const whole = {content:'{"classification":"whole","reason":"Explicit drawing"}',finish:'stop',refusal:''};
  return {h,c,calls,events,replies,results,request,generate,pump,until,whole,invoke,handler};
}

test('consumed Request (injected nonempty catalogue downstream control) reaches compiled classification then a genuine zero-check refusal', async () => {
  const g = generationHarness();
  const id = g.request('blue 😀');
  // Refresh after issuance cannot replace the frozen catalogue.
  const refreshed = g.h.call('refresh'); await g.pump(); await refreshed;
  const result = g.generate(id); await g.until(1);
  const first = g.calls[0].request;
  assert.deepEqual(Object.keys(first).sort(), ['operation','stage','ask','input','previous','diagnostics','maxTokens','thinking','questions'].sort());
  assert.equal(first.stage,'classification'); assert.equal(first.ask,1); assert.equal(first.maxTokens,6000);
  assert.equal(first.thinking,false); assert.equal(first.previous,''); assert.equal(first.diagnostics,''); assert.equal(first.questions,'');
  assert.match(first.input,/FROZEN TARGET\nscreen/); assert.match(first.input,/Draw blue 😀/);
  assert.ok(first.input.includes(JSON.stringify({text:'blue 😀'})));
  assert.ok(first.input.includes(JSON.stringify([contract])));
  assert.ok(first.input.includes('// host/example\nexport function readLabels(arg0: string): Promise<string[]>;'));
  g.calls[0].resolve(g.whole); await g.until(2);
  const next = g.calls[1].request; assert.equal(next.stage,'surface-whole'); assert.equal(next.maxTokens,14000);
  assert.equal(next.ask,1); assert.notEqual(next.operation,first.operation); assert.equal(next.thinking,false);
  g.calls[1].resolve({content:'',finish:'stop',refusal:'Local refusal'});
  await g.pump(); await g.pump();
  assert.deepEqual(await result,{code:'CANDIDATE_REJECTED',message:'Whole Surface refused: Local refusal'});
  assert.equal(g.calls.length,2); assert.equal(g.events.filter(e=>e.kind==='retire').length,1);
  assert.deepEqual(plain(g.h.call('saved')),[]);
  assert.equal((await g.generate(id)).code,'INVALID_ARGUMENT');
});

test('published catalogue reaches real compiled generation from frozen requests, not later publications', async () => {
  const g = generationHarness(false);
  const before = g.request('before publication');
  const publish = async (contracts) => {
    g.c.__doCall('publish','publishCatalogue',JSON.stringify(contracts));
    assert.deepEqual(JSON.parse(g.c.__bridgeResult('publish')),{ok:true,value:null});
  };
  const other = {...plain(contract),module:'host/other',description:'Other catalogue',functions:[{
    name:'readOther',description:'Read synthetic metadata',parameters:[{name:'from',type:wire('string')}],
    result:{...wire('array'),element:{...wire('array'),element:wire('number')}}
  }]};
  await publish([contract,other]);
  const first = g.request('first publication');
  await publish([other]);
  const second = g.request('second publication');
  await publish([]);
  assert.equal(g.c.publicProtocol.permissionIdentity(),'');
  const results = [g.generate(before),g.generate(first),g.generate(second)];
  await g.until(3);
  for (const [i, contracts] of [[],[contract,other],[other]].entries()) {
    const prompt=g.calls[i].request.input;
    assert.ok(prompt.includes('FROZEN CONTRACTS (data)\n'+JSON.stringify(contracts)+'\nCOMPILER PROVIDER DECLARATIONS\n'));
    assert.equal(prompt.includes('export function readLabels(arg0: string): Promise<string[]>;'),i===1);
    assert.equal(prompt.includes('export function readOther(arg0: string): Promise<number[][]>;'),i!==0);
  }
  for (const id of [before,first,second]) assert.equal(g.invoke('cancel',[id]).ok,true);
  for (const result of results) assert.equal((await result).code,'CANCELLED');
  for (const call of g.calls) call.resolve(g.whole);
  await g.pump(); await g.pump();
  assert.equal(g.calls.length,3); assert.deepEqual(plain(g.h.call('saved')),[]);
});

test('independent owners settle in reverse, preserve facts and classify operational failure without retry', async () => {
  const g = generationHarness(); const a=g.generate(g.request('alpha')), b=g.generate(g.request('beta'));
  await g.until(2);
  assert.match(g.calls[0].request.input,/Draw alpha/); assert.match(g.calls[1].request.input,/Draw beta/);
  g.calls[1].resolve(g.whole); await g.until(3);
  assert.match(g.calls[2].request.input,/Draw beta/); assert.doesNotMatch(g.calls[2].request.input,/Draw alpha/);
  g.calls[2].resolve({content:'',finish:'stop',refusal:''}); await g.pump(); await g.pump();
  assert.deepEqual(await b,{code:'CANDIDATE_REJECTED',message:'Whole Surface returned empty text (finish=stop)'});
  g.calls[0].reject(new GenerationTransportFailure('AUTHENTICATION','Local classified failure'));
  await g.pump(); await g.pump();
  assert.deepEqual(await a,{code:'AUTHENTICATION',message:'Local classified failure'});
  assert.equal(g.calls.length,3); assert.equal(g.events.filter(e=>e.kind==='retire').length,2);
});

test('canonical cancellation before start, during dispatch, and with a queued reply retires owner', async () => {
  for (const phase of ['before-consume','before-start','outstanding','queued']) {
    const g=generationHarness(); const id=g.request(phase);
    if(phase==='before-consume') g.h.call('cancel',[id]);
    const result=g.generate(id);
    if(phase==='before-start') g.h.call('cancel',[id]);
    if(phase==='queued'||phase==='outstanding') {
      await g.until(1);
      if(phase==='queued') { g.calls[0].resolve(g.whole); await tick(); assert.equal(g.replies.length,1); }
      g.h.call('cancel',[id]);
    }
    await g.pump(); await g.pump();
    assert.equal((await result).code,'CANCELLED',phase);
    if(phase==='outstanding') g.calls[0].resolve(g.whole);
    await g.pump(); await g.pump();
    assert.equal(g.calls.length,phase==='queued'||phase==='outstanding'?1:0,phase);
    assert.equal(g.c.__generationTake(),null);
  }
});

test('generation config rejects overrides and invalid clocks before issuance; card target skips classification', async () => {
  const g=generationHarness();
  const ctx=g.h.call('snapshot',[schema,'{"text":"card"}']);
  for(const cfg of [{...frozenConfig,intent:'override'}, {...frozenConfig,clockIntervalMs:0}, {...frozenConfig,clockToleranceMs:1}]) {
    assert.equal(g.invoke('request',['Title','Draw card',ctx.id,cfg]).code,'INVALID_ARGUMENT');
  }
  const id=g.request('card',{...frozenConfig,target:'card'}); const r=g.generate(id); await g.until(1);
  assert.notEqual(g.calls[0].request.stage,'classification');
  g.calls[0].reject(new GenerationTransportFailure('TRANSPORT_FAILED','No model')); await g.pump(); await g.pump();
  assert.equal((await r).code,'TRANSPORT_FAILED');
});

test('nonempty writer draft stops explicitly at unimplemented fragment mechanism without another ask', async () => {
  const g=generationHarness(); const result=g.generate(g.request('draft'));
  await g.until(1); g.calls[0].resolve(g.whole); await g.until(2);
  g.calls[1].resolve({content:'<classes></classes><fields></fields><functions></functions><view>export view V(state: app.AppState): View { ui.Column() {} }</view>',finish:'stop',refusal:''});
  await g.pump(); await g.pump();
  assert.deepEqual(await result,{code:'UNSUPPORTED_MECHANISM',message:'embedding/fragment-syntax/describe is not implemented for OHOS generation'});
  assert.equal(g.calls.length,2);
});

test('actual ArkTS transport handler validates requests and responses, preserves explicit errors and refuses wrong module', async () => {
  const replies=[]; let count=0; let response={content:'yes',finish:'stop',refusal:''};
  const handler=new GenerationHandler({async dispatch(request){count++;return response;}},()=> 'issued', (owner,ticket,json)=>{replies.push({owner,ticket,...JSON.parse(json)});return false;});
  const request={operation:'operation',stage:'test',ask:1,input:'prompt',previous:'draft',diagnostics:'feedback',maxTokens:100,thinking:true,questions:'questions'};
  const op={owner:'g1',ticket:'1',module:'embedding/inference',function:'dispatch',args:[request]};
  await handler.handle('g1','1',JSON.stringify(op)); assert.equal(count,1); assert.deepEqual(replies.pop(),{owner:'g1',ticket:'1',ok:true,value:response});
  for(const override of [{ask:0},{maxTokens:1.5},{thinking:'true'},{extra:true},{previous:null}]) {
    await handler.handle('g1','1',JSON.stringify({...op,args:[{...request,...override}]}));
    assert.equal(replies.pop().error.code,'BAD_REQUEST');
  }
  await handler.handle('g1','1',JSON.stringify({...op,module:'embedding'})); assert.equal(replies.pop().error.code,'UNSUPPORTED_MECHANISM'); assert.equal(count,1);
  response={content:'yes',finish:42,refusal:''}; await handler.handle('g1','1',JSON.stringify(op)); assert.equal(replies.pop().error.code,'BAD_RESPONSE'); assert.equal(count,2);
});

test('canonical control retires extracted ticket synchronously before cancel acknowledgment', async () => {
  const g=generationHarness(); const id=g.request('queued-ticket'); const result=g.generate(id);
  await tick(); g.c.__bridgeTake(); await tick();
  assert.equal(g.c.__generationTake().kind,'start');
  const event=g.c.__generationTake(); assert.equal(event.kind,'dispatch');
  const cancelled=g.invoke('cancel',[id]); assert.equal(cancelled.ok,true);
  assert.deepEqual(g.events.filter(e=>e.kind==='retire').map(e=>e.owner),[event.owner]);
  assert.equal((await result).code,'CANCELLED'); assert.equal(g.c.__generationTake(),null);
});

test('actual handler rejects extra/inherited response fields, correlates malformed JSON and classifies identity failure', async () => {
  const replies=[]; let value={content:'',finish:'stop',refusal:'',extra:true};
  const handler=new GenerationHandler({async dispatch(){return value;}},()=>{throw Error('identity unavailable');},(owner,ticket,json)=>{replies.push({owner,ticket,...JSON.parse(json)});return true;});
  const op={owner:'g1',ticket:'1',module:'embedding/inference',function:'dispatch',args:[{operation:'o',stage:'s',ask:1,input:'',previous:'',diagnostics:'',maxTokens:1,thinking:false,questions:''}]};
  const handle=json=>handler.handle('g1','1',json);
  await handle(JSON.stringify(op)); assert.equal(replies.pop().error.code,'BAD_RESPONSE');
  value=Object.assign(Object.create({content:''}),{finish:'stop',refusal:'',extra:true});
  await handle(JSON.stringify(op)); assert.equal(replies.pop().error.code,'BAD_RESPONSE');
  await handle('{'); assert.deepEqual(replies.pop(),{owner:'g1',ticket:'1',ok:false,error:{code:'BAD_REQUEST',message:'Generation mechanism failed'}});
  await handle(JSON.stringify({...op,owner:'wrong'})); assert.equal(replies.pop().error.code,'BAD_REQUEST');
  await handle(JSON.stringify({...op,module:'embedding/construction-identity',function:'issue',args:[]})); assert.equal(replies.pop().error.code,'HOST_FAILED');
  value={get content(){throw Error('unreadable');},finish:'stop',refusal:''};
  await handle(JSON.stringify(op)); assert.equal(replies.pop().error.code,'BAD_RESPONSE');
});

 test('production empty catalogue reaches classification with no disclosed providers', async () => {
  const g=generationHarness(false); const result=g.generate(g.request('empty catalogue'));
  await g.until(1); assert.match(g.calls[0].request.input,/FROZEN CONTRACTS \(data\)\n\[\]\nCOMPILER PROVIDER DECLARATIONS\n/);
  g.calls[0].resolve(g.whole); await g.until(2); g.calls[1].resolve({content:'',finish:'stop',refusal:''});
  await g.pump(); await g.pump(); assert.equal((await result).code,'CANDIDATE_REJECTED');
});

// Compile only an isolated invocation fixture against the real declaration;
// production generation is tested separately above, with describe still absent.
const fragmentModule = 'embedding/fragment-syntax';
const {compileBundle} = require('../../tools/ohos/native-packaging.cjs');
const probeStage = fs.mkdtempSync('/tmp/opencode/embedding-append-probe-');
fs.mkdirSync(path.join(probeStage,'project/src'),{recursive:true});
fs.copyFileSync(path.join(__dirname,'../../core/host/fragment-syntax.d.deal'),path.join(probeStage,'project/src/fragment-syntax.d.deal'));
fs.writeFileSync(path.join(probeStage,'project/deal.json'),JSON.stringify({languageVersion:'1.6',backend:'js',moduleRoots:['src'],externals:{[fragmentModule]:{declaration:'src/fragment-syntax.d.deal'}}}));
fs.writeFileSync(path.join(probeStage,'project/src/append-probe.deal'), 'import * as syntax from "embedding/fragment-syntax";\nexport async function append(input: string): Promise<string> { return await syntax.appendViewNodes(input); }\nexport function main(): void { return; }\n');
const probeBundle = compileBundle(path.join(probeStage,'project'),'append-probe',probeStage);
assert.equal(probeBundle.hosts[fragmentModule], inventory.bundles.generation.hosts[fragmentModule]);
const probeSource = fs.readFileSync(path.join(probeStage,'append-probe/assets/append-probe.js'),'utf8');
function appendProbe() {
  return {values:[], inputs:new Map(), factory:c=>vm.runInContext('(function(require,module,exports,process,console){\n'+probeSource+'\n})',c)};
}
const ordinary = '// 😀 preserved\r\nimport * as ui from "./platform.dealui-pack";\r\n// @ui-root\r\nexport view Main(): View { ui.Column() {ui.Text(text: "} 😀")} }\r\n// trailing comment }';
const delegated = '// 😀 preserved\r\nimport * as widgets from "./platform.dealui-pack";\r\nexport view Panel(): View { widgets.Column() {} }\r\n// @ui-root\r\nexport view Main(): View { Panel() }\r\n// after';
const nodes = 'ui.Text(text: "Missing generic need")\n';
const carrier = (source, nodes) => JSON.stringify({source,nodes});
function appendOwner(g, probe, name, input) {
  probe.inputs.set('Draw '+name,input);
  const id=g.request(name);
  return {id,result:g.generate(id)};
}
function appendEvents(g) {
  return g.events.filter(e=>e.kind==='dispatch' && JSON.parse(e.json).module===fragmentModule);
}
async function appendQueued(g,count,runTasks=true) {
  for(let i=0;i<16 && appendEvents(g).length<count;i++) {
    await g.pump({deliver:false,runTasks});
    if (appendEvents(g).length<count) {
      for(const reply of g.replies.splice(0)) g.c.__generationDeliver(reply.owner,reply.ticket,reply.json);
    }
  }
  assert.equal(appendEvents(g).length,count);
}
function javaAppend(inputs) {
  const cp=process.env.DEAL_APPEND_JVM_CLASSPATH;
  assert.ok(cp,'Set external pinned JVM oracle classpath');
  const result=spawnSync('java',['-cp',cp,'FragmentMechanisms','serve'],{encoding:'utf8',timeout:30000,
    input:inputs.map(input=>JSON.stringify({function:'appendViewNodes',input})).join('\n')+'\n'});
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trimEnd().split('\n').map(JSON.parse);
}

test('append mechanism: actual scoped bridge, emitted ABI and parser preserve ordinary/delegated and UTF-16 source units', async () => {
  const inputs=[carrier(ordinary,nodes),carrier(delegated,'widgets.Text(text: "Missing")\n'),
    carrier(ordinary+' é 𐐷 \ud800\u0000', '/* 😀 } */ '+nodes),carrier(ordinary,'')];
  const oracle=javaAppend(inputs);
  assert.ok(oracle.every(r=>r.ok));
  const probe=appendProbe(),g=generationHarness(false,probe);
  const owners=inputs.map((input,i)=>appendOwner(g,probe,'append-'+i,input));
  await appendQueued(g,inputs.length);
  const events=appendEvents(g);
  assert.deepEqual(events.map(e=>JSON.parse(e.json).args),inputs.map(input=>[input]));
  assert.ok(events.every(e=>JSON.parse(e.json).function==='appendViewNodes' && e.ticket==='2'));
  assert.equal(new Set(events.map(e=>e.owner)).size,inputs.length);
  const replies=g.replies.splice(0);
  assert.equal(replies.length,inputs.length);
  for(const reply of replies.reverse()) {
    const index=events.findIndex(e=>e.owner===reply.owner && e.ticket===reply.ticket);
    assert.ok(index>=0); assert.deepEqual(JSON.parse(reply.json),oracle[index]);
    g.c.__generationDeliver(reply.owner,reply.ticket,reply.json);
    g.c.__generationDeliver(reply.owner,reply.ticket,reply.json);
  }
  await tick(); await g.pump();
  assert.deepEqual(probe.values,oracle.map(r=>r.value).reverse());
  for(const owner of owners) assert.equal((await owner.result).code,'PROBE_COMPLETE');
  assert.equal(g.calls.length,0);
  assert.deepEqual(plain(g.h.call('saved')),[]);
});

test('append mechanism: source failures remain classified and invalid transport never authorizes repair', async () => {
  const badSource=[carrier('export view Main(): View {}',nodes),carrier(ordinary+'\n/*',nodes),
    carrier(ordinary,'ui.Text(\n'),carrier('// @ui-root\nexport view Main(): View { Panel() }',nodes)];
  assert.ok(javaAppend(badSource).every(r=>!r.ok));
  const invalid=['{','null','[]','{"source":"","nodes":null}','{"source":"","nodes":"","extra":""}',
    '{"source":"","source":"","nodes":""}','{"source":"","\\u0073ource":"","nodes":""}','{"source":"","nodes":{}}'];
  const probe=appendProbe(),g=generationHarness(false,probe);
  const inputs=[...badSource,...invalid];
  // The portable capability transport admits eight pending calls. Run small
  // batches without bypassing that bound or changing the owner ledger.
  for(let start=0;start<inputs.length;start+=4) {
    const batch=inputs.slice(start,start+4);
    const owners=batch.map((input,i)=>appendOwner(g,probe,'invalid-'+(start+i),input));
    await appendQueued(g,start+batch.length); await g.pump(); await g.pump();
    for(let i=0;i<owners.length;i++) assert.equal((await owners[i].result).code,start+i<badSource.length?'FRAGMENT_SYNTAX':'BAD_REQUEST');
  }
  assert.deepEqual(probe.values,[]); assert.equal(g.calls.length,0);
});

test('append mechanism: retired queued reply and wrong ticket cannot settle another owner', async () => {
  const probe=appendProbe(),g=generationHarness(false,probe);
  const a=appendOwner(g,probe,'cancelled',carrier(ordinary,nodes));
  const b=appendOwner(g,probe,'live',carrier(delegated,'widgets.Text(text: "Missing")\n'));
  await appendQueued(g,2);
  const [first,second]=g.replies.splice(0);
  assert.equal(g.invoke('cancel',[a.id]).ok,true);
  assert.equal((await a.result).code,'CANCELLED');
  g.c.__generationDeliver(first.owner,first.ticket,first.json);
  g.c.__generationDeliver(second.owner,'999',first.json);
  await tick(); assert.deepEqual(probe.values,[]);
  g.c.__generationDeliver(second.owner,second.ticket,second.json);
  await tick(); await g.pump(); assert.equal((await b.result).code,'PROBE_COMPLETE');
  assert.deepEqual(probe.values,[JSON.parse(second.json).value]);
  assert.equal(g.calls.length,0);
});

test('append mechanism: handler rejects invalid arity, wrong origin/module, oversized input and internal parser failures', async () => {
  const replies=[];
  const handler=new GenerationHandler({async dispatch(){throw Error('Unexpected inference');}},()=> 'issued',
    (owner,ticket,json)=>{replies.push({owner,ticket,...JSON.parse(json)});return false;});
  const op={owner:'g1',ticket:'2',module:fragmentModule,function:'appendViewNodes',args:[carrier(ordinary,nodes)]};
  for(const [override,code] of [[{args:[]},'BAD_REQUEST'],[{args:[null]},'BAD_REQUEST'],[{args:[{},'']},'BAD_REQUEST'],
    [{owner:'g2'},'BAD_REQUEST'],[{ticket:'3'},'BAD_REQUEST'],[{module:'embedding'},'UNSUPPORTED_MECHANISM'],
    [{function:'describe'},'UNSUPPORTED_MECHANISM'],[{args:['x'.repeat(512*1024)]},'LIMIT']]) {
    await handler.handle('g1','2',JSON.stringify({...op,...override}));
    const reply=replies.pop();assert.equal(reply.owner,'g1');assert.equal(reply.ticket,'2');assert.equal(reply.error.code,code);
  }
  const {FragmentRegions}=loadEts(path.join(etsRoot,'syntax/FragmentRegions.ets'));
  const append=FragmentRegions.appendViewNodes;
  try {
    FragmentRegions.appendViewNodes=()=>{throw Error('Unexpected internal error');};
    const pending=handler.handle('g1','2',JSON.stringify(op));
    assert.equal(background.length,1); assert.deepEqual(replies,[]);
    runBackground(); await pending; assert.equal(replies.pop().error.code,'HOST_FAILED');
  } finally {FragmentRegions.appendViewNodes=append;}
});

test('append mechanism: non-string successful native completion is rejected, never null success', async () => {
  const probe=appendProbe(),g=generationHarness(false,probe);
  const a=appendOwner(g,probe,'bad-reply',carrier(ordinary,nodes));
  await appendQueued(g,1); const reply=g.replies.pop();
  g.c.__generationDeliver(reply.owner,reply.ticket,JSON.stringify({ok:true,value:null}));
  await tick();await g.pump();assert.equal((await a.result).code,'BAD_RESPONSE');
  assert.deepEqual(probe.values,[]);
});

test('append background: no inline parse, pending cancellation and reverse task completion', async () => {
  const {FragmentRegions}=loadEts(path.join(etsRoot,'syntax/FragmentRegions.ets'));
  const append=FragmentRegions.appendViewNodes;
  const parses=[];
  try {
    FragmentRegions.appendViewNodes=(source,nodes)=>{
      assert.equal(inBackground,true,'Parser ran on caller lane');
      parses.push(source);
      return append(source,nodes);
    };
    const probe=appendProbe(),g=generationHarness(false,probe);
    const a=appendOwner(g,probe,'pending-cancel',carrier(ordinary,nodes));
    const b=appendOwner(g,probe,'pending-live',carrier(delegated,'widgets.Text(text: "Missing")\n'));
    await appendQueued(g,2,false);
    assert.equal(background.length,2);
    assert.deepEqual(parses,[]); assert.deepEqual(g.replies,[]);
    assert.equal(g.invoke('cancel',[a.id]).ok,true);
    assert.equal((await a.result).code,'CANCELLED');
    // Finish the live owner first, while the cancelled task remains pending.
    runBackground(1); await tick();
    const live=g.replies.pop(); assert.ok(live); assert.equal(live.owner,appendEvents(g)[1].owner);
    g.c.__generationDeliver(live.owner,live.ticket,live.json);
    await g.pump({runTasks:false}); assert.equal((await b.result).code,'PROBE_COMPLETE');
    runBackground(); await tick();
    const late=g.replies.pop(); assert.ok(late); assert.equal(late.owner,appendEvents(g)[0].owner);
    g.c.__generationDeliver(late.owner,late.ticket,late.json);
    await tick(); assert.deepEqual(probe.values,[JSON.parse(live.json).value]);
    assert.deepEqual(parses,[delegated,ordinary]); assert.equal(background.length,0);
  } finally { FragmentRegions.appendViewNodes=append; while(background.length) runBackground(); }
});

test('append background: bounded physical backlog, submission/rejection and result validation release capacity', async () => {
  const replies=[];
  const handler=new GenerationHandler({async dispatch(){throw Error('Unexpected inference');}},()=> 'issued',
    (owner,ticket,json)=>{replies.push({owner,ticket,...JSON.parse(json)});return false;});
  const handle=(ticket)=>handler.handle('g1',ticket,JSON.stringify({owner:'g1',ticket,module:fragmentModule,
    function:'appendViewNodes',args:[carrier(ordinary,nodes)]}));
  try {
    const pending=Array.from({length:8},(_,i)=>handle(String(i+1)));
    assert.equal(background.length,8); assert.deepEqual(replies,[]);
    await handle('9'); assert.equal(replies.pop().error.code,'LIMIT'); assert.equal(background.length,8);
    // A rejected worker frees one physical slot; retirement of native owners
    // (deliver returns false) cannot by itself make more slots available.
    background.shift().reject(Error('Worker unavailable')); await pending[0];
    assert.equal(replies.pop().error.code,'HOST_FAILED');
    submittingFailure=Error('Serialization failed'); await handle('10');
    assert.equal(replies.pop().error.code,'HOST_FAILED'); submittingFailure=undefined;
    const malformed=handle('11'); assert.equal(background.length,8);
    background.pop().resolve(['OK',null]); await malformed;
    assert.equal(replies.pop().error.code,'BAD_RESPONSE');
    const next=handle('12'); assert.equal(background.length,8);
    runBackground(7); await next; assert.equal(replies.pop().ok,true);
    while(background.length) runBackground(); await Promise.all(pending);
    assert.equal(replies.length,7); assert.ok(replies.every(r=>r.ok));
  } finally { submittingFailure=undefined; while(background.length) runBackground(); }
});
