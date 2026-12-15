'use strict';
// Bounded host input construction: consume the exact packaged checked-input
// accessor bytes plus the supplied experience source, then compile through the
// existing checked worker and compare the genuine artifacts with the JVM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EXTERNALS, IMPLEMENTATIONS } = require('../../../tools/ohos/checked-inputs.cjs');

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

// Decode the actual C++ string literals so the helper receives the exact bytes
// returned by getCheckedInputs()/getCompileAssets(), not a test reconstruction.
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
// The passive getCompileAssets() accessor appends the runtime host-declaration
// map to the packaged four-field constant. An ordinary capability-free compile
// registers none, so its exact accessor output is this five-field document.
const compileAssetsText = packagedCompileAssetsText.slice(0, -1) + ',"hostDecls":{}}';
const checkedInputs = JSON.parse(checkedInputsText);
const compileAssets = JSON.parse(compileAssetsText);

assert.equal(checkedInputs.format, 'embedding-ohos-checked-inputs-v1');
assert.deepEqual(checkedInputs.application,
  { module: 'experience', source: 'experience.deal', view: 'experience.dealui' });
assert.deepEqual(Object.keys(checkedInputs).sort(), ['application', 'externals', 'format', 'implementations']);
assert.deepEqual(Object.keys(JSON.parse(packagedCompileAssetsText)).sort(),
  ['framework', 'pack', 'runtime', 'std']);
assert.deepEqual(Object.keys(compileAssets).sort(),
  ['framework', 'hostDecls', 'pack', 'runtime', 'std']);
assert.deepEqual(compileAssets.hostDecls, {});
// Confirm the passive accessor really appends hostDecls to the packaged constant.
const native = read(path.join(root, 'ohos/embedding/src/main/cpp/jsvmhost.cpp'));
assert.match(native, /std::string out = embedding_native::compile_assets;/);
assert.match(native, /out\.pop_back\(\);/);
assert.match(native, /out \+= ",\\"hostDecls\\":\{";/);
// The accessor bytes are the admitted source bytes, not a second copy.
assert.equal(compileAssets.runtime, read(path.join(deal, 'deal/runtime.js')));
assert.equal(compileAssets.pack, read(path.join(root, 'ui/platform.dealui-pack')));
for (const [name, source] of Object.entries(compileAssets.framework)) {
  assert.equal(source, read(path.join(ui, 'ui', name + '.deal')), name);
}
assert.deepEqual(Object.keys(checkedInputs.externals).sort(),
  EXTERNALS.map(item => item.specifier).sort());
for (const item of EXTERNALS) {
  const record = checkedInputs.externals[item.specifier];
  assert.ok(record, item.specifier);
  assert.equal(record.file, item.file, item.specifier);
  assert.equal(record.sourceText, read(path.join(item.dependency === 'ui' ? ui : root, item.source)),
    item.specifier);
  assert.equal(createHash('sha256').update(Buffer.from(record.sourceText, 'utf8')).digest('hex'),
    record.sha256, item.specifier);
}
assert.deepEqual(Object.keys(checkedInputs.implementations).sort(),
  IMPLEMENTATIONS.map(item => item.identity).sort());
for (const item of IMPLEMENTATIONS) {
  const record = checkedInputs.implementations[item.identity];
  assert.ok(record, item.identity);
  assert.equal(record.file, item.file, item.identity);
  assert.equal(record.path, 'checked-inputs/' + item.file, item.identity);
  assert.equal(record.sourceText, read(path.join(root, item.source)), item.identity);
  assert.equal(createHash('sha256').update(Buffer.from(record.sourceText, 'utf8')).digest('hex'),
    record.sha256, item.identity);
}

const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
function load(relative) {
  const file = path.join(root, 'ohos', relative);
  const module = { exports: {} };
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(specifier => {
    if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
    const prefix = './deal-compiler/';
    assert.ok(specifier.startsWith(prefix), specifier);
    return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
  }, module, module.exports);
  return module.exports;
}
const { buildCheckedWorkerInputs } = load('checked-worker/CheckedWorkerInputs.ets');
const { compileCheckedWorkerRequest } = load('checked-worker/CheckedCompileWorkerWire.ets');

