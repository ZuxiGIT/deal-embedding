'use strict';
// Ordinary numeric fixture through the actual checker page assets and owner.
// Node supplies only Web resource/port/process events: not device containment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, ui, embedding: root, read } = require('../../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const ets = 'ohos/embedding/src/main/ets/';
const checked = 'ohos/checked-worker/';
const renderer = require('../../tools/fixtures/renderer-contract.js')('screen');
const projections = new Map([
  ['prop-constraints.json', JSON.stringify(renderer.constraints)],
  ['card-profile.json', JSON.stringify(renderer.card)],
  ['prop-declarations.json', JSON.stringify(renderer.declarations)]
]);
const [app, view] = read(path.join(root, 'tests/android/TargetTransportChecks.kt')).split('"""')
  .filter((_, index) => index === 1 || index === 3).map(text => text.trim() + '\n');
const framework = Object.fromEntries(fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal'))
  .map(file => [file.slice(0,-5), read(path.join(ui,'ui',file))]));
const pack = read(path.join(root,'ui/platform.dealui-pack'));
const runtime = read(path.join(deal,'deal/runtime.js'));
function stageCandidate() {
  const input = {modules:{experience:app}, sourceFiles:{experience:'experience.deal'}, externals:{},
    externalSourceFiles:{}, frameworkModules:{}, importTargets:{'experience.deal':{}}, entryDeclarationSpecifiers:{}, pack};
  for (const [name, text] of Object.entries(framework)) {
    const file = `ui/${name}.deal`;
    input.modules['ui.'+name] = text;
    input.sourceFiles['ui.'+name] = file;
    input.frameworkModules[name] = file;
    input.importTargets[file] = {};
  }
  input.importTargets['ui/reconcile.deal']['./core'] = 'ui/core.deal';
  const { compileCheckedWorkerRequest } = load(checked+'CheckedCompileWorkerWire.ets');
  const { stageSuppliedCandidate } = load(checked+'CheckedCandidateStage.ets');
  const { resultJson } = JSON.parse(compileCheckedWorkerRequest(JSON.stringify({reqId:'numeric', deal:app, dealui:view, assets:JSON.stringify(input)})));
  const staged = stageSuppliedCandidate('numeric','screen',app,view, JSON.stringify({runtime,framework,pack,std:{},hostDecls:{}}),projections,resultJson);
  assert.ok(staged.candidate, staged.checkerReplyJson);
  return staged.candidate;
}
// Deterministic host deadlines; the page port still delivers in microtasks.
const timers = new Map();
let timerId = 0;
const globals = { console:{info(){}}, RenderExitReason:{ProcessWasKilled:1},
  setTimeout(callback, delay) { timers.set(++timerId,{callback,delay}); return timerId; },
  clearTimeout(id) { timers.delete(id); }
};
function elapse(delay) {
  const ids = [...timers.keys()].filter(id => timers.get(id).delay === delay);
  assert.ok(ids.length > 0);
  for (const id of ids) {
    const timer = timers.get(id);
    if (timers.delete(id)) timer.callback();
  }
}
const cache = new Map();
let platform;
function load(relative) {
  if (cache.has(relative)) return cache.get(relative);
  const file = path.join(root,relative);
  let text = read(file);
  if (relative.endsWith('/ExecutionWeb.ets')) text = text.split('\n@Component\n')[0];
  const module = {exports:{}};
  vm.compileFunction(transpileSource(text,file), ['require','module','exports', ...Object.keys(globals)])(specifier => {
    if (specifier === './Protocol') return load(ets+'Protocol.ts');
    if (specifier === './CompileWorkerWire') return load(ets+'CompileWorkerWire.ets');
    if (specifier === './PayloadConsumption') return load(checked+'PayloadConsumption.ets');
    if (specifier === './CheckedCandidateStage') return load(checked+'CheckedCandidateStage.ets');
    if (specifier === './ExecutionWeb') return load(ets+'ExecutionWeb.ets');
    if (specifier === '@ohos.web.webview') return {default:platform};
    if (specifier === '@ohos.util') return {default:{TextEncoder:class {encodeInto(text){return new TextEncoder().encode(text);}}}};
    const prefix = './deal-compiler/';
    assert.ok(specifier.startsWith(prefix),specifier);
    return require(path.join(deal,'arkts/src',specifier.slice(prefix.length)+'.ets'));
  },module,module.exports,...Object.values(globals));
  cache.set(relative,module.exports);
  return module.exports;
}
const candidate = stageCandidate();
const generated = path.join(root,'ohos/embedding/src/main/resources/rawfile/generated');
const assets = new Map([
  ['bootstrap.html',path.join(root,'tools/ohos/web/bootstrap.html')],
  ['checkpoint.js',path.join(ui,'runtime-js/checkpoint.js')],
  ['checking-adapter.js',path.join(root,checked,'checking-adapter.js')],
  ...['sandbox','persisted-copy','text-pattern','renderer-admission','checking-session'].map(name =>
    [name+'.js',path.join(root,'android/assets/embedding/bindings',name+'.js')])
].map(([name, source]) => {
  const bytes = fs.readFileSync(path.join(generated,name));
  assert.deepEqual(bytes,fs.readFileSync(source),name);
  return [name,bytes.toString('utf8')];
}));
let owner;
let bind;
class Port {
  onMessageEvent(handler){this.onmessage = event => handler(event.data);}
  postMessageEvent(raw){this.postMessage(raw);}
  postMessage(raw){queueMicrotask(() => this.peer.onmessage?.({data:raw}));}
  close(){this.closed = true;}
}
class ResourceResponse {
  setResponseData(data){this.data=data;}
  setResponseCode(code){this.code=code;}
  setReasonMessage(){} setResponseMimeType(){} setResponseEncoding(){} setResponseHeader(){} setResponseIsReady(){}
}
let mode = 0;
platform = {RenderProcessMode:{MULTIPLE:1},WebviewController: class {
  static setRenderProcessMode(value){mode=value;}
  static getRenderProcessMode(){return mode;}
  createWebMessagePorts(){const a=new Port(), b=new Port(); a.peer=b;b.peer=a;return [a,b];}
  postMessage(raw, ports, origin){bind({data:raw,ports,origin,isTrusted:true,source:null});}
  terminateRenderProcess(){return true;}
}};
globals.WebResourceResponse = ResourceResponse;
const {CheckedExecutionOwner, configureCheckingRenderer} = load(checked+'CheckedExecutionOwner.ets');
const {NativeOwner} = load(ets+'ExecutionWeb.ets');
const origin = 'https://deal-arkweb.invalid';
function mount() {
  configureCheckingRenderer();
  owner = new CheckedExecutionOwner(1,candidate,assets,()=>{});
  assert.ok(!(owner instanceof NativeOwner));
  assert.equal(owner.session, undefined);
  const window = {addEventListener(name,handler){assert.equal(name,'message');bind=handler;}};
  window.top=window;
  const realm = vm.createContext({window,location:{href:origin+'/bootstrap.html',origin},MessagePort:Port,TextEncoder});
  function receive(name) {
    const response = owner.route({getRequestUrl:()=>origin+'/'+name, getRequestMethod:()=>'GET', isMainFrame:()=>name==='bootstrap.html'});
    assert.equal(response.code,200);
    return Buffer.from(response.data).toString('utf8');
  }
  assert.equal(owner.navigation({getRequestUrl:()=>origin+'/bootstrap.html',getRequestMethod:()=>'GET',isMainFrame:()=>true}),false);
  owner.begin(origin+'/bootstrap.html');
  const html = receive('bootstrap.html');
  for (const [, name] of html.matchAll(/src="\/([^\"]+)"/g)) vm.runInContext(receive(name),realm);
  owner.end(origin+'/bootstrap.html');
  return owner;
}
function control(report) {
  assert.equal(report.ok,true,report.diagnostics);
  assert.equal(report.providerCalls,0);
  assert.equal(report.handlers,1);
  const props=JSON.parse(report.tree).children.find(n=>n.component==='ui.NumberField').props;
  return {value:props.find(p=>p.name==='value').numberValue,slot:props.find(p=>p.name==='onChange').actionSlot};
}
test('real checked numeric startup, two synthetic handlers, and a numeric event; cleanup observed separately', async () => {
  const h=mount();
  const first=control(JSON.parse(await h.step('numeric','start',0,'null')));
  assert.equal(first.value,3);
  for(let i=0;i<2;i++) assert.equal(control(JSON.parse(await h.step('numeric','handler',0,'null'))).value,1);
  const changed=control(JSON.parse(await h.step('numeric','event',first.slot,'9')));
  assert.equal(changed.value,9);
  const closed=h.retire('numeric');
  assert.equal(h.terminationAccepted,true);
  assert.equal(h.exitObserved,false);
  assert.equal(h.live,false);
  h.exited(1);
  await closed;
  const disposal = h.waitDisposed();
  h.disposed();
  await disposal;
  assert.equal(h.componentDisposed,true);
  assert.equal(h.ports.length,0);
  const fresh=mount();
  assert.equal(control(JSON.parse(await fresh.step('numeric','start',0,'null'))).value,3);
  const done=fresh.retire('numeric');fresh.exited(1);await done;fresh.disposed();
  assert.equal(timers.size,0);
});

