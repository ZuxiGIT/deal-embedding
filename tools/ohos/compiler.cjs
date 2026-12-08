// Build-time access to the same ArkTS compiler shipped on device. Syntax erasure
// runs the algorithms under Node for packaging; no compiler JS is packaged.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { deal, embedding, ui } = JSON.parse(execFileSync('python3',
  [path.join(__dirname, 'dependencies.py'), '--paths'], { encoding: 'utf8' }));
require(path.join(deal, 'arkts/host-loader.cjs'));
const { compileProjectJson } = require(path.join(deal, 'arkts/src/project/compile.ets'));
const { projectInput } = require(path.join(deal, 'arkts/host-run.cjs'));

const read = file => fs.readFileSync(file, 'utf8');
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const frameworks = () => new Map(fs.readdirSync(path.join(ui, 'ui')).filter(name => name.endsWith('.deal'))
  .sort().map(name => [name.slice(0, -5), read(path.join(ui, 'ui', name))]));
class CompilationFailure extends Error {
  constructor(message, descriptor, result, raw) {
    super(message);
    this.descriptor = descriptor;
    this.result = result;
    this.raw = raw;
  }
}
function compileDescriptor(descriptor) {
  const raw = compileProjectJson(JSON.stringify(descriptor));
  const result = JSON.parse(raw);
  if (result.internalError || !result.modules || result.diagnostics.diagnostics.some(d => d.severity === 'error')) {
    throw new CompilationFailure(result.internalError || JSON.stringify(result.diagnostics, null, 2),
      descriptor, result, raw);
  }
  return result;
}
function loadProject(entry, output) {
  // The pinned host adapter owns graph discovery, declaration resolution, identities
  // and dependency order. Do not replace it with a directory-wide module scan.
  const descriptor = projectInput(path.resolve(entry), path.resolve(output));
  if (descriptor.diagnosticsJson) {
    throw new CompilationFailure('Project discovery failed', { ...descriptor,
      entry: path.resolve(entry), output: path.resolve(output) },
      { modules: null, internalError: null, diagnostics: JSON.parse(descriptor.diagnosticsJson) },
      descriptor.diagnosticsJson);
  }
  return descriptor;
}
module.exports = { deal, embedding, ui, read, write, compileDescriptor, loadProject, CompilationFailure };
