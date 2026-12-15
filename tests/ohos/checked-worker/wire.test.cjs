'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { compileController, plain, tick } = require('../compiled-controller-harness.cjs');
const { stage: stageCheckedInputs } = require('../../../tools/ohos/checked-inputs.cjs');

// Require the named immutable local-candidate snapshot, not compiler.cjs's
// prior checkpoint or the production dependency selector. Verify the bytes
// before loading even the compiler's host-only adapter.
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
    .filter(entry => !entry.isDirectory()).map(entry => path.relative(checkout, path.join(entry.parentPath, entry.name)))
    .filter(name => !(checkout === repository && (name === '.git' || name.startsWith('.git' + path.sep))));
  assert.deepEqual(actual.sort(), entries.map(entry => entry.split('\t')[1]).sort());
}
const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(file, 'utf8');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const { UiChecker } = require(path.join(deal, 'arkts/src/dealui/checker.ets'));
const { DiagnosticOccurrence } = require(path.join(deal,
  'arkts/src/diagnostics/diagnostic-occurrence.ets'));
function load(relative) {
  const file = path.join(root, 'ohos', relative);
  const module = { exports: {} };
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(specifier => {
    if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
    if (specifier === './Protocol') {
      const protocol = path.join(root, 'tools/ohos/bridge/Protocol.ts');
      const loaded = { exports: {} };
      vm.compileFunction(transpileSource(read(protocol), protocol), ['module', 'exports'])(loaded, loaded.exports);
      return loaded.exports;
    }
    const prefix = './deal-compiler/';
    assert.ok(specifier.startsWith(prefix), specifier);
    return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
  }, module, module.exports);
  return module.exports;
}
const { compileCheckedWorkerRequest } = load('checked-worker/CheckedCompileWorkerWire.ets');
const { compileCandidateWire } = load('embedding/src/main/ets/CompileWorkerWire.ets');
const { rendererEventPayload } = load('embedding/src/main/ets/RendererEventPayload.ets');
const [app, view] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, i) => i === 1 || i === 3).map(text => text.trim() + '\n');
// The frozen Android fixture already names its application module `experience`.
const dealui = view;
const effectView = dealui.replace('ui.NumberField(label:"Value",value:state.value,minimum:0,maximum:99,onChange:',
  'ui.Button(text:"Change",value:7,onClick:');
const pack = read(path.join(root, 'ui/platform.dealui-pack'));
const graphics = read(path.join(root, 'api/graphics.d.deal'));
const runtime = read(path.join(deal, 'deal/runtime.js'));
const framework = Object.fromEntries(fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal'))
  .sort().map(file => [file.slice(0, -5), read(path.join(ui, 'ui', file))]));

function frozenInputs(source = app) {
  const input = { modules: { experience: source }, sourceFiles: { experience: 'experience.deal' }, externals: {},
    externalSourceFiles: {}, frameworkModules: {}, importTargets: { 'experience.deal': {} },
    entryDeclarationSpecifiers: {}, pack };
  for (const [name, text] of Object.entries(framework)) {
    const file = `ui/${name}.deal`;
    input.modules['ui.' + name] = text;
    input.sourceFiles['ui.' + name] = file;
    input.frameworkModules[name] = file;
    input.importTargets[file] = {};
  }
  input.importTargets['ui/reconcile.deal']['./core'] = 'ui/core.deal';
  return input;
}

function run(input, view = dealui, deal = input.modules.experience, reqId = 'c41') {
  const request = JSON.stringify({ reqId, deal, dealui: view, assets: JSON.stringify(input) });
  const reply = JSON.parse(compileCheckedWorkerRequest(request));
  assert.deepEqual(Object.keys(reply), ['reqId', 'resultJson']);
  assert.equal(reply.reqId, reqId);
  const parsed = JSON.parse(reply.resultJson);
  for (const forbidden of ['result', 'fixtureJs', 'manifest', 'schema', 'candidateId', 'accepted']) {
    assert.equal(Object.hasOwn(parsed, forbidden), false);
  }
  if (parsed.stage !== 'checked-artifacts') assert.equal(Object.hasOwn(parsed, 'compilerFacts'), false);
  return parsed;
}

function jvmFacts(t, input, view, payloadOnly = false) {
  const classpath = process.env.DEAL_NATIVE_CHECKED_JVM_CLASSPATH;
  assert.ok(classpath, 'Set DEAL_NATIVE_CHECKED_JVM_CLASSPATH to the compiled JVM DEAL and Deal UI classes');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'deal-worker-facts-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  function write(relative, text) {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (const [module, text] of Object.entries(input.modules)) write('src/' + input.sourceFiles[module], text);
  // The JVM UI checker loads this framework declaration from its framework root.
  // These fixtures do not import host/storage in either compilation.
  write('src/ui/host/storage.d.deal', read(path.join(ui, 'ui/host/storage.d.deal')));
  const externals = {};
  const externalArgs = [];
  for (const [specifier, text] of Object.entries(input.externals)) {
    const declaration = input.externalSourceFiles[specifier];
    write(declaration, text);
    externals[specifier] = { declaration };
    externalArgs.push(specifier, declaration);
  }
  write('deal.json', JSON.stringify({ languageVersion: '1.6', backend: 'js', moduleRoots: ['src'], externals }));
  write('src/experience.dealui', view);
  write('src/platform.dealui-pack', input.pack);
  execFileSync('java', ['-Ddeal.home=' + deal, '-Dpayload.only=' + payloadOnly, '--class-path', classpath,
    path.join(__dirname, 'ManifestOracle.java'), project, path.join(project, 'src'), ...externalArgs],
  { encoding: 'utf8', timeout: 60000 });
  const verdict = JSON.parse(read(path.join(project, 'payload-verdict.json')));
  if (payloadOnly) return verdict;
  assert.equal(verdict, null);
  const output = path.join(project, 'output');
  const artifacts = fs.readdirSync(output, { recursive: true }).filter(n => n.endsWith('.js'))
    .map(n => ({ sourcePath: n, js: read(path.join(output, n)) }));
  const digest = JSON.parse(read(path.join(project, 'bridge-digest.json')));
  assert.match(digest, /^[0-9a-f]{64}$/);
  const { entry } = loadArtifacts(artifacts);
  assert.equal(entry.bridgeSchemaDigest.$f(), digest);
  return { compilerFacts: JSON.parse(read(path.join(project, 'compiler-facts.json'))), digest, entry,
    effectHandlers: JSON.parse(read(path.join(project, 'effect-handlers.json'))) };
}

