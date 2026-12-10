'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

// This exercises the actual packaged JS input, not a second bridge implementation.
const raw = path.resolve(__dirname, '../../ohos/embedding/src/main/resources/rawfile/generated');
function bridge() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(raw, 'protocol.js'), 'utf8'), context);
  return context.ArkProtocol;
}
function call(module, method, args) {
  return JSON.stringify({v: 1, epoch: 1, kind: 'capability', id: 1, module, method, args});
}

test('no default providers; typed injection enforces the registered signature and transport bounds', async () => {
  const api = bridge();
  assert.equal(api.capabilityEndpoints().length, 0);
  const message = call('host/test-input', 'readValue', ['query', 1]);
  assert.throws(() => api.decode(message, 'page'), /Capability contract/);
  const kinds = ['string', 'number'];
  api.registerCapability('host/test-input', 'readValue', kinds, async args => args[0]);
  kinds[0] = 'number';
  assert.throws(() => api.decode(call('host/test-input', 'readValue', ['query', 1.5]), 'page'), /Capability contract/);
  assert.throws(() => api.decode(call('host/test-input', 'unexpected', ['query', 1]), 'page'), /Capability contract/);
  assert.throws(() => api.decode(call('host/test-input', 'readValue', ['a'.repeat(20001), 1]), 'page'), /Capability contract/);
  assert.equal(JSON.stringify(api.capabilityEndpoints()), '[{"module":"host/test-input","methods":["readValue"]}]');
  const sent = [], work = [];
  const session = new api.HostSession(1, raw => sent.push(JSON.parse(raw)), () => {}, () => {}, () => {}, run => work.push(run));
  session.receive('{"v":1,"epoch":1,"kind":"ready"}');
  session.receive(message);
  assert.equal(work.length, 1);
  await work[0]();
  assert.deepEqual(sent[0], {v: 1, epoch: 1, kind: 'reply', id: 1, ok: true, value: 'query', error: ''});
});

test('neutral raw resources omit checked code, but the per-mount resource gate still requires it', () => {
  const api = bridge();
  const names = ['bootstrap.html', 'protocol.js', 'session.js', 'adapter.js'];
  assert.deepEqual(Array.from(api.RESOURCE_NAMES), names);
  const gate = new api.ResourceGate();
  for (const name of names) {
    assert.equal(gate.admit(api.ORIGIN + '/' + name, 'GET', name === 'bootstrap.html'), name);
  }
  assert.equal(gate.complete(), false);
  assert.equal(gate.admit(api.ORIGIN + '/fixture.js', 'POST', false), null);
  assert.equal(gate.admit(api.ORIGIN + '/fixture.js', 'GET', true), null);
  assert.equal(gate.admit(api.ORIGIN + '/fixture.js', 'GET', false), 'fixture.js');
  assert.equal(gate.admit(api.ORIGIN + '/fixture.js', 'GET', false), null);
  assert.equal(gate.complete(), true);
  const rendererNames = [...api.RENDERER_PROJECTIONS, ...api.RENDERER_BINDINGS];
  for (const name of rendererNames) {
    assert.equal(gate.admit(api.ORIGIN + '/' + name, 'GET', false), null);
  }
  // checkpoint.js is sandbox input (Android SandboxProgram evaluates it as a raw
  // script), so it is packaged but never admitted to the exact-origin page.
  assert.ok(!names.includes('checkpoint.js'));
  assert.equal(gate.admit(api.ORIGIN + '/checkpoint.js', 'GET', false), null);
  assert.equal(gate.admit(api.ORIGIN + '/checkpoint.js', 'GET', true), null);
  assert.deepEqual(fs.readdirSync(raw).sort(),
    [...names, ...rendererNames, 'checkpoint.js', 'manifest.json'].sort());
});
