// Host-only current-pin packaging mechanisms. No inference or policy implementation.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { deal, embedding, ui, read, write, loadProject, compileDescriptor } = require('./compiler.cjs');

// Exact passages from tools/GenerationGuidance.java at the pinned embedding revision.
// This is text slicing, not a second schema or a Java invocation.
function between(text, from, until) {
  const start = text.indexOf(from);
  const end = start < 0 ? -1 : text.indexOf(until, start + from.length);
  if (start < 0 || end < 0) throw Error('Missing specification passage: ' + from + ' -> ' + until);
  return text.slice(start, end) + '\n';
}
function guidanceTexts() {
  const spec = read(path.join(embedding, 'docs/spec-v0.8.md'));
  const language = read(path.join(deal, 'docs/spec-v1.6.md'));
  const section = (from, until) => between(spec, from, until);
  return {
    specification: spec,
    planningSpecification: section('## Generation schemas\n', '```text\nSelectionQuestion')
      + section('### Action argument bindings\n', '### Action descriptors\n')
      + section('## Discovery and intent preservation\n', '## Generation schemas\n')
      + section('Explicit free drawing or motion permits', '## Fragments and deterministic assembly\n'),
    selectionSpecification: section('```text\nSelectionQuestion', '### Action argument bindings\n'),
    writingSpecification: section('## Custom writing and recovery\n', 'Lookup missing needs concurrently')
      + section('Each authoritative field has one owner', 'Plan dependencies retain intent')
      + section('Composer emits pure `recompute', 'Composer wiring:')
      + section('Transitive AST, import and borrow analysis', '| Composer part |')
      + section('## Execution and provider workflows\n', 'Require host-configured finite positive deadlines')
      + section('### Constructive calculations\n', '## Custom writing and recovery\n')
      + section('TextField feedback never replaces', '## Source, checking and observation\n')
      + section('### Source edits\n', '### Structural editing\n'),
    language: between(language, '### String escapes and Unicode\n', '### Numbers\n')
      + between(language, '### Semicolon rules\n', '## Type system\n')
      + between(language, '### Narrowing and checked assertions\n', '### Equality and comparison operand rules\n')
      + between(language, '## Classes\n', '## Functions\n')
      + between(language, '## Functions\n', '## Records\n')
      + between(language, '## Records\n', '## Arrays\n')
      + between(language, '## Arrays\n', '## Async/Await\n')
      + between(language, '## Async/Await\n', '## Modules, declarations, standard library, and host ABI\n')
      + between(language, '### Standard library builtins\n', '### Host APIs\n'),
    pack: read(path.join(embedding, 'ui/platform.dealui-pack')),
  };
}
function literal(text) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw Error('Control in build input');
  return '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t') + '"';
}
function guidance() {
  return '// Generated from authoritative inputs.\n' + Object.entries(guidanceTexts())
    .map(([name, text]) => `export function ${name}(): string { return ${literal(text)}; }\n`).join('');
}
const sha256 = content => crypto.createHash('sha256').update(content).digest('hex');
function copyInput(source, target, inputs) {
  const bytes = fs.readFileSync(source);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  inputs.push({ source, staged: target, sha256: sha256(bytes) });
}
function prepareProject(stage) {
  const project = path.join(stage, 'project');
  const src = path.join(project, 'src');
  const inputs = [];
  const copy = (source, relative) => copyInput(source, path.join(src, relative), inputs);
  for (const name of fs.readdirSync(path.join(embedding, 'core')).filter(n => n.endsWith('.deal')).sort()) {
    copy(path.join(embedding, 'core', name), name);
  }
  for (const name of fs.readdirSync(path.join(ui, 'ui')).filter(n => n.endsWith('.deal')).sort()) {
    copy(path.join(ui, 'ui', name), 'ui/' + name);
  }
  const externals = {};
  for (const name of fs.readdirSync(path.join(embedding, 'core/host')).filter(n => n.endsWith('.d.deal')).sort()) {
    const specifier = name === 'embedding.d.deal' ? 'embedding' : 'embedding/' + name.slice(0, -7);
    copy(path.join(embedding, 'core/host', name), name);
    externals[specifier] = { declaration: 'src/' + name };
  }
  copy(path.join(embedding, 'tools/controller-mechanisms.d.deal'), 'controller-mechanisms.d.deal');
  externals['embedding/controller-mechanisms'] = { declaration: 'src/controller-mechanisms.d.deal' };
  copy(path.join(embedding, 'tools/application-consumer.deal'), 'application.deal');
  write(path.join(src, 'generation-guidance.generated.deal'), guidance());
  const protocol = ['embedding', 'embedding/policy-data', 'embedding/controller-mechanisms'];
  write(path.join(src, 'protocol.deal'), protocol.map((name, i) => `import * as m${i} from ${literal(name)};`)
    .join('\n') + '\nexport function main(): void { return; }\n');
  write(path.join(project, 'deal.json'), JSON.stringify({ languageVersion: '1.6', backend: 'js',
    moduleRoots: ['src'], externals }, null, 2));
  for (const source of [path.join(embedding, 'docs/spec-v0.8.md'), path.join(deal, 'docs/spec-v1.6.md'),
    path.join(embedding, 'ui/platform.dealui-pack')]) {
    inputs.push({ source, sha256: sha256(fs.readFileSync(source)) });
  }
  write(path.join(stage, 'inputs.json'), JSON.stringify(inputs, null, 2));
  return project;
}
function safeRelative(relative) {
  if (!relative || path.isAbsolute(relative) || relative.split('/').some(p => !p || p === '.' || p === '..')) {
    throw Error('Invalid emitted artifact path: ' + relative);
  }
  return relative;
}
// GenerationBindings.java's mechanism: preserve the *compiler-emitted expression*,
// including class descriptors. Never synthesize ABI from declaration syntax/JSON.
function hostInventory(modules) {
  const inventories = new Map();
  const pattern = /\$rt\.loadHost\(\$[A-Za-z0-9]+, (.*), "(embedding[^"]*)", /;
  for (const module of [...modules].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath))) {
    for (const line of module.js.split('\n')) {
      const match = pattern.exec(line);
      if (!match) continue;
      if (inventories.has(match[2]) && inventories.get(match[2]) !== match[1]) {
        throw Error('Conflicting compiler host descriptors: ' + match[2]);
      }
      inventories.set(match[2], match[1]);
    }
  }
  return Object.fromEntries([...inventories].sort(([a], [b]) => a.localeCompare(b)));
}
function compileBundle(project, name, stage) {
  const output = path.join(stage, name, 'assets');
  const descriptor = loadProject(path.join(project, 'src', name + '.deal'), output);
  write(path.join(stage, name, 'descriptor.json'), JSON.stringify(descriptor, null, 2));
  const result = compileDescriptor(descriptor);
  write(path.join(stage, name, 'result.json'), JSON.stringify(result, null, 2));
  const files = [];
  for (const module of result.modules) {
    const relative = safeRelative(module.sourcePath);
    write(path.join(output, relative), module.js);
    write(path.join(output, relative.slice(0, -3) + '.deal.map.json'), module.mapJson);
    files.push({ modulePath: module.modulePath, path: relative, sha256: sha256(module.js) });
  }
  const runtime = read(path.join(deal, 'deal/runtime.js'));
  write(path.join(output, 'deal/runtime.js'), runtime);
  const hosts = hostInventory(result.modules);
  if (Object.keys(descriptor.externals).length && !Object.keys(hosts).length) {
    throw Error('No compiler host descriptors: ' + name);
  }
  write(path.join(stage, name, 'host-inventory.json'), JSON.stringify(hosts, null, 2));
  return { entryModule: descriptor.entryModule, modules: files,
    runtime: { path: 'deal/runtime.js', sha256: sha256(runtime) }, hosts };
}
module.exports = { between, guidanceTexts, guidance, literal, sha256, prepareProject,
  hostInventory, compileBundle, safeRelative };
