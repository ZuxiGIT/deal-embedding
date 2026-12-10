'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { deal, embedding, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));

// Exercise the real mechanism and port state machines with a controllable ArkWeb
// boundary (no Web component or device), and capture replies to the native pump.
function load(relative, requires = {}, globals = {}) {
  const file = path.join(embedding, relative);
  const source = read(file);
  const code = transpileSource(relative.endsWith('/ExecutionWeb.ets') ? source.split('\n@Component\n')[0] : source, file);
  const exports = {};
  vm.compileFunction(code, ['exports', 'require', ...Object.keys(globals)])(exports, name => {
    assert.ok(Object.hasOwn(requires, name), `Unexpected import: ${name}`);
    return requires[name];
  }, ...Object.values(globals));
  return exports;
}
const ets = 'ohos/embedding/src/main/ets/';
const protocol = load(ets + 'Protocol.ts', {}, { console: { info() {} } });
const SLOT = 17;
const EPOCH = 2;
function node(component, props = [], children = []) {
  return { component, props, children, structural: component, keyKind: 'none', keyNumber: 0, keyString: '' };
}
const tree = node('ui.Column', [], [node('ui.TextField', [{
  name: 'label', kind: 'string', stringValue: 'Name', numberValue: 0, booleanValue: false, actionSlot: -1, actionBindings: {},
}, {
  name: 'value', kind: 'string', stringValue: '', numberValue: 0, booleanValue: false, actionSlot: -1, actionBindings: {},
}, {
  name: 'onChange', kind: 'action', actionSlot: SLOT, actionBindings: {}, stringValue: '', numberValue: 0, booleanValue: false,
}])]);

function live() {
  const sent = [], replies = [], faults = [], timers = new Map(), exits = [];
  let sequence = 0;
  const globals = { console: { info() {} }, setTimeout(work, delay) {
    const id = ++sequence;
    timers.set(id, { delay, work: () => { if (timers.delete(id)) work(); } });
    return id;
  }, clearTimeout(id) { timers.delete(id); } };
  const { NativeOwner } = load(ets + 'ExecutionWeb.ets', {
    './Protocol': protocol, '@ohos.web.webview': { default: { WebviewController: class {
      terminateRenderProcess() { exits.push(true); return true; }
    } } },
  }, globals);
  const { EmbeddingHost } = load(ets + 'EmbeddingHost.ets', {
    './Protocol': protocol, './ExecutionWeb': { NativeOwner },
    './GenerationTransport': { GenerationHandler: class {} }, './OhosEmbedding': {}, './CompileWorkerWire': {},
    '@ohos.util': {}, '@ohos.worker': {},
    'libjsvmhost.so': { default: { deliverMechanism(raw) { replies.push(JSON.parse(raw)); } } },
  });
  const resources = new Map(protocol.RESOURCE_NAMES.map(name => [name, new ArrayBuffer(1)]));
  const host = new EmbeddingHost(resources, {}, 'worker');
  const owner = new NativeOwner(EPOCH, resources, () => {}, () => {}, reason => faults.push(reason), () => {});
  const port = { fail: false, close() {}, postMessageEvent(raw) {
    if (this.fail) throw new Error('Port send failed');
    sent.push(protocol.decode(raw, 'host'));
  } };
  owner.ports = [{ close() {} }, port];
  host.sessions.set('live', { owner });
  const receive = (kind, fields = {}, epoch = EPOCH) => owner.received(JSON.stringify({ v: 1, epoch, kind, ...fields }));
  receive('ready');
  receive('snapshot', { serial: 1, snapshot: { tree, version: 5, fault: '' } });
  owner.session.published(1);
  const dispatch = (id, payload, slot = SLOT, session = 'live') => host.handleOp(JSON.stringify({
    id, module: 'embedding', function: 'dispatch', args: [{ id: session }, slot, payload],
  }));
  const actions = () => sent.filter(m => m.kind === 'action');
  const operationTimers = () => [...timers.values()].filter(timer => timer.delay === 2000);
  return { owner, port, replies, faults, exits, dispatch, actions, receive, operationTimers };
}