test('no start in single-process mode; a missing exit cannot settle successful cleanup', async () => {
  mode=0;
  assert.throws(() => new CheckedExecutionOwner(1,candidate,assets,()=>{}), /requires MULTIPLE/);
  const h=mount();
  assert.equal(control(JSON.parse(await h.step('numeric','start',0,'null'))).value,3);
  const retire=h.retire('numeric');
  assert.equal(h.terminationAccepted,true);
  elapse(5000);
  await assert.rejects(retire,/CLEANUP: renderer exit not observed/);
  const disposal=h.waitDisposed();
  elapse(5000);
  await assert.rejects(disposal,/CLEANUP: Web component disposal not observed/);
  h.disposed();
  assert.equal(timers.size,0);
});

test('pending step deadline remains an operational failure after observed cleanup', async () => {
  const h=mount();
  assert.equal(control(JSON.parse(await h.step('numeric','start',0,'null'))).value,3);
  h.ports[1].postMessageEvent = () => {}; // no reply from the platform
  const handler=h.step('numeric','handler',0,'null');
  elapse(5000);
  await assert.rejects(handler,/Checking step deadline/);
  const retire=h.retire('numeric');
  h.exited(1);
  await assert.rejects(retire,/Checking step deadline; renderer exit observed/);
  h.disposed();
  await h.waitDisposed();
  assert.equal(timers.size,0);
});
