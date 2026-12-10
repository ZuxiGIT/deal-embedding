'use strict';
// Packaging evidence only. Use an actual successful stager/prepare/generator
// run from the same isolated checkout; never run an experience or a policy here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const stage = process.env.DEAL_NATIVE_CHECKING_STAGE;
assert.ok(stage && path.isAbsolute(stage), 'Supply the generated native inventory stage');
const read = file => fs.readFileSync(file);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inventory = JSON.parse(read(path.join(stage, 'inventory.json')));
const dependencyBytes = read(path.join(stage, 'dependencies.json'));
assert.equal(hash(dependencyBytes), inventory.provenance['dependencies.json']);
const provenance = JSON.parse(dependencyBytes);
const candidate = provenance.mode === 'local-candidate';
assert.equal(inventory.testOnly, candidate);
const headerPath = process.env.DEAL_NATIVE_CHECKING_HEADER || path.join(stage, 'controller_bundle.h');
const header = read(headerPath).toString('utf8');
const ets = path.join(root, 'ohos/embedding/src/main/ets');

function constant(name) {
  const match = new RegExp('static const char\\* const ' + name + ' =\\n([\\s\\S]*?);\\n').exec(header);
  assert.ok(match, name);
  return Buffer.from([...match[1].matchAll(/\\([0-7]{3})/g)].map(m => parseInt(m[1], 8)));
}
function exact(item, relative) {
  const source = path.join(root, relative);
  const bytes = read(source);
  assert.equal(item.source, source);
  assert.equal(item.sha256, provenance.inputs.embedding.files[relative]);
  assert.equal(hash(bytes), item.sha256);
  assert.deepEqual(read(path.join(stage, item.path)), bytes);
  return bytes;
}

test('checking candidate sources are included only in the explicit candidate lane', () => {
  assert.deepEqual(Object.keys(inventory.bindings).sort(),
    ['generation-session', 'protocol-host', 'public-protocol', 'sandbox']);
  assert.equal(fs.existsSync(path.join(ets, 'CheckedCandidateStage.ets')), candidate);
  assert.doesNotMatch(read(path.join(root, 'ohos/embedding/Index.ets')).toString('utf8'), /CheckedCandidateStage|checking-session/);
  if (!candidate) {
    assert.equal(Object.hasOwn(inventory, 'checkingBindings'), false);
    assert.doesNotMatch(header, /EMBEDDING_NATIVE_HAS_CHECKING|checking_session|checking_shared/);
    for (const name of ['checking-session', 'checking-policy']) {
      assert.equal(fs.existsSync(path.join(stage, 'bindings', name + '.js')), false);
    }
    return;
  }
  const staged = read(path.join(ets, 'CheckedCandidateStage.ets'));
  assert.deepEqual(staged, read(path.join(root, 'ohos/checked-worker/CheckedCandidateStage.ets')));
  assert.equal(hash(staged), provenance.inputs.embedding.files['ohos/checked-worker/CheckedCandidateStage.ets']);
  assert.match(header, /^#define EMBEDDING_NATIVE_HAS_CHECKING 1$/m);
  assert.deepEqual(Object.keys(inventory.checkingBindings).sort(), ['checking-policy', 'checking-session']);
  const session = exact(inventory.checkingBindings['checking-session'], 'ohos/bindings/checking-session.js');
  assert.deepEqual(constant('checking_session'), session);
  const policy = exact(inventory.checkingBindings['checking-policy'], 'android/assets/embedding/bindings/checking-policy.js');
  const protocol = exact(inventory.bindings['protocol-host'], 'android/assets/embedding/bindings/protocol-host.js');
  assert.deepEqual(constant('protocol_host'), protocol);
  const wrapped = constant('checking_shared');
  const prefix = Buffer.from('globalThis.installSharedChecking = function installShared(scope) {\n' +
    '"use strict";\n' +
    'const globalThis = scope;\n' +
    'let protocolDeclarations = scope.protocolDeclarations;\n' +
    'const generationDeclarations = scope.generationDeclarations;\n' +
    'const dealCapabilities = scope.dealCapabilities;\n' +
    'const dealLoad = scope.dealLoad;\n' +
    'const protocolPlain = value => scope.protocolPlain(value);\n');
  assert.deepEqual(wrapped, Buffer.concat([prefix, protocol, Buffer.from('\n'), policy, Buffer.from('\n};\n')]));
  // Syntax validation only: do not evaluate either script.
  new vm.Script(wrapped.toString('utf8'));
  new vm.Script(session.toString('utf8'));
  assert.ok(inventory.bundles.generation.modules.some(item => item.modulePath === 'isolated-check' && item.path === 'isolated-check.js'));
  for (const host of ['embedding/checker', 'embedding/fragment-syntax']) {
    assert.ok(Object.hasOwn(inventory.bundles.generation.hosts, host));
  }
});
