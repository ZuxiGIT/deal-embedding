// Trusted packaging using canonical ArkTS host algorithms (not JVM).
// Staging never publishes assets; the atomic generator validates the complete set.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { write, embedding, ui, deal } = require('./compiler.cjs');
const { sha256 } = require('./native-packaging.cjs');
const { prepareProject, compileBundle } = require('./native-packaging.cjs');
const { stage: stageCheckedInputs } = require('./checked-inputs.cjs');

const CHECKING_BINDINGS = {
  'checking-policy': 'android/assets/embedding/bindings/checking-policy.js',
  'checking-session': 'ohos/bindings/checking-session.js',
};

function checkDependencies() {
  return JSON.parse(execFileSync('python3', [path.join(__dirname, 'dependencies.py'), '--inspect'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}
function build() {
  const provenance = checkDependencies();
  const stage = fs.mkdtempSync('/tmp/opencode/embedding-ohos-native-');
  let bundle = 'preparation';
  try {
    write(path.join(stage, 'dependencies.json'), JSON.stringify(provenance, null, 2));
    const project = prepareProject(stage);
    const bundles = {};
    for (bundle of ['controller', 'application', 'generation', 'logging', 'protocol']) {
      bundles[bundle] = compileBundle(project, bundle, stage);
      bundles[bundle].runtime.source = path.join(deal, 'deal/runtime.js');
    }
    const bindings = {};
    for (const name of ['sandbox', 'protocol-host', 'public-protocol', 'generation-session']) {
      const source = path.join(embedding, name === 'generation-session' ? 'ohos/bindings' :
        'android/assets/embedding/bindings', name + '.js');
      const bytes = fs.readFileSync(source);
      write(path.join(stage, 'bindings', name + '.js'), bytes);
      bindings[name] = { path: 'bindings/' + name + '.js', source, sha256: sha256(bytes) };
    }
    const compileInputs = {};
    const sources = { pack: path.join(embedding, 'ui/platform.dealui-pack') };
    for (const name of fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal')).sort()) {
      sources['framework/' + name] = path.join(ui, 'ui', name);
    }
    for (const [name, source] of Object.entries(sources)) {
      const bytes = fs.readFileSync(source), relative = 'compile-inputs/' + name;
      write(path.join(stage, relative), bytes);
      compileInputs[name] = { path: relative, source, sha256: sha256(bytes) };
    }
    // The fixed framework/host declaration closure for a capability-free
    // supplied `experience` compile. No capability contract is staged here.
    const checkedInputs = stageCheckedInputs(stage, { embedding, ui });
    const inventory = { format: 'embedding-ohos-native-inventory-v1', languageVersion: '1.6',
      consumer: 'native-factories-v1', testOnly: provenance.mode === 'local-candidate',
      bindings, compileInputs, checkedInputs, bundles };
    if (inventory.testOnly) {
      bundle = 'checking bindings';
      inventory.checkingBindings = {};
      for (const [name, relative] of Object.entries(CHECKING_BINDINGS)) {
        const source = path.join(embedding, relative);
        const bytes = fs.readFileSync(source), digest = sha256(bytes);
        if (provenance.inputs.embedding.files[relative] !== digest) {
          throw Error('Checking binding differs from admitted source: ' + relative);
        }
        const target = 'bindings/' + name + '.js';
        write(path.join(stage, target), bytes);
        inventory.checkingBindings[name] = { path: target, source, sha256: digest };
      }
    }
    const after = checkDependencies();
    if (JSON.stringify(after) !== JSON.stringify(provenance)) throw Error('Dependency inputs changed during staging');
    const inputs = JSON.parse(fs.readFileSync(path.join(stage, 'inputs.json'), 'utf8'));
    for (const input of inputs) {
      if (sha256(fs.readFileSync(input.source)) !== input.sha256) throw Error('Input changed during staging: ' + input.source);
    }
    for (const item of [...Object.values(checkedInputs.externals),
      ...Object.values(checkedInputs.implementations)]) {
      if (sha256(fs.readFileSync(item.source)) !== item.sha256
          || sha256(fs.readFileSync(path.join(stage, item.path))) !== item.sha256) {
        throw Error('Checked input changed during staging: ' + item.source);
      }
    }
    inventory.provenance = Object.fromEntries(['dependencies.json', 'inputs.json'].map(relative =>
      [relative, sha256(fs.readFileSync(path.join(stage, relative)))]));
    write(path.join(stage, 'inventory.json'), JSON.stringify(inventory, null, 2));
    console.error('Green staged inventory: ' + stage);
    console.error('Staging only; .native-build/header/raw assets are unchanged.');
    return stage;
  } catch (error) {
    if (error.descriptor) write(path.join(stage, bundle, 'failed-descriptor.json'), JSON.stringify(error.descriptor, null, 2));
    if (error.raw) write(path.join(stage, bundle, 'failed-result.json'), error.raw);
    write(path.join(stage, 'failure.json'), JSON.stringify({ bundle, message: error.message }, null, 2));
    error.message = bundle + ': ' + error.message + '\nPreserved staging/diagnostics: ' + stage
      + '\nNo .native-build/header/raw assets were changed.';
    throw error;
  }
}
module.exports = { build, checkDependencies };
if (require.main === module) {
  if (process.argv.length !== 2) throw Error('Usage: node tools/build-native.cjs (stage only during host migration)');
  try { console.log(build()); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
