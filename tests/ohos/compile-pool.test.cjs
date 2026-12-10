const assert=require('node:assert/strict'),test=require('node:test'),path=require('node:path'),vm=require('node:vm');
const {deal,read}=require('../../tools/ohos/compiler.cjs');const {transpileSource}=require(path.join(deal,'arkts/host-loader.cjs'));
function pool() {
  const file = path.resolve(__dirname, '../../ohos/embedding/src/main/ets/EmbeddingHost.ets');
  const source = read(file);
  const classes = source.slice(source.indexOf('class PendingCompile {'), source.indexOf('class CheckerReply {'));
  const methods = source.slice(source.indexOf('  private spawnCompileWorker('), source.indexOf('  private finishChecker('));
  const record = { exports: {} }, clock = { now: () => clock.value, value: 100 };
  const timers = [], cleared = [], state = { failAssets: false, spawnFailures: 0 };
  class FakeWorker {
    constructor() {
      if (state.spawnFailures > 0) { state.spawnFailures--; throw Error('Worker creation failed'); }
      this.jobs = []; this.terminated = false;
    }
    postMessage(text) {
      if (this.failPost) throw Error('Worker is not running');
      this.jobs.push(JSON.parse(text));
    }
    terminate() { this.terminated = true; }
  }
  const code = transpileSource(classes + '\nexport class EmbeddingHost { static COMPILE_TIMEOUT_MS:number=100000;\n' + methods + '\n}', file);
  vm.compileFunction(code, ['module', 'exports', 'jsvmhost', 'worker', 'Date', 'setTimeout', 'clearTimeout', 'console'])(
    record, record.exports, { getCompileAssets() { if (state.failAssets) throw Error('Assets unavailable'); return '{"assets":true}'; } },
    { default: { ThreadWorker: FakeWorker }, ThreadWorker: FakeWorker }, clock,
    callback => { timers.push(callback); return timers.length; }, id => cleared.push(id), { info() {} });
  const host = new record.exports.EmbeddingHost();
  Object.assign(host, { compileWorkers: [], compileActive: ['', '', ''], compileQueue: [], compileRoundRobin: 0,
    compileSeq: 0, compilePending: new Map(), operationTimings: new Map(), replies: [] });
  for (let i = 0; i < 3; i++) host.compileWorkers.push(host.spawnCompileWorker(i));
  host.reply = (...args) => host.replies.push(args); host.finishChecker = () => {};
  return { host, workers: host.compileWorkers, clock, cleared, timers, state };
}
test('all workers run and queued work takes the first available worker',()=>{
 const {host,workers,clock,cleared}=pool();
 for(let i=1;i<=4;i++)host.postCompile(i,'deal-'+i,'view','gen-'+i);
 assert.deepEqual(workers.map(w=>w.jobs.map(j=>j.reqId)),[['c1'],['c2'],['c3']]);assert.deepEqual(host.compileQueue,['c4']);
 assert.deepEqual(Object.keys(workers[0].jobs[0]),['reqId','deal','dealui','assets']);
 assert.equal(Object.hasOwn(workers[0].jobs[0],'checked'),false);
 clock.value=600;host.onCompileReply(JSON.stringify({reqId:'c2',workMs:350,resultJson:'{"stage":"compiled","result":{}}'}));
 assert.deepEqual(workers[1].jobs.map(j=>j.reqId),['c2','c4']);assert.equal(host.compilePending.get('c4').startMs,600);
 assert.equal(host.operationTimings.get(2).workMs,350);assert.equal(host.operationTimings.get(2).queueMs,0);assert.equal(host.operationTimings.get(2).worker,2);assert.ok(cleared.includes(2));
 clock.value=800;host.onCompileReply(JSON.stringify({reqId:'c4',workMs:150,resultJson:'{"stage":"compiled","result":{}}'}));
 assert.equal(host.operationTimings.get(4).queueMs,500);assert.equal(host.operationTimings.get(4).workMs,150);
});
test('a timed-out worker is replaced and queued work keeps moving',()=>{
 const {host,workers}=pool();for(let i=1;i<=4;i++)host.postCompile(i,'deal','view','gen-'+i);
 const originalWorker=workers[0];host.compileTimeout('c1');assert.equal(originalWorker.terminated,true);assert.equal(host.compileWorkers[0].jobs[0].reqId,'c4');
 assert.equal(host.compilePending.has('c1'),false);assert.deepEqual(host.replies[0].slice(0,2),[1,false]);assert.equal(host.compileActive[0],'c4');
 host.onCompileReply(JSON.stringify({reqId:'c1',workMs:100,resultJson:'{}'}));assert.equal(host.compileActive[0],'c4','Late replies cannot free a replacement worker');
});

test('worker intervals measure compiler work without counting dispatch or reply delay', () => {
  const { host, clock } = pool();
  host.postCompile(1, 'source', 'view', 'gen-1');
  clock.value = 2000;
  host.onCompileReply(JSON.stringify({ reqId: 'c1', workMs: 700,
    workStartNs: 5000000000, workEndNs: 5037400000,
    resultJson: '{"stage":"compiled","result":{}}' }));
  assert.equal(host.operationTimings.get(1).workMs, 37);

  host.postCompile(2, 'source', 'view', 'gen-2');
  host.onCompileReply(JSON.stringify({ reqId: 'c2', workMs: 12,
    workStartNs: 5037400000, workEndNs: -1,
    resultJson: '{"stage":"compiled","result":{}}' }));
  assert.equal(host.operationTimings.get(2).workMs, 12);
});


