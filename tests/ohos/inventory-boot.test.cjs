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

// Production bridge + actual freshly emitted generation factories + production ArkTS
// handler. The only stub here is the injected transport and host identity service.
const { deal: candidateCompiler } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(candidateCompiler, 'arkts/host-loader.cjs'));
const handlerPath = path.join(__dirname, '../../ohos/embedding/src/main/ets/GenerationTransport.ets');
const handlerModule = { exports: {} };
vm.compileFunction(transpileSource(fs.readFileSync(handlerPath, 'utf8'), handlerPath), ['module','exports'])(handlerModule, handlerModule.exports);
const { GenerationHandler, GenerationTransportFailure } = handlerModule.exports;
const tick = () => new Promise(resolve => setImmediate(resolve));
const frozenConfig = {target:'screen', clockIntervalMs:1000, clockToleranceMs:1500};
const contract = {module:'host/example', description:'Read labels', version:1, functions:[{
  name:'readLabels',description:'Read labels',parameters:[{name:'query',type:wire('string')}],
  result:{...wire('array'),element:wire('string')}
}]};
function generationHarness(injectedContracts = true) {
  const calls = [], events = [], replies = [], results = [];
  const h = harness(c => {
    const init = c.protocolInitialize;
    c.protocolInitialize = (f, e, input) => init(f,e,{...input,contracts:injectedContracts ? [contract] : input.contracts});
    c.__mechanism = (fn,args) => JSON.stringify(fn === 'refresh' ? {ok:true,value:[]} : {ok:false,code:'UNSUPPORTED_MECHANISM',message:fn});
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
  async function pump({deliver=true}={}) {
    await tick(); c.__bridgeTake(); await tick();
    for (;;) {
      const event = c.__generationTake(); if (event===null) break;
      events.push(plain(event));
      if(event.kind==='dispatch') handler.handle(event.owner,event.ticket,event.json);
    }
    await tick();
    if(deliver) for(const reply of replies.splice(0)) c.__generationDeliver(reply.owner,reply.ticket,reply.json);
    await tick();
  }
  async function until(count) {
    for(let i=0;i<16 && calls.length<count;i++) await pump();
    assert.equal(calls.length,count);
  }
  const whole = {content:'{"classification":"whole","reason":"Explicit drawing"}',finish:'stop',refusal:''};
  return {h,c,calls,events,replies,results,request,generate,pump,until,whole,invoke};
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