function compareJvm(t, input, view, reply, entry) {
  const expected = jvmFacts(t, input, view);
  assert.deepEqual(reply.compilerFacts, expected.compilerFacts);
  const actual = entry.bridgeSchemaDigest.$f();
  assert.equal(actual, expected.digest);
  return actual;
}

function artifactExports(reply) {
  assert.equal(reply.stage, 'checked-artifacts', JSON.stringify(reply.diagnostics ?? reply));
  assert.deepEqual(Object.keys(reply).sort(), ['artifacts', 'checkpointSchemaJs', 'compilerFacts', 'diagnostics', 'stage']);
  assert.deepEqual(reply.diagnostics, { version: 3, status: 'accepted', files: [], diagnostics: [] });
  assert.equal(reply.artifacts.some(m => /checkpoint-schema/.test(m.sourcePath)), false);
  assert.match(reply.checkpointSchemaJs, /^"use strict";\nmodule\.exports=/);
  const schema = JSON.parse(reply.checkpointSchemaJs.slice('"use strict";\nmodule.exports='.length, -2));
  assert.ok(schema.elements.includes('unknown'));
  assert.ok(Object.hasOwn(schema.classes, 'Error'));
  const loaded = loadArtifacts([...reply.artifacts, { sourcePath: 'deal/runtime.js', js: runtime }]);
  assert.match(loaded.entry.bridgeSchemaDigest.$f(), /^[0-9a-f]{64}$/);
  return loaded;
}

function artifactContext(artifacts) {
  const context = vm.createContext({});
  vm.runInContext(read(path.join(root, 'android/assets/embedding/bindings/sandbox.js')), context);
  context.factories = {};
  for (const artifact of artifacts) {
    context.factories[artifact.sourcePath] = vm.runInContext('(function(require,module,exports,process,console){\n'
      + artifact.js + '\n})', context);
  }
  return context;
}

function loadArtifacts(artifacts) {
  const context = artifactContext(artifacts);
  return context.dealLoad(context.factories, 'experience_entry.js', 'experience.js');
}

function refused(reply, detail, reason = 'checked-compile-failed') {
  assert.equal(reply.stage, 'checked-refused');
  assert.equal(reply.reason, reason);
  assert.match(reply.detail, detail);
  assert.equal(Object.hasOwn(reply, 'artifacts'), false);
  assert.equal(Object.hasOwn(reply, 'checkpointSchemaJs'), false);
  assert.equal(Object.hasOwn(reply, 'diagnostics'), false);
}

function uiSourceRejected(reply, fileName, source, pattern) {
  assert.equal(reply.stage, 'checked-source-rejected', JSON.stringify(reply));
  assert.equal(reply.diagnostics.version, 3);
  assert.equal(reply.diagnostics.status, 'rejected');
  assert.equal(Object.hasOwn(reply.diagnostics, 'truncated'), false);
  assert.equal(Object.hasOwn(reply.diagnostics, 'failures'), false);
  assert.deepEqual(reply.diagnostics.files.map(file => file.file), [fileName]);
  const revisions = [DiagnosticOccurrence.sourceRevision(fileName, source)];
  if (fileName === 'experience.deal') {
    const masked = UiChecker.parserSource(source);
    if (masked !== source && masked.length === source.length) {
      revisions.push(DiagnosticOccurrence.sourceRevision(fileName, masked));
    }
  }
  assert.ok(revisions.includes(reply.diagnostics.files[0].revision), 'exact source revision');
  assert.equal(reply.diagnostics.files[0].snapshot, 'current');
  assert.ok(reply.diagnostics.diagnostics.length > 0);
  for (const diagnostic of reply.diagnostics.diagnostics) {
    if (diagnostic.severity === 'warning') continue;
    assert.equal(diagnostic.severity, 'error');
    assert.equal(diagnostic.responsibility, 'SOURCE_CONTRACT');
    assert.equal(diagnostic.range.file, 0);
    assert.equal(Object.hasOwn(diagnostic.range, 'origin'), false);
    assert.ok(diagnostic.range.offset[0] >= 0);
    assert.ok(diagnostic.range.offset[0] <= diagnostic.range.offset[1]);
    assert.ok(diagnostic.range.offset[1] <= source.length);
  }
  if (pattern !== undefined) assert.match(JSON.stringify(reply.diagnostics), pattern);
}

function withGraphics() {
  const source = 'import * as graphics from "embedding/graphics";\n' + app + `
export class Completed { pointer: graphics.Pointer; }
// @ui-effect
export async function complete(state: AppState, action: Change): Promise<Completed> {
  return {pointer: {phase: "up", id: action.value, x: 0, y: 0}};
}
// @ui-update
export function applyCompletion(state: AppState, action: Completed): AppState {
  return {value: action.pointer.id};
}
`;
  const input = frozenInputs(source);
  input.externals['embedding/graphics'] = graphics;
  input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.entryDeclarationSpecifiers['contracts/graphics.d.deal'] = 'embedding/graphics';
  input.importTargets['experience.deal']['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.importTargets['contracts/graphics.d.deal'] = {};
  return input;
}

test('ordinary checked compilation consumes the fixed staged Android declaration closure', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deal-checked-worker-inputs-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const staged = stageCheckedInputs(directory, { embedding: root, ui });
  const imports = Object.keys(staged.externals);
  const source = imports.map((specifier, index) =>
    `import * as host${index} from "${specifier}";\n`).join('') + app;
  const input = frozenInputs(source);
  for (const [specifier, item] of Object.entries(staged.externals)) {
    input.externals[specifier] = read(path.join(directory, item.path));
    input.externalSourceFiles[specifier] = item.file;
    input.importTargets[item.file] = {};
  }
  input.importTargets['experience.deal'] = Object.fromEntries(
    Object.entries(staged.externals).map(([specifier, item]) => [specifier, item.file]));
  const reply = run(input);
  assert.equal(reply.stage, 'checked-artifacts', JSON.stringify(reply));
  assert.deepEqual(reply.compilerFacts.imports, imports);
  assert.ok(reply.artifacts.some(module => module.modulePath === 'experience'
    && module.sourcePath === 'experience.js'));
  const { entry } = artifactExports(reply);
  assert.match(entry.bridgeSchemaDigest.$f(), /^[0-9a-f]{64}$/);
});