const [app, dealui] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
const runtime = read(path.join(deal, 'deal/runtime.js'));

function run(assets, dealSource, view = dealui, reqId = 'helper') {
  const reply = JSON.parse(compileCheckedWorkerRequest(JSON.stringify({
    reqId, deal: dealSource, dealui: view, assets })));
  assert.deepEqual(Object.keys(reply), ['reqId', 'resultJson']);
  assert.equal(reply.reqId, reqId);
  return JSON.parse(reply.resultJson);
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

function checkedArtifacts(result) {
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.deepEqual(result.diagnostics, { version: 3, status: 'accepted', files: [], diagnostics: [] });
  assert.match(result.checkpointSchemaJs, /^"use strict";\nmodule\.exports=/);
  return loadArtifacts([...result.artifacts, { sourcePath: 'deal/runtime.js', js: runtime }]);
}

function jvmFacts(t, assets, view) {
  const classpath = process.env.DEAL_NATIVE_CHECKED_JVM_CLASSPATH;
  assert.ok(classpath, 'Set DEAL_NATIVE_CHECKED_JVM_CLASSPATH to the compiled JVM DEAL and Deal UI classes');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'deal-helper-jvm-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  function write(relative, text) {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (const [module, text] of Object.entries(assets.modules)) {
    write('src/' + assets.sourceFiles[module], text);
  }
  // The JVM UI checker loads this framework declaration from its framework root.
  write('src/ui/host/storage.d.deal', read(path.join(ui, 'ui/host/storage.d.deal')));
  const externals = {};
  const externalArgs = [];
  for (const [specifier, text] of Object.entries(assets.externals)) {
    const declaration = assets.externalSourceFiles[specifier];
    write(declaration, text);
    externals[specifier] = { declaration };
    externalArgs.push(specifier, declaration);
  }
  write('deal.json', JSON.stringify({ languageVersion: '1.6', backend: 'js', moduleRoots: ['src'], externals }));
  write('src/experience.dealui', view);
  write('src/platform.dealui-pack', assets.pack);
  execFileSync('java', ['-Ddeal.home=' + deal, '-Dpayload.only=false', '--class-path', classpath,
    path.join(__dirname, 'ManifestOracle.java'), project, path.join(project, 'src'), ...externalArgs],
  { encoding: 'utf8', timeout: 60000 });
  assert.equal(JSON.parse(read(path.join(project, 'payload-verdict.json'))), null);
  const output = path.join(project, 'output');
  const artifacts = fs.readdirSync(output, { recursive: true }).filter(n => n.endsWith('.js'))
    .map(n => ({ sourcePath: n, js: read(path.join(output, n)) }));
  const digest = JSON.parse(read(path.join(project, 'bridge-digest.json')));
  const { entry } = loadArtifacts(artifacts);
  assert.equal(entry.bridgeSchemaDigest.$f(), digest);
  return { compilerFacts: JSON.parse(read(path.join(project, 'compiler-facts.json'))), digest, entry };
}

