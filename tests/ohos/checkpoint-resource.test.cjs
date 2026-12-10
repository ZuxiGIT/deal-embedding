'use strict';
// Packaging contract for the pinned Deal UI checkpoint transport. Frozen Android
// packages ui/runtime-js/checkpoint.js as embedding/bindings/checkpoint.js and
// SandboxProgram evaluates it as a raw script beside sandbox.js before the binding
// factories. It is sandbox input, never an exact-origin page resource. OHOS stages
// the same pinned bytes into generated/ for later native sandbox wiring; this test
// pins that packaging only, not a Session, schema or bootstrap.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { ui } = require('../../tools/ohos/compiler.cjs');
const raw = path.join(__dirname, '../../ohos/embedding/src/main/resources/rawfile/generated');
const read = name => fs.readFileSync(path.join(raw, name), 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('packaged shared runtime scripts are the exact pinned Deal UI sources', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const pinned = manifest.sourceProvenance.inputs.ui.files;
  for (const name of ['session.js', 'checkpoint.js']) {
    const source = 'runtime-js/' + name;
    const packaged = fs.readFileSync(path.join(raw, name));
    assert.equal(manifest.resources[name], hash(packaged), name);
    assert.equal(manifest.resources[name], pinned[source], name);
    assert.deepEqual(packaged, fs.readFileSync(path.join(ui, source)), name);
  }
});

test('checkpoint transport keeps Android sandbox evaluation ownership', () => {
  // A bare isolate with no CommonJS or browser surface, as Android evaluates the
  // asset prefix before the factories. It defines one global and nothing else.
  const context = vm.createContext({});
  vm.runInContext(read('checkpoint.js'), context);
  assert.deepEqual(Object.keys(context), ['createDealUiCheckpoint']);
  assert.equal(typeof context.createDealUiCheckpoint, 'function');
  // Re-evaluating the asset replaces the same global rather than accumulating state.
  vm.runInContext(read('checkpoint.js'), context);
  assert.deepEqual(Object.keys(context), ['createDealUiCheckpoint']);
  // The exact-origin page must not load it: bootstrap.html owns the WebView scripts.
  assert.ok(!read('bootstrap.html').includes('checkpoint.js'));
});

test('checkpoint transport is packaged but absent from the exact-origin resource set', () => {
  const context = vm.createContext({});
  vm.runInContext(read('protocol.js'), context);
  const api = context.ArkProtocol;
  assert.ok(!Array.from(api.RESOURCE_NAMES).includes('checkpoint.js'));
  const gate = new api.ResourceGate();
  assert.equal(gate.admit(api.ORIGIN + '/checkpoint.js', 'GET', false), null);
  assert.equal(gate.admit(api.ORIGIN + '/checkpoint.js', 'GET', true), null);
});