test('correlated checked artifacts execute genuine numeric checker exports, never admit', t => {
  const input = frozenInputs();
  // Like ExperienceCompiler, the JVM UI checker needs the pack's graphics
  // declaration even though this application's source does not import it.
  input.externals['embedding/graphics'] = graphics;
  input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.importTargets['contracts/graphics.d.deal'] = {};
  const reply = run(input);
  assert.deepEqual(reply.compilerFacts.imports, []);
  const { entry } = artifactExports(reply);
  compareJvm(t, input, dealui, reply, entry);
  assert.deepEqual(reply.artifacts.map(m => m.modulePath).sort(),
    ['experience_entry', ...Object.keys(input.modules)].sort());
  assert.ok(reply.artifacts.some(m => m.modulePath === 'experience' && m.sourcePath === 'experience.js'));
  const initial = entry.bridgeInitialState.$f();
  assert.equal(entry.checkHandlerCount.$f(), 1);
  const sample = entry.checkAction_0.$f();
  assert.equal(sample.slot, -1);
  assert.equal(entry.nextState.$f(initial, sample).value, 1);
  assert.equal(initial.value, 3);
  const tree = entry.initial.$f(initial, entry.initialStore.$f()).tree;
  assert.equal(tree.component, 'ui.Column');
  assert.equal(tree.children[0].component, 'ui.NumberField');
  assert.equal(entry.payloadType_0.$f(), 'number');
});

// This stage must not evaluate any generated module. The independent JVM
// oracle supplies compiler facts; the existing pack projection producer
// supplies the renderer inputs, exactly as for a native host.
test('supplied checked compilation stages a private manifest and exact sandbox bundle', t => {
  const { stageSuppliedCandidate } = load('checked-worker/CheckedCandidateStage.ets');
  const input = frozenInputs();
  input.externals['embedding/graphics'] = graphics;
  input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.importTargets['contracts/graphics.d.deal'] = {};
  const reply = run(input);
  const { compilerFacts } = jvmFacts(t, input, dealui);
  assert.equal(reply.stage, 'checked-artifacts');
  const renderer = require('../../tools/fixtures/renderer-contract.js');
  const projections = new Map([
    ['prop-constraints.json', JSON.stringify(renderer('screen').constraints)],
    ['card-profile.json', JSON.stringify(renderer('screen').card)],
    ['prop-declarations.json', JSON.stringify(renderer('screen').declarations)]
  ]);
  const assets = JSON.stringify({ runtime, pack, framework, std: {}, hostDecls: {} });
  for (const target of ['screen', 'chat', 'card']) {
    const staged = stageSuppliedCandidate('private-' + target, target, app, dealui, assets,
      projections, JSON.stringify(reply));
    const expected = { ...compilerFacts, providers: [], propConstraints: renderer(target).constraints,
      cardProfile: renderer(target).card, fresh: false, target };
    assert.deepEqual(JSON.parse(staged.checkerReplyJson), { accepted: true,
      candidateId: 'private-' + target, diagnostics: '', manifest: expected });
    const candidate = staged.candidate;
    assert.equal(candidate.candidateId, 'private-' + target);
    assert.equal(candidate.deal, app);
    assert.equal(candidate.dealui, dealui);
    assert.equal(candidate.target, target);
    assert.deepEqual(JSON.parse(candidate.manifestJson), expected);
    assert.deepEqual(JSON.parse(candidate.diagnostics), reply.diagnostics);
    const modules = JSON.parse(candidate.bundleJson);
    assert.deepEqual(modules, { 'deal/runtime.js': runtime, 'checkpoint-schema.js': reply.checkpointSchemaJs,
      ...Object.fromEntries(reply.artifacts.map(m => [m.sourcePath, m.js])) });
    assert.equal(candidate.appModule, 'experience.js');
    assert.equal(candidate.entryModule, 'experience_entry.js');
    // Only the existing packaged renderer issue is evaluated in this test,
    // not a staged app or Session. Its contract is the same as Android's.
    const context = vm.createContext({});
    vm.runInContext(candidate.rendererScript, context);
    assert.deepEqual(plain(context.rendererContract), renderer(target));
  }
  assert.throws(() => stageSuppliedCandidate('private', '', app, dealui, assets,
    projections, JSON.stringify(reply)), /ADMISSION_TARGET/);
  // Source failures retain all producer occurrences. Strict UI diagnostics owned
  // by the submitted pair project to exact-source v3 and stage as source
  // rejections; unowned locations still fail closed as operational refusals.
  const bad = app + Array.from({ length: 36 }, (_, i) =>
    `\nfunction f${i}(): number { return missing${i}; }`).join('');
  const rejected = run(frozenInputs(bad));
  const refusal = stageSuppliedCandidate('private-rejected', 'screen', bad, dealui, assets,
    projections, JSON.stringify(rejected));
  assert.equal(refusal.candidate, null);
  const checkerReply = JSON.parse(refusal.checkerReplyJson);
  assert.equal(checkerReply.accepted, false);
  assert.equal(checkerReply.candidateId, '');
  assert.deepEqual(JSON.parse(checkerReply.diagnostics), rejected.diagnostics);
  const invalidView = dealui.replace('state.value', 'state.missing');
  assert.notEqual(invalidView, dealui);
  const uiRejected = run(frozenInputs(), invalidView);
  uiSourceRejected(uiRejected, 'experience.dealui', invalidView, /missing/);
  const uiRejection = stageSuppliedCandidate('private-ui-rejected', 'screen', app, invalidView,
    assets, projections, JSON.stringify(uiRejected));
  assert.equal(uiRejection.candidate, null);
  assert.deepEqual(JSON.parse(uiRejection.checkerReplyJson), { accepted: false,
    candidateId: '', diagnostics: JSON.stringify(uiRejected.diagnostics) });
  const badPack = frozenInputs();
  badPack.pack = 'export class Broken { value: number';
  const unowned = run(badPack);
  refused(unowned, /Expected identifier/, 'ui-diagnostic-v3-unavailable');
  assert.throws(() => stageSuppliedCandidate('private-unowned', 'screen', app, dealui, assets,
    projections, JSON.stringify(unowned)), /ui-diagnostic-v3-unavailable/);
});