test('asset retrieval failure rejects immediately without occupying or replacing a worker', () => {
  const { host, workers, state, cleared, timers } = pool(); const originals = workers.slice();
  state.failAssets = true;
  assert.doesNotThrow(() => host.postCompile(1, 'source', 'view', 'gen-1'));
  assert.deepEqual(host.compileActive, ['', '', '']); assert.equal(host.compilePending.size, 0);
  assert.equal(host.replies.length, 1); assert.equal(host.replies[0][0], 1); assert.equal(host.replies[0][1], false);
  assert.match(host.replies[0][4], /Assets unavailable/); assert.deepEqual(cleared, [1]);
  assert.ok(workers.every((worker, i) => worker === originals[i] && !worker.terminated));
  timers[0](); assert.equal(host.replies.length, 1);
  state.failAssets = false; host.postCompile(2, 'source', 'view', 'gen-2');
  assert.equal(workers.reduce((count, worker) => count + worker.jobs.length, 0), 1);
});

test('postMessage failure releases the request and starts queued work on a replacement', () => {
  const { host, workers, cleared, timers } = pool();
  for (let i = 1; i <= 5; i++) host.postCompile(i, 'source', 'view', 'gen-' + i);
  const retired = workers[0]; retired.failPost = true;
  host.onCompileReply(JSON.stringify({ reqId: 'c1', workMs: 40, resultJson: '{"stage":"compiled","result":{}}' }));
  assert.equal(retired.terminated, true); assert.notEqual(workers[0], retired);
  assert.equal(host.compilePending.has('c4'), false); assert.ok(cleared.includes(4));
  assert.deepEqual(host.replies.map(reply => reply.slice(0, 2)), [[4, false]]);
  assert.match(host.replies[0][4], /Worker is not running/);
  assert.equal(workers[0].jobs[0].reqId, 'c5'); assert.equal(host.compileActive[0], 'c5');
  retired.onAllErrors({ message: 'Late error' });
  retired.onmessage({ data: JSON.stringify({ reqId: 'c4', error: 'Late reply' }) }); timers[3]();
  assert.equal(host.compileActive[0], 'c5'); assert.equal(host.replies.length, 1);
});

test('replacement failure keeps the healthy workers available for queued work', () => {
  const { host, workers, state } = pool();
  for (let i = 1; i <= 5; i++) host.postCompile(i, 'source', 'view', 'gen-' + i);
  workers[0].failPost = true; state.spawnFailures = 1;
  assert.doesNotThrow(() => host.onCompileReply(JSON.stringify({ reqId: 'c1', workMs: 40, resultJson: '{"stage":"compiled","result":{}}' })));
  assert.equal(host.compilePending.has('c4'), false); assert.deepEqual(host.compileQueue, ['c5']);
  host.onCompileReply(JSON.stringify({ reqId: 'c2', workMs: 40, resultJson: '{"stage":"compiled","result":{}}' }));
  assert.equal(workers[1].jobs.at(-1).reqId, 'c5'); assert.equal(host.compileActive[1], 'c5');
});

test('an unavailable pool rejects queued work without waiting for the timeout', () => {
  const { host, workers, state, timers } = pool();
  for (const worker of workers) worker.failPost = true; state.spawnFailures = 3;
  for (let i = 1; i <= 4; i++) assert.doesNotThrow(() => host.postCompile(i, 'source', 'view', 'gen-' + i));
  assert.equal(host.compilePending.size, 0); assert.equal(host.compileQueue.length, 0);
  assert.deepEqual(host.replies.map(reply => reply[0]), [1, 2, 3, 4]);
  assert.ok(host.replies.every(reply => reply[1] === false));
  for (const timeout of timers) timeout(); assert.equal(host.replies.length, 4);
});

test('worker error rejects once and hands queued work to a replacement immediately', () => {
  const { host, workers, timers, cleared } = pool();
  for (let i = 1; i <= 4; i++) host.postCompile(i, 'source', 'view', 'gen-' + i);
  const retired = workers[1];
  retired.onAllErrors({ message: 'Compiler worker crashed' });
  assert.equal(retired.terminated, true); assert.notEqual(workers[1], retired);
  assert.equal(host.compilePending.has('c2'), false); assert.ok(cleared.includes(2));
  assert.deepEqual(host.replies.map(reply => reply.slice(0, 2)), [[2, false]]);
  assert.match(host.replies[0][4], /Compiler worker crashed/);
  assert.equal(workers[1].jobs[0].reqId, 'c4'); assert.equal(host.compileActive[1], 'c4');
  retired.onAllErrors({ message: 'Late crash' }); timers[1]();
  assert.equal(host.replies.length, 1); assert.equal(host.compileActive[1], 'c4');
});