test('bounded helper consumes packaged checked inputs and matches frozen JVM numeric artifacts', t => {
  const assetsText = buildCheckedWorkerInputs(checkedInputsText, compileAssetsText, app, dealui);
  const assets = JSON.parse(assetsText);
  assert.deepEqual(Object.keys(assets).sort(), ['entryDeclarationSpecifiers', 'externalSourceFiles',
    'externals', 'frameworkModules', 'importTargets', 'modules', 'pack', 'sourceFiles']);
  assert.equal(assets.modules.experience, app);
  assert.equal(assets.sourceFiles.experience, 'experience.deal');
  assert.equal(assets.pack, compileAssets.pack);
  assert.deepEqual(assets.importTargets['experience.deal'], {});
  for (const [name, source] of Object.entries(compileAssets.framework)) {
    const file = 'ui/' + name + '.deal';
    assert.equal(assets.modules['ui.' + name], source, name);
    assert.equal(assets.sourceFiles['ui.' + name], file, name);
    assert.equal(assets.frameworkModules[name], file, name);
    assert.deepEqual(assets.importTargets[file], name === 'reconcile' ? { './core': 'ui/core.deal' } : {},
      name);
  }
  for (const [specifier, item] of Object.entries(checkedInputs.externals)) {
    assert.equal(assets.externals[specifier], item.sourceText, specifier);
    assert.equal(assets.externalSourceFiles[specifier], item.file, specifier);
    assert.equal(assets.entryDeclarationSpecifiers[item.file], specifier, specifier);
    assert.deepEqual(assets.importTargets[item.file], {}, specifier);
  }
  for (const [identity, item] of Object.entries(checkedInputs.implementations)) {
    assert.equal(assets.modules[identity], item.sourceText, identity);
    assert.equal(assets.sourceFiles[identity], item.file, identity);
    assert.equal(Object.hasOwn(assets.frameworkModules, identity), false, identity);
    assert.equal(Object.hasOwn(assets.externals, identity), false, identity);
    assert.equal(Object.hasOwn(assets.entryDeclarationSpecifiers, item.file), false, identity);
    assert.deepEqual(assets.importTargets[item.file], {}, identity);
  }

  const result = run(assetsText, app);
  assert.deepEqual(result.compilerFacts.imports, []);
  const { entry } = checkedArtifacts(result);
  const expected = jvmFacts(t, assets, dealui);
  assert.deepEqual(result.compilerFacts, expected.compilerFacts);
  assert.equal(entry.bridgeSchemaDigest.$f(), expected.digest);

  const initial = entry.bridgeInitialState.$f();
  assert.equal(initial.value, 3);
  assert.equal(entry.checkHandlerCount.$f(), 1);
  const sample = entry.checkAction_0.$f();
  assert.equal(sample.slot, -1);
  assert.equal(entry.nextState.$f(initial, sample).value, 1);
  assert.equal(expected.entry.bridgeInitialState.$f().value, 3);
  assert.equal(expected.entry.checkHandlerCount.$f(), 1);
  assert.deepEqual(entry.bridgeSchemaDigest.$f(), expected.entry.bridgeSchemaDigest.$f());
});

test('bounded helper selects every fixed external import without guessing', () => {
  const specifiers = Object.keys(checkedInputs.externals);
  const source = specifiers.map((specifier, index) =>
    `import * as host${index} from "${specifier}";\n`).join('') + app;
  const assetsText = buildCheckedWorkerInputs(checkedInputsText, compileAssetsText, source, dealui);
  const assets = JSON.parse(assetsText);
  assert.deepEqual(assets.importTargets['experience.deal'],
    Object.fromEntries(specifiers.map(specifier => [specifier, checkedInputs.externals[specifier].file])));
  const result = run(assetsText, source);
  assert.deepEqual(result.compilerFacts.imports, specifiers);
  checkedArtifacts(result);
});

test('bounded helper resolves the canonical embedding policy implementation exactly', () => {
  const policy = checkedInputs.implementations['embedding.policy'];
  assert.equal(policy.file, 'embedding/policy.deal');
  const source = 'import * as executionPolicy from "embedding/policy";\n' + app.replace(
    'return {value:action.value};',
    'return {value:executionPolicy.canAdmit("idle", true, action.value >= 0) ? action.value : state.value};');
  const assetsText = buildCheckedWorkerInputs(checkedInputsText, compileAssetsText, source, dealui);
  const assets = JSON.parse(assetsText);
  assert.equal(assets.modules['embedding.policy'], policy.sourceText);
  assert.equal(assets.sourceFiles['embedding.policy'], 'embedding/policy.deal');
  assert.deepEqual(assets.importTargets['experience.deal'],
    { 'embedding/policy': 'embedding/policy.deal' });
  assert.deepEqual(assets.importTargets['embedding/policy.deal'], {});
  const result = run(assetsText, source);
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.deepEqual(result.compilerFacts.imports, ['embedding/policy']);
  const artifact = result.artifacts.find(module => module.modulePath === 'embedding.policy');
  assert.ok(artifact, 'missing compiled embedding/policy.js artifact');
  assert.equal(artifact.sourcePath, 'embedding/policy.js');
  const { entry } = checkedArtifacts(result);
  const initial = entry.bridgeInitialState.$f();
  assert.equal(entry.nextState.$f(initial, entry.checkAction_0.$f()).value, 1);
});