function numericSessionFixture() {
  const reply = run(frozenInputs());
  assert.deepEqual(reply.compilerFacts.imports, []);
  artifactExports(reply);
  const artifacts = [...reply.artifacts, { sourcePath: 'deal/runtime.js', js: runtime },
    { sourcePath: 'checkpoint-schema.js', js: reply.checkpointSchemaJs }];
  function mount(restored) {
    const context = artifactContext(artifacts);
    for (const name of ['checkpoint.js', 'session.js']) {
      vm.runInContext(read(path.join(ui, 'runtime-js', name)), context);
    }
    const loaded = context.dealLoad(context.factories, 'experience_entry.js', 'experience.js');
    context.restoredText = restored;
    context.loaded = loaded;
    return vm.runInContext('createDealUiSession(loaded.entry, loaded.rt, restoredText === null ? null : JSON.parse(restoredText), () => { throw Error("Unexpected effect"); }, loaded.checkpointSchema)', context);
  }
  return { mount, source: { deal: app, dealui } };
}

function numericControl(snapshot) {
  assert.equal(snapshot.fault, '');
  const props = snapshot.tree.children.find(node => node.component === 'ui.NumberField').props;
  return { value: props.find(prop => prop.name === 'value').numberValue,
    slot: props.find(prop => prop.name === 'onChange').actionSlot, version: snapshot.version };
}

test('native renderer event payload uses the shared dispatch spelling', () => {
  for (const [value, spelling] of [[null, null], ['', ''], ['hello', 'hello'],
    ['{"phase":"up","id":1,"x":2,"y":3}', '{"phase":"up","id":1,"x":2,"y":3}'],
    [true, 'true'], [false, 'false'], [0, '0'], [-0, '0'], [7, '7'], [-2.5, '-2.5'],
    [1e-7, '1e-7'], [1e21, '1e+21']]) {
    assert.equal(rendererEventPayload(value), spelling);
  }
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => rendererEventPayload(value), RangeError);
  }
});

test('checked numeric fixture runs and restores using the existing shared UI runtime', () => {
  const { mount } = numericSessionFixture();
  const control = session => numericControl(JSON.parse(session.snapshot()));
  const session = mount(null);
  const initial = control(session);
  assert.equal(initial.value, 3);
  session.dispatch(initial.slot, '7');
  const changed = control(session);
  assert.equal(changed.value, 7);
  assert.ok(changed.version > initial.version);
  const checkpoint = session.checkpoint();
  assert.equal(typeof checkpoint, 'string');
  session.dispose();
  const restored = mount(checkpoint);
  const reopened = control(restored);
  assert.equal(reopened.value, 7);
  restored.dispatch(reopened.slot, rendererEventPayload(9.25));
  assert.equal(control(restored).value, 9.25);
  restored.dispose();
});

test('host-only: compiled controller opens, updates and reopens the checked numeric UI', { timeout: 20000 }, async t => {
  // The checked-worker lane above verified these exact snapshots before the host
  // compiler loaded. Compile the controller against the same UI and DEAL bytes.
  const compiled = compileController({ compiler: deal, embedding: root, ui, testFile: __filename,
    revisions: { compiler: process.env.DEAL_NATIVE_CHECKED_COMPILER_REVISION,
      ui: process.env.DEAL_NATIVE_CHECKED_UI_REVISION,
      embedding: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() } });
  const h = compiled.harness();
  const publicValue = value => plain(h.context.protocolPlain(value));
  assert.equal(h.boot(), '');
  assert.deepEqual(h.input().contracts, []);
  const { mount, source } = numericSessionFixture();
  const experience = { id: 'numeric-fixture', title: 'Numeric fixture', origin: 'supplied', attempts: 1 };
  const take = (name, args) => {
    const ops = h.take();
    assert.deepEqual(ops.map(op => [op.module, op.function]), [['embedding', name]]);
    if (args !== undefined) assert.deepEqual(ops[0].args, args);
    return ops[0];
  };

  // This script answers only the expected mechanism requests. The load result,
  // store token, current-snapshot cursor and start acknowledgments are fixture
  // replies, not OHOS admission, native storage or mount/driver implementations.
  const loading = h.call('load', [experience.title, source.deal, source.dealui]);
  h.deliver(take('load', [experience.title, source]), { experience, source });
  assert.deepEqual(publicValue(await loading), experience);
  assert.deepEqual(publicValue(h.call('source', [experience.id])), source);
  assert.deepEqual(publicValue(h.call('saved')), []);

  let session;
  t.after(() => session?.dispose());
  async function open(checkpoint, savedBefore) {
    let completed = false;
    const running = h.call('run', [experience.id]);
    void running.then(() => { completed = true; }, () => { completed = true; });
    await tick();
    const prepare = take('prepareStart');
    const id = prepare.args[1];
    assert.deepEqual(prepare.args, [experience, id]);
    assert.equal(typeof id, 'string');
    assert.notEqual(id, '');
    const store = { id: 'fixture-store-' + id, session: id, trace: 'fixture-trace-' + id };
    session = mount(checkpoint);
    h.deliver(prepare, store);
    await tick();
    const persist = take('persistStart', [store]);
    assert.deepEqual(publicValue(h.call('saved')), savedBefore, 'a pending save cannot mark the Experience saved');
    assert.equal(completed, false, 'run awaits persistence');
    h.deliver(persist, null);
    await tick();
    const activate = take('activateStart', [store]);
    assert.deepEqual(publicValue(h.call('saved')), [experience], 'persistence precedes activation');
    assert.equal(completed, false, 'run awaits activation');
    h.deliver(activate, null);
    assert.equal((await running).id, id);
    return id;
  }
  async function current(id) {
    const update = h.call('next', [id, '']);
    const op = take('next', [{ id }, '']);
    h.deliver(op, { snapshot: JSON.parse(session.snapshot()), cursor: 'fixture-current-' + id });
    return numericControl((await update).snapshot);
  }
  async function close(id) {
    const closing = h.call('close', [id]);
    const op = take('close', [{ id }]);
    session.dispose();
    session = undefined;
    h.deliver(op, null);
    await closing;
  }

  const first = await open(null, []);
  assert.equal((await h.call('run', [experience.id])).id, first, 'a live run reuses its Session');
  assert.deepEqual(h.take(), []);
  const initial = await current(first);
  assert.equal(initial.value, 3);
  const dispatch = h.call('dispatch', [first, initial.slot, rendererEventPayload(7)]);
  const input = take('dispatch', [{ id: first }, initial.slot, '7']);
  session.dispatch(input.args[1], input.args[2]);
  h.deliver(input, null);
  await dispatch;
  const changed = await current(first);
  assert.equal(changed.value, 7);
  assert.ok(changed.version > initial.version);

  // Retain the actual runtime's checkpoint bytes; the fixture neither projects
  // an application value nor rebuilds state for the next Session.
  const checkpoint = session.checkpoint();
  assert.equal(typeof checkpoint, 'string');
  assert.ok(checkpoint.length > 0);
  await close(first);
  assert.deepEqual(publicValue(h.call('saved')), [experience]);
  await assert.rejects(h.call('next', [first, '']), error => error.code === 'INVALID_HANDLE');
  assert.deepEqual(h.take(), [], 'the closed Session cannot reach the mechanism');

  const reopened = await open(checkpoint, [experience]);
  assert.notEqual(reopened, first, 'the restored Experience has a fresh Session identity');
  assert.equal((await current(reopened)).value, 7, 'the first reopened snapshot is restored');
  await close(reopened);
  assert.deepEqual(h.take(), []);
  compiled.verifyInputs();
});

