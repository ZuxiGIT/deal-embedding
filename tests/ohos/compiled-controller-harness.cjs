'use strict';
// External host oracle only; not device or packaged HAR evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const read = file => fs.readFileSync(file, 'utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));

// Callers supply the exact compiler/UI inputs verified by their existing test
// lane. This helper is not a dependency selector or a production build path.
function compileController({ compiler, embedding, ui, revisions, testFile }) {
  const stage = fs.mkdtempSync('/tmp/opencode/embedding-ohos-bootstrap-test-');
  const inputs = [];
  function source(file) {
    const bytes = fs.readFileSync(file);
    inputs.push({ source: file, sha256: hash(bytes) });
    return bytes.toString('utf8');
  }
  function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  }
  // HEAD alone does not identify a reviewed, uncommitted compiler candidate.
  for (const relative of fs.readdirSync(path.join(compiler, 'arkts/src'), { recursive: true })
    .filter(file => file.endsWith('.ets')).sort()) source(path.join(compiler, 'arkts/src', relative));
  for (const file of ['arkts/host-loader.cjs', 'arkts/host-run.cjs', 'arkts/host-publication.cjs']) {
    source(path.join(compiler, file));
  }
  source(path.join(embedding, 'docs/spec-v0.8.md'));
  source(__filename);
  source(testFile);
  const project = path.join(stage, 'project');
  for (const [file, relative] of [
    [path.join(embedding, 'core/controller.deal'), 'controller.deal'],
    [path.join(embedding, 'tools/application-consumer.deal'), 'application.deal'],
    [path.join(embedding, 'core/host/embedding.d.deal'), 'embedding.d.deal'],
    [path.join(embedding, 'tools/controller-mechanisms.d.deal'), 'controller-mechanisms.d.deal'],
    [path.join(ui, 'ui/core.deal'), 'ui/core.deal']
  ]) write(path.join(project, 'src', relative), source(file));
  write(path.join(project, 'deal.json'), JSON.stringify({ languageVersion: '1.6', backend: 'js',
    moduleRoots: ['src'], externals: {
      embedding: { declaration: 'src/embedding.d.deal' },
      'embedding/controller-mechanisms': { declaration: 'src/controller-mechanisms.d.deal' }
    } }, null, 2));
  const bundles = {}, declarations = {};
  for (const name of ['controller', 'application']) {
    const output = path.join(stage, name, 'assets'), diagnostics = path.join(stage, name, 'diagnostics.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const command = [path.join(compiler, 'arkts/host-run.cjs'), 'compile',
      path.join(project, 'src', name + '.deal'), '--backend', 'js', '--output', output,
      '--diagnostics-json', diagnostics];
    const compiled = spawnSync(process.execPath, command, { encoding: 'utf8', timeout: 90000,
      maxBuffer: 64 * 1024 * 1024 });
    write(path.join(stage, name, 'command.json'), JSON.stringify({ command: [process.execPath, ...command],
      status: compiled.status, signal: compiled.signal, stdout: compiled.stdout, stderr: compiled.stderr }, null, 2));
    assert.equal(compiled.status, 0, compiled.stderr);
    const report = JSON.parse(read(diagnostics));
    assert.deepEqual(report.diagnostics, []);
    const modules = {};
    for (const relative of fs.readdirSync(output, { recursive: true }).filter(file => file.endsWith('.js'))) {
      const js = read(path.join(output, relative)); modules[relative] = js;
      // Same emitted-expression inventory mechanism as native-packaging.cjs, not
      // hand-authored declarations or a synthetic controller surface.
      for (const line of js.split('\n')) {
        const match = /\$rt\.loadHost\(\$[A-Za-z0-9]+, (.*), "(embedding[^"]*)", /.exec(line);
        if (!match) continue;
        if (declarations[match[2]]) assert.equal(declarations[match[2]], match[1]);
        declarations[match[2]] = match[1];
      }
    }
    modules['deal/runtime.js'] = source(path.join(compiler, 'deal/runtime.js'));
    write(path.join(stage, name, 'artifact-hashes.json'), JSON.stringify(Object.fromEntries(
      Object.entries(modules).map(([file, text]) => [file, hash(text)])), null, 2));
    bundles[name] = modules;
  }
  const nativeFile = path.join(embedding, 'ohos/embedding/src/main/cpp/jsvmhost.cpp');
  const native = source(nativeFile);
  const bridge = /const char\* BRIDGE_JS = R"JS\(([\s\S]*?)\)JS";/.exec(native)[1];
  const scripts = Object.fromEntries(['sandbox', 'protocol-host', 'public-protocol'].map(name =>
    [name, source(path.join(embedding, 'android/assets/embedding/bindings', name + '.js'))]));
  const provenance = { compiler: { path: compiler, revision: revisions.compiler },
    embedding: { path: embedding, revision: revisions.embedding }, ui: { path: ui, revision: revisions.ui }, inputs };
  function recordInputs() { write(path.join(stage, 'inputs.json'), JSON.stringify(provenance, null, 2)); }
  recordInputs();
  console.log('Retained bootstrap compile/oracle evidence: ' + stage);
  function harness(configure = input => input) {
    const context = vm.createContext({__generationRetire: () => {}});
    for (const name of ['sandbox', 'protocol-host', 'public-protocol']) vm.runInContext(scripts[name], context);
    vm.runInContext('globalThis.protocolDeclarations = {' + Object.entries(declarations)
      .map(([id, expression]) => JSON.stringify(id) + ':' + expression).join(',') + '};', context);
    vm.runInContext(bridge, context);
    const factories = vm.runInContext('Object.create(null)', context);
    for (const modules of Object.values(bundles)) for (const [file, js] of Object.entries(modules)) {
      factories[file] = vm.runInContext('(function(require,module,exports,process,console) {\n' + js + '\n})', context);
    }
    let input;
    const initialize = context.protocolInitialize;
    context.protocolInitialize = (actualFactories, consumer, bootstrap) => {
      input = plain(bootstrap);
      // Only host configuration/input injection. All module loading, nominal
      // conversion, create(), controller state and consumer exports remain real.
      return initialize(actualFactories, consumer, configure(bootstrap));
    };
    function boot() { return context.__bootController(factories, 'application.js'); }
    const call = (name, args = []) => context.protocolInvoke(name, args);
    const take = () => JSON.parse(context.dealCapabilities.take());
    function deliver(op, value, error) {
      context.dealCapabilities.deliver([{ id: op.id, ok: !error, ...(error ? { error } : { value }) }]);
    }
    return { context, boot, call, take, deliver, input: () => input };
  }
  function verifyInputs() {
    for (const input of inputs) assert.equal(hash(fs.readFileSync(input.source)), input.sha256, input.source);
    recordInputs();
  }
  return { harness, source, verifyInputs };
}
module.exports = { compileController, plain, tick };