test('controller dispatch preserves exact payload and waits for its own action result, not effects or publication', async () => {
  const { owner, replies, dispatch, actions, receive, operationTimers } = live();
  const text = '  {"text":"\\n"}\r\n雪👋';
  dispatch(101, text);
  const direct = owner.session.action(SLOT, 5, 'renderer');
  owner.session.observe();
  dispatch(102, null);
  dispatch(103, '');
  assert.deepEqual(actions().map(m => [m.id, m.version, m.slot, m.payload]), [
    [1, 5, SLOT, text], [direct, 5, SLOT, 'renderer'], [4, 5, SLOT, null], [5, 5, SLOT, ''],
  ]);
  receive('accepted', { id: direct });
  receive('accepted', { id: 3 }); // observation acknowledgment
  receive('effect', { actionId: 1, phase: 'completed' });
  await Promise.resolve();
  assert.deepEqual(replies, []);
  assert.equal(operationTimers().length, 3);

  receive('error', { id: 4, error: 'Session operation rejected' });
  receive('accepted', { id: 5 });
  await Promise.resolve();
  assert.deepEqual(replies, [
    { id: 102, ok: false, value: null, error: { code: 'EMBEDDING_FAILED', message: 'Session operation rejected' }, timing: null },
    { id: 103, ok: true, value: null, error: null, timing: null },
  ]);
  receive('accepted', { id: 1 });
  await Promise.resolve();
  assert.deepEqual(replies.at(-1), { id: 101, ok: true, value: null, error: null, timing: null });
  assert.equal(owner.session.serial, 1, 'No new snapshot is required to settle dispatch');
  assert.equal(operationTimers().length, 0);
  assert.equal(owner.live, true);
});

test('timeout, disposal and send failure reject outstanding public calls once', async t => {
  for (const [name, stop, reason] of [
    ['timeout', h => h.operationTimers()[0].work(), 'Operation acknowledgement deadline elapsed'],
    ['page disposal', h => h.receive('disposed'), 'Page session disposed'],
    ['owner disposal', h => h.owner.disposed(), 'Web component disposed'],
    ['send failure', h => { h.port.fail = true; h.dispatch(2, null); }, 'Action transport failed'],
  ]) {
    await t.test(name, async () => {
      const h = live();
      h.dispatch(1, 'pending');
      if (name !== 'send failure') h.dispatch(2, null);
      stop(h);
      h.receive('accepted', { id: 1 });
      h.owner.close('Late close');
      await Promise.resolve();
      assert.deepEqual(h.replies.map(r => [r.id, r.ok, r.error.code]), [[1, false, 'EMBEDDING_FAILED'], [2, false, 'EMBEDDING_FAILED']]);
      for (const reply of h.replies) assert.match(reply.error.message, new RegExp(reason));
      assert.equal(h.operationTimers().length, 0);
      assert.equal(h.owner.live, false);
      assert.equal(h.exits.length, name === 'timeout' || name === 'owner disposal' ? 1 : 0);
    });
  }
});

test('unsuccessful renderer termination is retried on live owner disposal', async t => {
  for (const outcome of ['false', 'throw']) {
    await t.test(outcome, () => {
      const h = live();
      h.owner.controller.terminateRenderProcess = () => {
        h.exits.push(true);
        if (h.exits.length === 1) {
          if (outcome === 'throw') throw new Error('Renderer not initialized');
          return false;
        }
        return true;
      };
      h.owner.terminate();
      assert.equal(h.owner.live, false);
      assert.equal(h.owner.terminationRequested, true);
      assert.equal(h.owner.terminationAccepted, false);
      assert.equal(h.owner.exitObserved, false);
      assert.equal(h.exits.length, 1);
      h.owner.disposed();
      assert.equal(h.exits.length, 2);
      assert.equal(h.owner.terminationAccepted, true);
      assert.equal(h.owner.componentDisposed, true);
      assert.equal(h.owner.exitObserved, false);
      h.owner.exited(1);
      assert.equal(h.owner.exitObserved, true);
    });
  }
});

test('local admission stays bounded and an invalid or repeated receipt cannot settle another action', async () => {
  const h = live();
  h.dispatch(50, null, SLOT, 'closed');
  h.dispatch(51, null, SLOT + 1);
  h.dispatch(52, 1);
  for (let id = 1; id <= protocol.MAX_PENDING + 1; id++) h.dispatch(id, null);
  await Promise.resolve();
  assert.equal(h.actions().length, protocol.MAX_PENDING);
  assert.equal(h.replies[0].error.code, 'INVALID_HANDLE');
  assert.match(h.replies[1].error.message, /Invalid dispatch payload/);
  for (const id of [51, protocol.MAX_PENDING + 1]) assert.match(h.replies.find(r => r.id === id).error.message, /not ready\/stale/);
  h.receive('accepted', { id: 1 });
  h.receive('accepted', { id: 1 });
  h.receive('accepted', { id: 2 });
  await Promise.resolve();
  assert.equal(h.replies.length, protocol.MAX_PENDING + 4);
  assert.deepEqual(h.replies.filter(r => r.ok).map(r => r.id), [1]);
  assert.match(h.faults[0], /Uncorrelated operation/);

  const other = live();
  other.dispatch(10, null);
  other.receive('accepted', { id: 1 }, EPOCH + 1);
  await Promise.resolve();
  assert.equal(other.replies.length, 1);
  assert.match(other.replies[0].error.message, /Stale epoch/);
});