test('compiled worker session bridges match the JVM session reference', t => {
  const input = frozenInputs();
  input.externals['embedding/graphics'] = graphics;
  input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.importTargets['contracts/graphics.d.deal'] = {};
  const { entry } = artifactExports(run(input));
  const { entry: reference } = jvmFacts(t, input, dealui);
  const frame = current => [current.visible, current.previous, current.delta];
  function sampleFrames(bridge) {
    const visibility = bridge.bridgeFrameVisibility.$f;
    const sample = bridge.bridgeFrameSample.$f;
    const hidden = visibility(false);
    assert.equal(sample(hidden, 100), hidden);
    let current = visibility(true);
    const frames = [frame(hidden), frame(current)];
    for (const now of [100, 116.5, 116.5, 90, 93]) {
      current = sample(current, now);
      frames.push(frame(current));
    }
    frames.push(frame(sample(visibility(false), 1000)), frame(sample(visibility(true), 2000)));
    return frames;
  }
  const frames = sampleFrames(entry);
  assert.deepEqual(frames, sampleFrames(reference));
  assert.deepEqual(frames, [[false, -1, -1], [true, -1, -1], [true, 100, 0], [true, 116.5, 16.5],
    [true, 116.5, 0], [true, 90, 0], [true, 93, 3], [false, -1, -1], [true, 2000, 0]]);

  function failure(call) {
    try { call(); } catch (error) { return [error.$dealCode ?? error.name, error.message]; }
    assert.fail('Expected a session bridge to reject its input');
  }
  for (const visible of [false, true]) {
    for (const time of [-1, NaN, Infinity, -Infinity]) {
      const invalid = bridge => failure(() => bridge.bridgeFrameSample.$f(bridge.bridgeFrameVisibility.$f(visible), time));
      const error = invalid(entry);
      assert.deepEqual(error, invalid(reference));
      assert.deepEqual(error, ['UI3006', 'Invalid frame time']);
    }
  }

  for (const [text, expected] of [['0', 0], ['-0', -0], [' \t\n-12.5\r ', -12.5], ['2E-3', 0.002], ['1e+2', 100]]) {
    const actual = entry.bridgePayloadNumber.$f(text);
    assert.equal(actual, reference.bridgePayloadNumber.$f(text), JSON.stringify(text));
    assert.equal(actual, expected, JSON.stringify(text));
  }
  for (const text of ['', '+1', '.1', '01', '1e+', '0x10', 'NaN', 'Infinity', '\u00a01', '"1"', 'null', 'true', '[]', '{}', '1e999']) {
    assert.deepEqual(failure(() => entry.bridgePayloadNumber.$f(text)),
      failure(() => reference.bridgePayloadNumber.$f(text)), JSON.stringify(text));
  }
});

test('real external nominal completion uses selected declaration and application provider bytes', t => {
  const input = withGraphics();
  const key = 'ui.values';
  input.modules.experience = 'import * as fmt from "./ui/values";\n' + input.modules.experience
    .replace('return {value: action.pointer.id};', 'return {value: action.pointer.id + fmt.addend()};');
  input.modules[key] += '\nexport function addend(): number { return 11; }\n';
  input.importTargets['experience.deal']['./ui/values'] = 'ui/values.deal';
  const reply = run(input, effectView);
  const { entry } = artifactExports(reply);
  compareJvm(t, input, effectView, reply, entry);
  assert.equal(entry.checkHandlerCount.$f(), 2);
  const sample = entry.checkAction_1.$f();
  assert.equal(sample.slot, -1);
  const pointer = sample.nominal1.pointer;
  assert.deepEqual([pointer.phase, pointer.id, pointer.x, pointer.y], ['12', 1, 1, 1]);
  assert.equal(entry.nextState.$f(entry.bridgeInitialState.$f(), sample).value, 12);
});