test('bounded helper resolves an ordinary direct framework import', () => {
  const source = 'import * as values from "./ui/values";\n' + app.replace(
    'return {value:action.value};',
    'return {value:values.inBounds(action.value, 0, 99) ? action.value : state.value};');
  const assetsText = buildCheckedWorkerInputs(checkedInputsText, compileAssetsText, source, dealui);
  const assets = JSON.parse(assetsText);
  assert.deepEqual(assets.importTargets['experience.deal'], { './ui/values': 'ui/values.deal' });
  const result = run(assetsText, source);
  assert.equal(result.stage, 'checked-artifacts', JSON.stringify(result));
  assert.deepEqual(result.compilerFacts.imports, ['./ui/values']);
  checkedArtifacts(result);
});

test('bounded helper refuses unsupported identity, layout and import selections', () => {
  const build = (checked = checkedInputsText, assets = compileAssetsText, source = app) =>
    buildCheckedWorkerInputs(checked, assets, source, dealui);
  assert.throws(() => build(checkedInputsText, compileAssetsText,
    'import * as missing from "./missing";\n' + app), /Unsupported import/);
  assert.throws(() => build(checkedInputsText, compileAssetsText,
    'import * as standard from "std/string";\n' + app), /Unsupported stdlib import/);
  assert.throws(() => build(checkedInputsText, compileAssetsText,
    'import * as absent from "host/unknown";\n' + app), /Unsupported import/);
  assert.throws(() => buildCheckedWorkerInputs(checkedInputsText, compileAssetsText, app, ''),
    /nonempty experience source pair/);

  const identity = JSON.parse(checkedInputsText);
  identity.application.source = 'other.deal';
  assert.throws(() => build(JSON.stringify(identity)), /Unsupported checked application identity/);

  const extra = JSON.parse(checkedInputsText);
  extra.extra = 1;
  assert.throws(() => build(JSON.stringify(extra)), /Unsupported field inventory/);

  const empty = JSON.parse(checkedInputsText);
  empty.externals = {};
  assert.throws(() => build(JSON.stringify(empty)), /Missing checked declaration closure/);

  const duplicate = JSON.parse(checkedInputsText);
  duplicate.externals['host/duplicate'] = { ...duplicate.externals['embedding/graphics'] };
  assert.throws(() => build(JSON.stringify(duplicate)), /Unsupported checked declaration file/);

  const missingImplementation = JSON.parse(checkedInputsText);
  missingImplementation.implementations = {};
  assert.throws(() => build(JSON.stringify(missingImplementation)),
    /Missing checked implementation closure/);

  const extraImplementationField = JSON.parse(checkedInputsText);
  extraImplementationField.implementations['embedding.policy'].extra = 1;
  assert.throws(() => build(JSON.stringify(extraImplementationField)),
    /Unsupported field inventory/);

  const wrongImplementationIdentity = JSON.parse(checkedInputsText);
  wrongImplementationIdentity.implementations['embedding/policy'] =
    wrongImplementationIdentity.implementations['embedding.policy'];
  delete wrongImplementationIdentity.implementations['embedding.policy'];
  assert.throws(() => build(JSON.stringify(wrongImplementationIdentity)),
    /Unsupported checked implementation identity/);

  const wrongImplementationFile = JSON.parse(checkedInputsText);
  wrongImplementationFile.implementations['embedding.policy'].file = 'embedding/policy.d.deal';
  assert.throws(() => build(JSON.stringify(wrongImplementationFile)),
    /Unsupported checked implementation file/);

  const duplicateImplementationFile = JSON.parse(checkedInputsText);
  duplicateImplementationFile.implementations['embedding.policy'].file =
    duplicateImplementationFile.externals['embedding/graphics'].file;
  assert.throws(() => build(JSON.stringify(duplicateImplementationFile)),
    /Unsupported checked implementation file/);

  const framework = JSON.parse(compileAssetsText);
  framework.framework['../escape'] = 'source';
  assert.throws(() => build(checkedInputsText, JSON.stringify(framework)), /Unsupported framework name/);

  const hostDecls = JSON.parse(compileAssetsText);
  hostDecls.hostDecls['host/extra'] = 'export function read(): string;';
  assert.throws(() => build(checkedInputsText, JSON.stringify(hostDecls)),
    /Unsupported compile assets host declarations/);
});
