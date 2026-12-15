'use strict';
// Strict Deal UI failures are projected through the current DEAL v3 adapter
// with the exact submitted source pair. Only genuine source ranges in the
// submitted application or view become private supplied-source rejections.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(file, 'utf8');

function dependency(name, marker, candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(path.join(candidate, marker))) return path.resolve(candidate);
  }
  throw new Error('Cannot locate ' + name + ' checkout; set DEAL_NATIVE_' +
    (name === 'deal' ? 'COMPILER' : 'UI') + '_ROOT');
}
const deal = dependency('deal', 'arkts/host-loader.cjs', [
  process.env.DEAL_NATIVE_COMPILER_ROOT,
  path.resolve(root, '../deal'),
  path.resolve(root, 'dependencies/deal')
]);
const ui = dependency('ui', 'ui/core.deal', [
  process.env.DEAL_NATIVE_UI_ROOT,
  path.resolve(root, '../ui'),
  path.resolve(root, 'dependencies/deal-ui')
]);
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const { DiagnosticOccurrence } = require(path.join(deal,
  'arkts/src/diagnostics/diagnostic-occurrence.ets'));
const { UiChecker } = require(path.join(deal, 'arkts/src/dealui/checker.ets'));

const cache = new Map();
function load(relative) {
  const file = path.join(root, 'ohos', relative);
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  vm.compileFunction(transpileSource(read(file), file), ['require', 'module', 'exports'])(specifier => {
    if (specifier === './CompileWorkerWire') return load('embedding/src/main/ets/CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load('checked-worker/PayloadConsumption.ets');
    if (specifier === './Protocol') {
      const protocol = path.join(root, 'tools/ohos/bridge/Protocol.ts');
      const loaded = { exports: {} };
      vm.compileFunction(transpileSource(read(protocol), protocol), ['module', 'exports'])(
        loaded, loaded.exports);
      return loaded.exports;
    }
    const prefix = './deal-compiler/';
    assert.ok(specifier.startsWith(prefix), specifier);
    return require(path.join(deal, 'arkts/src', specifier.slice(prefix.length) + '.ets'));
  }, module, module.exports);
  return module.exports;
}

const { compileCheckedWorkerRequest } = load('checked-worker/CheckedCompileWorkerWire.ets');
const { stageSuppliedCandidate } = load('checked-worker/CheckedCandidateStage.ets');
const [app, dealui] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
const pack = read(path.join(root, 'ui/platform.dealui-pack'));
const runtime = read(path.join(deal, 'deal/runtime.js'));
const framework = Object.fromEntries(fs.readdirSync(path.join(ui, 'ui'))
  .filter(name => name.endsWith('.deal')).sort().map(file => [file.slice(0, -5), read(path.join(ui, 'ui', file))]));

function frozenInputs(source) {
  const input = { modules: { experience: source }, sourceFiles: { experience: 'experience.deal' },
    externals: {}, externalSourceFiles: {}, frameworkModules: {},
    importTargets: { 'experience.deal': {} }, entryDeclarationSpecifiers: {}, pack };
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

function compile(dealSource, viewSource, input = frozenInputs(dealSource)) {
  const reply = JSON.parse(compileCheckedWorkerRequest(JSON.stringify({
    reqId: 'ui-v3', deal: dealSource, dealui: viewSource, assets: JSON.stringify(input)
  })));
  assert.equal(reply.reqId, 'ui-v3');
  return JSON.parse(reply.resultJson);
}

const renderer = require('../../tools/fixtures/renderer-contract.js')('screen');
const projections = new Map([
  ['prop-constraints.json', JSON.stringify(renderer.constraints)],
  ['card-profile.json', JSON.stringify(renderer.card)],
  ['prop-declarations.json', JSON.stringify(renderer.declarations)]
]);
const assets = JSON.stringify({ runtime, framework, pack, std: {}, hostDecls: {} });
function stage(dealSource, viewSource, reply) {
  return stageSuppliedCandidate('private-ui-v3', 'screen', dealSource, viewSource,
    assets, projections, JSON.stringify(reply));
}
const clone = value => JSON.parse(JSON.stringify(value));

function assertSourceRejection(reply, fileName, source) {
  assert.equal(reply.stage, 'checked-source-rejected', JSON.stringify(reply));
  assert.equal(reply.diagnostics.version, 3);
  assert.equal(reply.diagnostics.status, 'rejected');
  assert.equal(Object.hasOwn(reply.diagnostics, 'truncated'), false);
  assert.equal(Object.hasOwn(reply.diagnostics, 'failures'), false);
  assert.deepEqual(reply.diagnostics.files, [{
    file: fileName,
    revision: DiagnosticOccurrence.sourceRevision(fileName, source),
    snapshot: 'current'
  }]);
  assert.ok(reply.diagnostics.diagnostics.length > 0);
  const diagnostic = reply.diagnostics.diagnostics[0];
  assert.equal(diagnostic.severity, 'error');
  assert.equal(diagnostic.responsibility, 'SOURCE_CONTRACT');
  assert.equal(diagnostic.range.file, 0);
  assert.equal(Object.hasOwn(diagnostic.range, 'origin'), false);
  assert.equal(diagnostic.range.offset.length, 2);
  assert.ok(diagnostic.range.offset[0] >= 0);
  assert.ok(diagnostic.range.offset[0] <= diagnostic.range.offset[1]);
  assert.ok(diagnostic.range.offset[1] <= source.length);
}

test('strict UI view rejection uses exact submitted view bytes and stages as a source rejection', () => {
  const invalidView = dealui.replace('state.value', 'state.missing');
  assert.notEqual(invalidView, dealui);
  const reply = compile(app, invalidView);
  assertSourceRejection(reply, 'experience.dealui', invalidView);
  assert.equal(reply.diagnostics.diagnostics[0].code, 'UI2024');
  const staged = stage(app, invalidView, reply);
  assert.equal(staged.candidate, null);
  assert.deepEqual(JSON.parse(staged.checkerReplyJson), {
    accepted: false, candidateId: '', diagnostics: JSON.stringify(reply.diagnostics)
  });
});

test('strict UI application rejection uses exact submitted application bytes and stages as a source rejection', () => {
  const invalidDeal = app.replace('export function change', 'function change');
  assert.notEqual(invalidDeal, app);
  const reply = compile(invalidDeal, dealui, frozenInputs(invalidDeal));
  assertSourceRejection(reply, 'experience.deal', invalidDeal);
  assert.equal(reply.diagnostics.diagnostics[0].code, 'UI2034');
  const staged = stage(invalidDeal, dealui, reply);
  assert.equal(staged.candidate, null);
  assert.deepEqual(JSON.parse(staged.checkerReplyJson), {
    accepted: false, candidateId: '', diagnostics: JSON.stringify(reply.diagnostics)
  });
});

test('stage admits no synthetic, framework, internal, stale or truncated rejection ranges', () => {
  const invalidView = dealui.replace('state.value', 'state.missing');
  const reply = compile(app, invalidView);
  const rejected = value => assert.throws(() => stage(app, invalidView, value),
    /Checked compiler did not produce artifacts|Invalid checked compiler report|Invalid object/);

  // Exact bytes/revision: a different submitted view cannot reuse this report.
  assert.throws(() => stage(app, invalidView + '\n', reply),
    /Checked compiler did not produce artifacts/);

  let forged = clone(reply);
  forged.diagnostics.files[0].revision = '0'.repeat(64);
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.diagnostics[0].range.origin = 'synthetic';
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.files[0].file = 'ui/core.deal';
  forged.diagnostics.files[0].revision = DiagnosticOccurrence.sourceRevision('ui/core.deal', framework.core);
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.files[0].file = 'experience_entry.deal';
  forged.diagnostics.files[0].revision = DiagnosticOccurrence.sourceRevision('experience_entry.deal', app);
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.truncated = true;
  assert.throws(() => stage(app, invalidView, forged), /Invalid checked compiler report/);

  forged = clone(reply);
  forged.diagnostics.failures = [{ reason: 'internal', responsibility: 'COMPILER_CONTRACT', message: 'x' }];
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.status = 'failed';
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.diagnostics[0].range.offset = [0, invalidView.length + 1];
  rejected(forged);

  forged = clone(reply);
  forged.diagnostics.diagnostics[0].severity = 'warning';
  rejected(forged);

  forged = clone(reply);
  delete forged.diagnostics.diagnostics[0].range;
  rejected(forged);
});

test('other owned strict UI rejections also project exact source reports', () => {
  const optionalApp = `export class AppState { value: number; }
export class Change { value?: number; }
export function initialState(): AppState { return {value:3}; }
// @ui-update
export function change(state: AppState, action: Change): AppState { return state; }
`;
  const optionalView = dealui.replace('app.Change {value:payload}', 'app.Change {}');
  assert.notEqual(optionalView, dealui);
  const omitted = compile(optionalApp, optionalView, frozenInputs(optionalApp));
  assertSourceRejection(omitted, 'experience.dealui', optionalView);
  assert.equal(omitted.diagnostics.diagnostics[0].code, 'UI2030');
  assert.match(omitted.diagnostics.diagnostics[0].message, /Arguments must exactly match declared names/);

  const failureApp = `export class State {n: number;}
export class Go {}
export class Done {}
export class Failed {message: string;}
export function initialState(): State {return {n: 0};}
// @ui-update
export function go(state: State, action: Go): State {return {n: 1};}
// @ui-effect
export async function work(state: State, action: Go): Promise<Done> {return {};}
// @ui-effect-failure
export function failure(state: State, action: Go, message: string): Failed {return {message: message};}
// @ui-update
export function done(state: State, action: Done): State {return {n: 10};}
// @ui-update
export function failed(state: State, action: Failed): State {return {n: 99};}
`;
  const failureInput = frozenInputs(failureApp);
  failureInput.pack = 'export class Props {click: Action;}export component Button(props: Props): View {event click;}';
  const failureView = 'import * as app from "./experience";import * as ui from "./platform.dealui-pack";\n'
    + '// @ui-root\nexport view Root(state: app.State): View {ui.Button(click: action app.Go {})}';
  const missingCommand = compile(failureApp, failureView, failureInput);
  assertSourceRejection(missingCommand, 'experience.deal', failureApp);
  assert.equal(missingCommand.diagnostics.diagnostics[0].code, 'UI2042');
  assert.match(missingCommand.diagnostics.diagnostics[0].message,
    /EffectCommand must be declared by the application/);

  const graphics = read(path.join(root, 'api/graphics.d.deal'));
  const graphicsApp = 'import * as graphics from "embedding/graphics";\n' + app
    + `\nexport class Completed { pointer: graphics.Pointer; }
// @ui-effect
export async function complete(state: AppState, action: Change): Promise<Completed> {
  return {pointer: {phase: "up", id: action.value, x: 0, y: 0}};
}
// @ui-update
export function applyCompletion(state: AppState, action: Completed): AppState {
  return {value: action.pointer.id};
}
`;
  const graphicsInput = frozenInputs(graphicsApp);
  graphicsInput.externals['embedding/graphics'] = graphics;
  graphicsInput.externalSourceFiles['embedding/graphics'] = 'contracts/graphics.d.deal';
  graphicsInput.importTargets['experience.deal']['embedding/graphics'] = 'contracts/graphics.d.deal';
  graphicsInput.importTargets['contracts/graphics.d.deal'] = {};
  const effectView = dealui.replace(
    'ui.NumberField(label:"Value",value:state.value,minimum:0,maximum:99,onChange:',
    'ui.Button(text:"Change",value:7,onClick:');
  const missingNominal = compile(graphicsApp, effectView, graphicsInput);
  assertSourceRejection(missingNominal, 'experience.deal', graphicsApp);
  assert.equal(missingNominal.diagnostics.diagnostics[0].code, 'UI2053');
  assert.match(missingNominal.diagnostics.diagnostics[0].message, /Missing nominal declaration/);
});

test('stage accepts the exact directive-masked DEAL revision and rejects stale revisions', () => {
  const invalidDeal = app.replace('export function change', 'function change');
  const reply = compile(invalidDeal, dealui, frozenInputs(invalidDeal));
  assertSourceRejection(reply, 'experience.deal', invalidDeal);
  const masked = UiChecker.parserSource(invalidDeal);
  assert.notEqual(masked, invalidDeal);
  assert.equal(masked.length, invalidDeal.length);
  const canonical = clone(reply);
  canonical.diagnostics.files[0].revision =
    DiagnosticOccurrence.sourceRevision('experience.deal', masked);
  const staged = stage(invalidDeal, dealui, canonical);
  assert.equal(staged.candidate, null);
  assert.deepEqual(JSON.parse(staged.checkerReplyJson), {
    accepted: false, candidateId: '', diagnostics: JSON.stringify(canonical.diagnostics)
  });
  canonical.diagnostics.files[0].revision =
    DiagnosticOccurrence.sourceRevision('experience.deal', masked + ' ');
  assert.throws(() => stage(invalidDeal, dealui, canonical),
    /Checked compiler did not produce artifacts/);
});

test('an unowned UI parse diagnostic still fails closed', () => {
  const input = frozenInputs(app);
  input.pack = 'export class Broken { value: number';
  const reply = compile(app, dealui, input);
  assert.equal(reply.stage, 'checked-refused', JSON.stringify(reply));
  assert.equal(reply.reason, 'ui-diagnostic-v3-unavailable');
  assert.match(reply.detail, /Expected identifier/);
  assert.equal(Object.hasOwn(reply, 'diagnostics'), false);
  assert.throws(() => stage(app, dealui, reply),
    /Checked compile refused: ui-diagnostic-v3-unavailable/);
});