test('compiler facts preserve source import and field order, not incidental text or registry entries', t => {
  const input = frozenInputs(`import * as fmt from "./ui/values";
import * as graphics from "embedding/graphics";
// import * as ignored from "host/comment";
export class AppState { z: string; value: number; a?: boolean; }
export class Change { value: number; }
export function initialState(): AppState { return {z:"import host/string", value:3}; }
// @ui-update
export function change(state: AppState, action: Change): AppState { return {z:state.z, value:action.value}; }
`);
  input.externals['embedding/graphics'] = graphics;
  input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.entryDeclarationSpecifiers['contracts/graphics.d.deal'] = 'embedding/graphics';
  input.importTargets['experience.deal'] = { './ui/values': 'ui/values.deal', 'embedding/graphics': 'contracts/graphics.d.deal' };
  input.importTargets['contracts/graphics.d.deal'] = {};
  const base = run(input);
  const baseDigest = compareJvm(t, input, dealui, base, artifactExports(base).entry);
  // An unused supplied declaration does not masquerade as an application import,
  // but it must contribute to the emitted bridge digest.
  input.externals['host/unused'] = 'export function unused(): Promise<number>;\r\n';
  input.externalSourceFiles['host/unused'] = 'contracts/unused.d.deal';
  input.importTargets['contracts/unused.d.deal'] = {};
  const added = run(input);
  const addedDigest = compareJvm(t, input, dealui, added, artifactExports(added).entry);
  assert.notEqual(addedDigest, baseDigest);
  assert.deepEqual(added.compilerFacts, base.compilerFacts);
  input.externals['host/unused'] += '// Distinct declaration bytes: café 🛰\r\n';
  const edited = run(input);
  const editedDigest = compareJvm(t, input, dealui, edited, artifactExports(edited).entry);
  assert.notEqual(editedDigest, addedDigest);
  assert.deepEqual(edited.compilerFacts, added.compilerFacts);
  assert.equal(edited.checkpointSchemaJs, added.checkpointSchemaJs);
  input.pack += '\n// Distinct issued pack bytes.\n';
  const reply = run(input);
  const changedDigest = compareJvm(t, input, dealui, reply, artifactExports(reply).entry);
  assert.notEqual(changedDigest, editedDigest);
  assert.deepEqual(reply.compilerFacts.imports, ['./ui/values', 'embedding/graphics']);
  assert.deepEqual(reply.compilerFacts.declarations, ['z', 'value', 'a']);
  assert.notEqual(reply.compilerFacts.issuedPackDigest, edited.compilerFacts.issuedPackDigest);
});

test('payload consumption agrees with the actual JVM rule for lowered events', t => {
  const logic = `export class Row { id: number; }
export class AppState { value: number; rows: Row[]; }
export class Change { value: number; }
export class Back {}
export function initialState(): AppState { return {value:3, rows:[]}; }
// @ui-update
export function change(state: AppState, action: Change): AppState { return state; }
// @ui-update
export function back(state: AppState, action: Back): AppState { return state; }
`;
  const field = fields => `ui.NumberField(label:"Value",value:state.value,minimum:0,maximum:99,onChange:action app.Change {${fields}})`;
  const back = 'ui.BackHandler(onBack:action app.Back {})';
  const head = 'import * as app from "./experience";\nimport * as ui from "./platform.dealui-pack";\n';
  const rootView = body => '// @ui-root\nexport view Panel(state: app.AppState): View { ui.Column() { ' + body + ' ' + back + ' } }';
  const cases = [
    ['direct', field('value:payload'), '', true],
    ['empty', field(''), '', false],
    ['constant', field('value:1'), '', false],
    ['state-only', field('value:state.value'), '', false],
    ['binary', field('value:payload + 1'), '', true],
    ['unary', field('value:-payload'), '', true],
    ['scope', 'Inner(state:state)', 'view Inner(state: app.AppState): View { '+field('value:1')+' }\n', false],
    ['then', 'When(true) { '+field('value:1')+' } Else { '+field('value:payload')+' }', '', false],
    ['else', 'When(true) { '+field('value:payload')+' } Else { '+field('value:1')+' }', '', false],
    ['each', 'ForEach(state.rows, row: app.Row, key: row.id) { '+field('value:row.id')+' }', '', false],
    ['each-payload', 'ForEach(state.rows, row: app.Row, key: row.id) { '+field('value:payload')+' }', '', true],
    ['omitted optional field', field(''), '', false],
  ];
  for (const [name, body, prefix, valid] of cases) {
    const action = name === 'empty' ? 'class Change {}' : name === 'omitted optional field'
      ? 'class Change { value?: number; }' : 'class Change { value: number; }';
    const input = frozenInputs(logic.replace('class Change { value: number; }', action));
    input.externals['embedding/graphics'] = graphics;
    input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
    input.importTargets['contracts/graphics.d.deal'] = {};
    const view = head + prefix + rootView(body);
    const expected = jvmFacts(t, input, view, true);
    assert.equal(expected === null, valid, name);
    const reply = run(input, view);
    const expectedStage = valid ? 'checked-artifacts'
      : (name === 'omitted optional field' ? 'checked-source-rejected' : 'checked-refused');
    assert.equal(reply.stage, expectedStage, name);
    // JVM allows omission of an optional action field; this pinned native UI
    // checker requires exact field names and rejects it as an owned view range.
    if (name === 'omitted optional field') {
      uiSourceRejected(reply, 'experience.dealui', view,
        /Arguments must exactly match declared names/);
      continue;
    }
    if (!valid) assert.equal(reply.reason, 'payload-unconsumed', name + ': ' + reply.detail);
    if (valid) artifactExports(reply);
    else {
      refused(reply, /PAYLOAD_UNCONSUMED NumberField.onChange/, 'payload-unconsumed');
      assert.equal(reply.detail, expected.slice(0, 512), name);
    }
  }
});

test('payload refusal avoids spelling lossy pack types while matching the JVM decision', t => {
  const numberField = 'component NumberField(props: NumberFieldProps): View { event onChange(payload: number);';
  assert.ok(pack.includes(numberField));
  const view = dealui.replace('value:payload', 'value:1');
  assert.notEqual(view, dealui);
  for (const [annotation, jvmType] of [['number[][]', 'number[][]'], ['unknown | null', 'unknown'],
    ['number[] | null', 'number[] | null']]) {
    const input = frozenInputs();
    input.externals['embedding/graphics'] = graphics;
    input.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
    input.importTargets['contracts/graphics.d.deal'] = {};
    input.pack = pack.replace(numberField, numberField.replace('payload: number', 'payload: ' + annotation));
    const expected = jvmFacts(t, input, view, true);
    assert.match(expected, /^PAYLOAD_UNCONSUMED NumberField\.onChange:/, annotation);
    const jvmGuidance = 'This event supplies ' + jvmType + ';';
    assert.ok(expected.includes(jvmGuidance), expected);
    const reply = run(input, view);
    refused(reply, /PAYLOAD_UNCONSUMED NumberField\.onChange/, 'payload-unconsumed');
    assert.equal(reply.detail, expected.replace(jvmGuidance, 'This event supplies a payload of the declared event type;')
      .slice(0, 512), annotation);
  }
});

test('checked worker refuses recognized effect policies and failure mappers before project compilation', t => {
  // Adapt UiJsEffectPolicyTest and UiJsFailureActionTest from the frozen JVM
  // reference: their no-payload Button contract avoids the separate payload gate.
  const policy = `export class State {n: number;}
export class Go {operation: string; key: string; delay: number; mode: string;}
export class Done {}
export class EffectCommand {operation: string; key: string; delayMillis: number; cancellationMode: string;}
export function initialState(): State {return {n: 0};}
// @ui-update
export function go(state: State, action: Go): State {return {n: state.n + 1};}
// @ui-effect
export async function work(state: State, action: Go): Promise<Done> {return {};}
// @ui-effect-policy
export function policy(state: State, action: Go): EffectCommand {return {operation: action.operation, key: action.key, delayMillis: action.delay, cancellationMode: action.mode};}
// @ui-update
export function done(state: State, action: Done): State {return {n: 10};}
`;
  const failure = `export class State {n: number;}
export class Go {}
export class Done {}
export class Failed {message: string;}
export function initialState(): State {return {n: 0};}
// @ui-update
export function go(state: State, action: Go): State {return {n: 1};}
// @ui-effect
export async function work(state: State, action: Go): Promise<Done> {throw {name: "Failure", message: "injected"};}
// @ui-effect-failure
export function failure(state: State, action: Go, message: string): Failed {return {message: message};}
// @ui-update
export function done(state: State, action: Done): State {return {n: 10};}
// @ui-update
export function failed(state: State, action: Failed): State {return {n: 99};}
`;
  const customPack = 'export class Props {click: Action;}export component Button(props: Props): View {event click;}';
  const viewFor = fields => 'import * as app from "./experience";import * as ui from "./platform.dealui-pack";\n// @ui-root\nexport view Root(state: app.State): View {ui.Button(click: action app.Go {' + fields + '})}';
  const fields = 'operation: "start", key: "x", delay: 0, mode: "replace"';
  const fixtures = [
    ['policy', policy, viewFor(fields), {policies:1, failures:0}],
    ['failure without command', failure, viewFor(''), {policies:0, failures:1}],
    ['failure with command', failure + 'export class EffectCommand {operation: string; key: string; delayMillis: number; cancellationMode: string;}\n', viewFor(''), {policies:0, failures:1}],
  ];
  for (const [name, source, view, counts] of fixtures) {
    const input = frozenInputs(source);
    input.pack = customPack;
    const expected = jvmFacts(t, input, view);
    assert.deepEqual(expected.effectHandlers, counts, name);
    const reply = run(input, view);
    if (name === 'failure without command') {
      // Pinned native generator requires EffectCommand even for a lone failure
      // mapper, unlike the JVM. It is an owned application diagnostic.
      uiSourceRejected(reply, 'experience.deal', source,
        /EffectCommand must be declared by the application/);
    } else {
      refused(reply, /^This session host does not yet support effect policies or failure mappers$/, 'unsupported-effect-handlers');
    }
  }
});

test('relative nominal fields refuse digest generation with the relative worker application path', () => {
  const input = frozenInputs('import * as model from "./models";\n' + app
    + '\nclass Private { row?: model.Row; }\n');
  input.modules.models = 'export class Row { value: number; }\n';
  input.sourceFiles.models = 'models.deal';
  input.importTargets['experience.deal']['./models'] = 'models.deal';
  input.importTargets['models.deal'] = {};
  refused(run(input), /Bridge schema requires an absolute application path for relative nominal import: \.\/models/);
});

test('selected framework bytes are used both in original modules and flattened entry', () => {
  const input = frozenInputs();
  input.modules['ui.core'] += '\nexport function frameworkMarker(): number { return 17; }\n';
  input.modules['ui.reconcile'] += '\nexport function frameworkConsumer(): number { return core.frameworkMarker(); }\n';
  const reply = run(input);
  artifactExports(reply);
  assert.match(reply.artifacts.find(m => m.modulePath === 'experience_entry').js, /frameworkConsumer/);
  assert.match(reply.artifacts.find(m => m.modulePath === 'ui.reconcile').js, /frameworkConsumer/);
  input.modules['alternate.core'] = input.modules['ui.core'];
  input.sourceFiles['alternate.core'] = 'alternate/core.deal';
  input.importTargets['alternate/core.deal'] = {};
  input.frameworkModules.core = 'alternate/core.deal';
  refused(run(input), /Inconsistent flattened framework import/);
  input.frameworkModules.core = 'ui/core.deal';
  input.importTargets['ui/reconcile.deal']['./core'] = 'alternate/core.deal';
  refused(run(input), /Import provider mismatch/);
  input.importTargets['ui/reconcile.deal']['./core'] = 'ui/core.deal';
  input.modules['ui.reconcile'] = input.modules['ui.reconcile'].replace('core.frameworkMarker()', 'core .frameworkMarker()');
  refused(run(input), /Unsupported flattened framework namespace reference/);
});

test('session bridges use the selected session source and refuse an incompatible target', () => {
  const input = frozenInputs();
  const original = input.modules['ui.session'];
  input.modules['alternate.session'] = original.replace('return value;', 'return value + 1;')
    .replace('previous:-1,delta:-1', 'previous:-2,delta:-3');
  input.sourceFiles['alternate.session'] = 'alternate/session.deal';
  input.importTargets['alternate/session.deal'] = {};
  input.frameworkModules.session = 'alternate/session.deal';
  const { entry } = artifactExports(run(input));
  assert.equal(entry.bridgePayloadNumber.$f('12'), 13);
  assert.equal(entry.bridgeFrameVisibility.$f(false).delta, -3);
  input.modules['alternate.session'] = original.replace('export function payloadNumber', 'function payloadNumber');
  refused(run(input), /Invalid checked session bridge target: alternate\/session\.deal -> payloadNumber/);
});

test('session bridge opt-in refuses source masking and potentially captured flattened references', () => {
  const input = frozenInputs();
  const original = input.modules['ui.session'];
  // The raw template bytes differ from the parser's directive-masked source.
  input.modules['ui.session'] = original.replace('JSON.parse(text)',
    'JSON.parse(text === `payload\n// @ui-update\n` ? "11" : "22")');
  refused(run(input), /^Unsupported masked framework source: ui\/session\.deal$/);
  input.modules['ui.core'] += '\nexport function selectedValue(): number { return 11; }\n';
  input.modules['ui.session'] = 'import * as core from "./core";\n' + original
    + '\nexport function probeShadow(selectedValue: () => number): string { return `🛰 ${core.selectedValue()}`; }\n';
  input.importTargets['ui/session.deal']['./core'] = 'ui/core.deal';
  refused(run(input), /^Potential shadowing of flattened framework member: ui\/session\.deal -> selectedValue$/);
});

test('rejects mismatched application/declaration identities and missing or surplus edges', () => {
  const input = withGraphics();
  refused(run(input, dealui, app), /application, pack or unit inventory/);
  input.entryDeclarationSpecifiers['contracts/graphics.d.deal'] = 'host/other';
  refused(run(input), /Entry declaration provider mismatch/);
  input.entryDeclarationSpecifiers = {};
  uiSourceRejected(run(input, effectView), 'experience.deal', input.modules.experience,
    /Missing nominal declaration/);
  input.importTargets['experience.deal']['embedding/graphics'] = 'ui/core.deal';
  refused(run(input), /Import provider mismatch/);
  input.importTargets['experience.deal']['embedding/graphics'] = 'contracts/graphics.d.deal';
  input.importTargets['experience.deal']['./unused'] = 'ui/core.deal';
  refused(run(input), /Unused import selection/);
});

test('no registry-only fallback or generated-entry dependency', () => {
  const input = withGraphics();
  input.hostDecls = input.externals;
  input.externals = {};
  input.externalSourceFiles = {};
  input.entryDeclarationSpecifiers = {};
  delete input.importTargets['contracts/graphics.d.deal'];
  refused(run(input), /Import provider mismatch/);
  const stale = frozenInputs('import * as gen from "./experience_entry";\n' + app);
  stale.importTargets['experience.deal']['./experience_entry'] = 'experience_entry.deal';
  refused(run(stale), /Import provider mismatch/);
  const legacyAssets = { pack, framework, hostDecls: { 'embedding/graphics': graphics }, std: {} };
  refused(run(legacyAssets, dealui, app), /Expected object: modules/);
});

test('preserves full source v3 diagnostics and projects strict UI errors with exact source', () => {
  const bad = app + Array.from({ length: 36 }, (_, i) =>
    `\nfunction f${i}(): number { return missing${i}; }`).join('');
  const reply = run(frozenInputs(bad));
  assert.equal(reply.stage, 'checked-source-rejected');
  assert.equal(reply.diagnostics.version, 3);
  assert.equal(reply.diagnostics.status, 'rejected');
  assert.ok(reply.diagnostics.diagnostics.length >= 36);
  assert.equal(Object.hasOwn(reply.diagnostics, 'truncated'), false);
  assert.equal(Object.hasOwn(reply, 'artifacts'), false);
  assert.equal(reply.diagnostics.files.length, 1);
  assert.equal(reply.diagnostics.files[0].file, 'experience.deal');
  assert.equal(reply.diagnostics.files[0].revision,
    DiagnosticOccurrence.sourceRevision('experience.deal', bad));
  for (const diag of reply.diagnostics.diagnostics) {
    assert.equal(reply.diagnostics.files[diag.range.file].file, 'experience.deal');
    assert.ok(diag.responsibility);
  }
  const invalidView = dealui.replace('state.value', 'state.missing');
  assert.notEqual(invalidView, dealui);
  uiSourceRejected(run(frozenInputs(), invalidView), 'experience.dealui', invalidView, /missing/);
});

test('bounds and invalid outer ids fail before compilation', () => {
  const input = frozenInputs();
  refused(run(input, ''), /input limit/, 'input-bounds');
  input.pack += '🙂'.repeat(66000);
  refused(run(input), /input limit/, 'input-bounds');
  assert.throws(() => compileCheckedWorkerRequest('{"reqId":0}'), /request id/);
});

test('legacy generation still runs independently without checked exports', () => {
  // The legacy worker still owns its historical `app` identity. Adapt only
  // this legacy control; checked inputs use the frozen `experience` identity.
  const legacyDealui = dealui.replace('"./experience"', '"./app"');
  const legacy = JSON.parse(compileCandidateWire(app, legacyDealui,
    JSON.stringify({ pack, framework, hostDecls: {}, std: {}, runtime })));
  assert.equal(legacy.stage, 'compiled');
  assert.equal(legacy.result.diagnostics.status, 'accepted');
  assert.equal(legacy.result.internalError, null);
  assert.doesNotMatch(legacy.result.source, /export function (?:check(?:HandlerCount|Action_)|bridgeSchemaDigest|bridgePayloadNumber|bridgeFrameVisibility|bridgeFrameSample)/);
  const bad = JSON.parse(compileCandidateWire(app, legacyDealui.replace('state.value', 'state.missing'),
    JSON.stringify({ pack, framework, hostDecls: {}, std: {}, runtime })));
  assert.equal(bad.stage, 'ui-failed');
  assert.ok(bad.diagnostics.length > 0);
});
