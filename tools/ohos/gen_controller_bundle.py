#!/usr/bin/env python3
"""Validate the entire emitted inventory, then atomically publish one native header.

All sources, bindings and ABI expressions live in the header: no partially updated
header/rawfile pair. Local-candidate headers require explicit opt-in and must never
be used by production build.sh.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import os

import dependencies

BUNDLES = ('controller', 'application', 'generation', 'logging', 'protocol')
BINDINGS = ('sandbox', 'protocol-host', 'public-protocol', 'generation-session')
CHECKING_BINDINGS = {
    'checking-policy': 'android/assets/embedding/bindings/checking-policy.js',
    'checking-session': 'ohos/bindings/checking-session.js',
}
# The frozen Android ExperienceCompiler.kt fixed external closure. This is
# deliberately capability-free: dynamic provider declarations are not part of
# this staging slice. File names are the exact project files Android writes.
CHECKED_FORMAT = 'embedding-ohos-checked-inputs-v1'
CHECKED_APPLICATION = {'module': 'experience', 'source': 'experience.deal', 'view': 'experience.dealui'}
CHECKED_EXTERNALS = {
    'embedding/graphics': ('embedding', 'api/graphics.d.deal', 'graphics.d.deal'),
    'embedding/day': ('embedding', 'api/day.d.deal', 'day.d.deal'),
    'embedding/probe': ('embedding', 'api/probe.d.deal', 'probe.d.deal'),
    'embedding/session': ('embedding', 'core/host/session.d.deal', 'session.d.deal'),
    'host/storage': ('ui', 'ui/host/storage.d.deal', 'storage.d.deal'),
}
# The canonical implementation the composer imports even without providers.
CHECKED_IMPLEMENTATIONS = {
    'embedding.policy': ('embedding', 'core/embedding-policy.deal', 'embedding/policy.deal'),
}
HOST = re.compile(r'\$rt\.loadHost\(\$[A-Za-z0-9]+, (.*), "(embedding[^"]*)", ')


def checked_inputs(stage, inventory, sources):
    """Cross-link the fixed supplied-experience declarations and implementation with admission."""
    checked = inventory.get('checkedInputs')
    if (not isinstance(checked, dict)
            or set(checked) != {'format', 'application', 'externals', 'implementations'}):
        raise ValueError('Invalid checked input inventory')
    if checked['format'] != CHECKED_FORMAT or checked['application'] != CHECKED_APPLICATION:
        raise ValueError('Unsupported checked input identity')
    externals = checked['externals']
    if not isinstance(externals, dict) or set(externals) != set(CHECKED_EXTERNALS):
        raise ValueError('Incomplete/unexpected checked external inventory')
    files = set()
    for specifier, (dependency, relative, filename) in CHECKED_EXTERNALS.items():
        item = externals[specifier]
        if (not isinstance(item, dict) or set(item) != {'path', 'file', 'source', 'sha256'}
                or item['file'] != filename or item['path'] != 'checked-inputs/' + filename):
            raise ValueError(f'Invalid checked external input: {specifier}')
        if filename in files:
            raise ValueError(f'Duplicate checked declaration file: {filename}')
        files.add(filename)
        item['sourceText'] = direct_source(stage, item, item['path'], sources,
                                           dependency, relative)
    implementations = checked['implementations']
    if not isinstance(implementations, dict) or set(implementations) != set(CHECKED_IMPLEMENTATIONS):
        raise ValueError('Incomplete/unexpected checked implementation inventory')
    for identity, (dependency, relative, filename) in CHECKED_IMPLEMENTATIONS.items():
        item = implementations[identity]
        if (not isinstance(item, dict) or set(item) != {'path', 'file', 'source', 'sha256'}
                or item['file'] != filename or item['path'] != 'checked-inputs/' + filename):
            raise ValueError(f'Invalid checked implementation input: {identity}')
        if filename in files:
            raise ValueError(f'Duplicate checked implementation file: {filename}')
        files.add(filename)
        item['sourceText'] = direct_source(stage, item, item['path'], sources,
                                           dependency, relative)


def checked_bundle(checked):
    """Exact fixed identity/declaration/implementation bytes for the native checked-input accessor.

    This is deliberately separate from the legacy compile_assets shape: it
    carries no application source, host declarations or provider policy.
    """
    return {
        'format': checked['format'],
        'application': checked['application'],
        'externals': {
            specifier: {
                'file': item['file'],
                'path': item['path'],
                'sha256': item['sha256'],
                'sourceText': item['sourceText'],
            }
            for specifier, item in sorted(checked['externals'].items())
        },
        'implementations': {
            identity: {
                'file': item['file'],
                'path': item['path'],
                'sha256': item['sha256'],
                'sourceText': item['sourceText'],
            }
            for identity, item in sorted(checked['implementations'].items())
        },
    }


def stage_path(stage, relative):
    if not isinstance(relative, str) or not relative or '\\' in relative or '\0' in relative:
        raise ValueError(f'Invalid artifact path: {relative}')
    path = Path(relative)
    if path.is_absolute() or any(part in ('', '.', '..') for part in relative.split('/')):
        raise ValueError(f'Invalid artifact path: {relative}')
    result = stage / path
    if not result.resolve().is_relative_to(stage):
        raise ValueError(f'Artifact escapes stage: {relative}')
    return result


def checked_source(stage, relative, item):
    data = stage_path(stage, relative).read_bytes()
    if hashlib.sha256(data).hexdigest() != item['sha256']:
        raise ValueError(f'Changed compiler output: {relative}')
    return data.decode('utf-8')


def source_record(item):
    if (not isinstance(item, dict) or set(item) != {'path', 'revision', 'status', 'files'}
            or not isinstance(item['revision'], str) or not re.fullmatch('[0-9a-f]{40}', item['revision'])
            or not isinstance(item['status'], str) or not isinstance(item['files'], dict) or not item['files']):
        raise ValueError('Invalid dependency source record')
    root = item['path']
    if (not isinstance(root, str) or '\0' in root or root.startswith('//') or not Path(root).is_absolute()
            or str(Path(root)) != root or '..' in Path(root).parts):
        raise ValueError('Invalid dependency source root')
    for relative, digest in item['files'].items():
        # Lexical source paths, independent of whether the checkout still
        # exists. Direct-copy sources below must be ordinary hashed files.
        if (not relative or '\\' in relative or '\0' in relative or Path(relative).is_absolute()
                or any(p in ('', '.', '..') for p in relative.split('/'))):
            raise ValueError('Invalid dependency source path')
        if not (isinstance(digest, str) and re.fullmatch('[0-9a-f]{64}', digest)
                or isinstance(digest, dict) and set(digest) == {'symlink'}
                and isinstance(digest['symlink'], str) and digest['symlink'] and '\0' not in digest['symlink']):
            raise ValueError('Invalid dependency source digest')


def dependency_sources(provenance, test_only):
    """Check recorded admission consistency, not authenticity of the build.

    Use the producer's admission policy, without opening any recorded checkout.
    The records are not a signature and do not authenticate the staged output.
    """
    if not isinstance(provenance, dict) or provenance.get('mode') not in ('pinned', 'local-candidate'):
        raise ValueError('Unsupported dependency provenance mode')
    candidate = provenance['mode'] == 'local-candidate'
    if type(test_only) is not bool or test_only != candidate:
        raise ValueError('Candidate provenance/test-only mismatch')
    fields = {'mode', 'productionPins', 'inputs'}
    if candidate:
        fields |= {'candidatePins', 'candidateManifestSha256', 'compilerBase'}
    if set(provenance) != fields:
        raise ValueError('Invalid mode-specific dependency provenance fields')
    pins = dependencies.pins()
    if provenance['productionPins'] != pins:
        raise ValueError('Recorded production pins mismatch')
    sources = provenance['inputs']
    if not isinstance(sources, dict) or set(sources) != set(pins):
        raise ValueError('Missing dependency source manifest')
    for item in sources.values():
        source_record(item)
    if len({item['path'] for item in sources.values()}) != len(sources):
        raise ValueError('Duplicate dependency source roots')
    if (sources['embedding']['revision'] != pins['embedding'] or
            sources['embedding']['files'].get('dependencies.lock.json') != hashlib.sha256(dependencies.LOCK.read_bytes()).hexdigest()):
        raise ValueError('Recorded embedding revision/lock mismatch')
    if not candidate:
        for name in ('deal', 'ui'):
            if sources[name]['revision'] != pins[name] or sources[name]['status']:
                raise ValueError(f'Recorded {name} production pin/cleanliness mismatch')
    else:
        if (provenance['candidatePins'] != dependencies.CANDIDATE
                or provenance['candidateManifestSha256'] != dependencies.CANDIDATE_MANIFEST):
            raise ValueError('Recorded candidate pins/manifest mismatch')
        base = provenance['compilerBase']
        source_record(base)
        for name, item, pin, manifest, clean in (
                ('compiler base', base, dependencies.CANDIDATE['deal'], dependencies.CANDIDATE_BASE_MANIFEST, True),
                ('UI', sources['ui'], dependencies.CANDIDATE['ui'], dependencies.CANDIDATE_UI_MANIFEST, True),
                ('compiler candidate', sources['deal'], dependencies.CANDIDATE['deal'], dependencies.CANDIDATE_MANIFEST, False)):
            if (item['revision'] != pin or (clean and item['status'])
                    or dependencies.file_set_hash(item['files']) != manifest):
                raise ValueError(f'Recorded {name} revision/cleanliness/manifest mismatch')
        if base['path'] in {item['path'] for item in sources.values()}:
            raise ValueError('Recorded compiler base root must be distinct')
    return sources


def origin(sources, dependency, relative):
    item = sources[dependency]
    digest = item['files'].get(relative)
    if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError(f'Missing direct source hash: {dependency}/{relative}')
    return str(Path(item['path']) / relative), digest


def direct_source(stage, item, expected_path, sources, dependency, relative, prefix=''):
    source, digest = origin(sources, dependency, relative)
    if item.get('source') != source or item.get('sha256') != digest or item.get('path') != expected_path:
        raise ValueError(f'Direct source provenance mismatch: {dependency}/{relative}')
    return checked_source(stage, prefix + expected_path, item)


def checking_bindings(stage, inventory, sources):
    if not inventory['testOnly']:
        if 'checkingBindings' in inventory:
            raise ValueError('Checking bindings are candidate-only')
        return
    bindings = inventory.get('checkingBindings')
    if not isinstance(bindings, dict) or set(bindings) != set(CHECKING_BINDINGS):
        raise ValueError('Incomplete/unexpected checking binding inventory')
    for name, relative in CHECKING_BINDINGS.items():
        item = bindings[name]
        if not isinstance(item, dict) or set(item) != {'path', 'source', 'sha256'}:
            raise ValueError(f'Invalid checking binding: {name}')
        item['sourceText'] = direct_source(stage, item, f'bindings/{name}.js', sources,
                                           'embedding', relative)
    generation = inventory['bundles']['generation']
    if not any(item['modulePath'] == 'isolated-check' and item['path'] == 'isolated-check.js'
               for item in generation['modules']):
        raise ValueError('Missing isolated checking policy from generation inventory')
    if not {'embedding/checker', 'embedding/fragment-syntax'} <= generation['hosts'].keys():
        raise ValueError('Missing checking host ABI from generation inventory')


def checking_shared(inventory):
    # The installer only supplies request-local portable globals. The exact JS
    # bodies are direct inputs, not templates or separate maintained copies.
    return ('globalThis.installSharedChecking = function installShared(scope) {\n'
            '"use strict";\n'
            'const globalThis = scope;\n'
            'let protocolDeclarations = scope.protocolDeclarations;\n'
            'const generationDeclarations = scope.generationDeclarations;\n'
            'const dealCapabilities = scope.dealCapabilities;\n'
            'const dealLoad = scope.dealLoad;\n'
            'const protocolPlain = value => scope.protocolPlain(value);\n'
            + inventory['bindings']['protocol-host']['sourceText'] + '\n'
            + inventory['checkingBindings']['checking-policy']['sourceText'] + '\n};\n')


def unique_record(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError('Duplicate key in inventory/provenance record')
    return record


def validate(stage):
    inventory = json.loads((stage / 'inventory.json').read_bytes(), object_pairs_hook=unique_record)
    if (inventory.get('format'), inventory.get('languageVersion'), inventory.get('consumer')) != (
            'embedding-ohos-native-inventory-v1', '1.6', 'native-factories-v1'):
        raise ValueError('Unsupported compiler/consumer inventory')
    if set(inventory['bundles']) != set(BUNDLES) or set(inventory['bindings']) != set(BINDINGS):
        raise ValueError('Incomplete trusted bundle/binding set')
    recorded = {}
    for relative in ('dependencies.json', 'inputs.json'):
        data = stage_path(stage, relative).read_bytes()
        if hashlib.sha256(data).hexdigest() != inventory['provenance'][relative]:
            raise ValueError(f'Changed provenance: {relative}')
        recorded[relative] = data
    provenance = json.loads(recorded['dependencies.json'], object_pairs_hook=unique_record)
    sources = dependency_sources(provenance, inventory.get('testOnly'))
    # The canonical frameworks() loader and stager enumerate direct ui/*.deal
    # files. Derive the exact closure from that recorded dependency source set,
    # not from a second manually maintained list or the candidate compileInputs.
    frameworks = sorted(relative for relative in sources['ui']['files']
                        if relative.startswith('ui/') and relative.endswith('.deal')
                        and len(relative.split('/')) == 2)
    if not frameworks:
        raise ValueError('Missing canonical framework source closure')
    expected_inputs = {'pack': ('embedding', 'ui/platform.dealui-pack')}
    expected_inputs.update({'framework/' + Path(relative).name: ('ui', relative) for relative in frameworks})
    if set(inventory['compileInputs']) != set(expected_inputs):
        raise ValueError('Incomplete/unexpected compiler input closure')
    # Cross-link preparation's independent source-copy records too. Compiler
    # emitted modules below are derived artifacts, checked against result.json;
    # they are deliberately not mislabeled as direct dependency source bytes.
    inputs = json.loads(recorded['inputs.json'], object_pairs_hook=unique_record)
    input_hashes = {}
    for item in inputs:
        source = item['source']
        if source in input_hashes:
            raise ValueError('Duplicate preparation source identity')
        matches = [(dep, relative) for dep, record in sources.items() for relative in record['files']
                   if str(Path(record['path']) / relative) == source]
        if len(matches) != 1 or origin(sources, *matches[0])[1] != item['sha256']:
            raise ValueError(f'Preparation source provenance mismatch: {source}')
        input_hashes[source] = item['sha256']
    for dependency, relative in expected_inputs.values():
        source, digest = origin(sources, dependency, relative)
        if input_hashes.get(source) != digest:
            raise ValueError(f'Missing preparation source: {source}')
    for name in BUNDLES:
        bundle = inventory['bundles'][name]
        # Completeness comes from the actual successful compiler result, not a
        # caller's hand-maintained subset of its reachable graph.
        result = json.loads(stage_path(stage, f'{name}/result.json').read_bytes())
        if result['internalError'] or result['modules'] is None or any(
                d['severity'] == 'error' for d in result['diagnostics']['diagnostics']):
            raise ValueError(f'Failed compiler result: {name}')
        expected = [{'modulePath': m['modulePath'], 'path': m['sourcePath'],
                     'sha256': hashlib.sha256(m['js'].encode('utf-8')).hexdigest()}
                    for m in result['modules']]
        if bundle['modules'] != expected:
            raise ValueError(f'Incomplete/changed compiler module inventory: {name}')
        descriptor = json.loads(stage_path(stage, f'{name}/descriptor.json').read_bytes())
        if bundle['entryModule'] != descriptor['entryModule']:
            raise ValueError(f'Changed emitted entry: {name}')
        paths, identities, hosts, files = set(), set(), {}, []
        for item in [*bundle['modules'], bundle['runtime']]:
            relative = item['path']
            if relative in paths:
                raise ValueError(f'Duplicate emitted path: {name}/{relative}')
            paths.add(relative)
            if relative.startswith('std/'):
                raise ValueError('Standard operations must use v1.6 builtins')
            source = checked_source(stage, f'{name}/assets/{relative}', item)
            if 'modulePath' in item:
                if item['modulePath'] in identities:
                    raise ValueError(f'Duplicate module identity: {name}')
                identities.add(item['modulePath'])
                for line in source.splitlines():
                    match = HOST.search(line)
                    if match:
                        expression, host = match.groups()
                        if host in hosts and hosts[host] != expression:
                            raise ValueError(f'Conflicting host descriptors: {host}')
                        hosts[host] = expression
            files.append({**item, 'source': source})
        if bundle['entryModule'] not in identities:
            raise ValueError(f'Missing emitted entry: {name}')
        direct_source(stage, bundle['runtime'], 'deal/runtime.js', sources, 'deal',
                      'deal/runtime.js', prefix=f'{name}/assets/')
        if hosts != bundle['hosts']:
            raise ValueError(f'Changed emitted host ABI: {name}')
        bundle['files'] = files
        bundle['entryPath'] = next(m['path'] for m in bundle['modules'] if m['modulePath'] == bundle['entryModule'])
    runtimes = {inventory['bundles'][n]['runtime']['sha256'] for n in BUNDLES}
    if len(runtimes) != 1:
        raise ValueError('Mixed runtime revisions')
    for name, binding in inventory['bindings'].items():
        directory = 'ohos/bindings' if name == 'generation-session' else 'android/assets/embedding/bindings'
        binding['sourceText'] = direct_source(stage, binding, f'bindings/{name}.js', sources,
                                             'embedding', f'{directory}/{name}.js')
    for key, (dependency, relative) in expected_inputs.items():
        item = inventory['compileInputs'][key]
        item['sourceText'] = direct_source(stage, item, 'compile-inputs/' + key,
                                          sources, dependency, relative)
    checked_inputs(stage, inventory, sources)
    checking_bindings(stage, inventory, sources)
    # Evaluate only expressions re-extracted byte-for-byte from trusted compiler
    # output, validated against the same staged runtime. No application module
    # execution or native JSON parser is involved.
    validation = r'''
const fs=require('node:fs'),vm=require('node:vm');
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const context=vm.createContext({});
vm.runInContext('var module={exports:{}};var exports=module.exports;var process={env:{},stdout:{write(){}},stderr:{write(){}}};\n'+input.runtime,context,{timeout:1000});
context.hosts=input.hosts;
vm.runInContext(`for(const hosts of globalThis.hosts)for(const [id,expression] of Object.entries(hosts)){
 const declared=eval('('+expression+')'),raw={};
 for(const [name,spec]of Object.entries(declared)){
  if(!['class','function'].includes(spec.$k)||typeof spec.$d!=='string')throw Error('Unknown host ABI');
  raw[name]=spec.$k==='class'?{$kind:'class',$classname:spec.$d}:()=>null;
 }
 // Let this exact compiler runtime parse/validate invocation and nominal ABI.
 module.exports.loadHost(raw,declared,id);
}`,context,{timeout:1000});
'''
    subprocess.run(['node', '-e', validation], input=json.dumps({
        'runtime': inventory['bundles']['application']['files'][-1]['source'],
        'hosts': [inventory['bundles'][n]['hosts'] for n in BUNDLES]}),
        text=True, check=True, capture_output=True)
    return inventory


def c_string(text):
    # Octal bytes avoid raw-string delimiters, C++ universal-character restrictions,
    # trigraphs, and accidental reinterpretation of emitted UTF-16 JS escapes.
    data = text.encode('utf-8')
    return '\n'.join('"' + ''.join(f'\\{b:03o}' for b in data[i:i+96]) + '"'
                     for i in range(0, len(data), 96)) or '""'


def declarations(hosts):
    return '{' + ','.join(json.dumps(k) + ':' + v for k, v in sorted(hosts.items())) + '}'


def header(inventory):
    lines = ['// Generated from validated compiler inventory. DO NOT EDIT.', '#pragma once',
             '#include <cstddef>', 'namespace embedding_native {',
             'struct Module { const char* path; const char* source; };',
             'struct Bundle { const char* name; const char* entry; const Module* modules; std::size_t count; };']
    for name in BUNDLES:
        bundle = inventory['bundles'][name]
        lines.append(f'static const Module {name}_modules[] = {{')
        for item in bundle['files']:
            lines.append('{' + c_string(item['path']) + ',\n' + c_string(item['source']) + '},')
        lines.append('};')
    lines.append('static const Bundle bundles[] = {')
    for name in BUNDLES:
        lines.append('{' + c_string(name) + ',' + c_string(inventory['bundles'][name]['entryPath'])
                     + f', {name}_modules, sizeof({name}_modules)/sizeof(Module)' + '},')
    lines.append('};')
    # Register generation's declarations before controller initialization: protocol
    # record conversion can require declarations beyond the public protocol bundle.
    merged = {}
    for name in BUNDLES:
        for host, expression in inventory['bundles'][name]['hosts'].items():
            if host in merged and merged[host] != expression:
                raise ValueError(f'Conflicting bundle ABI: {host}')
            merged[host] = expression
    script = 'globalThis.protocolDeclarations=' + declarations(merged) + ';\n'
    script += 'globalThis.generationDeclarations=' + declarations(inventory['bundles']['generation']['hosts']) + ';\n'
    lines.append('static const char* const declarations =\n' + c_string(script) + ';')
    for name in BINDINGS:
        lines.append('static const char* const ' + name.replace('-', '_') + ' =\n'
                     + c_string(inventory['bindings'][name]['sourceText']) + ';')
    if inventory['testOnly']:
        lines.append('#define EMBEDDING_NATIVE_HAS_CHECKING 1')
        lines.append('static const char* const checking_session =\n'
                     + c_string(inventory['checkingBindings']['checking-session']['sourceText']) + ';')
        lines.append('static const char* const checking_shared =\n'
                     + c_string(checking_shared(inventory)) + ';')
    compile_assets = {'runtime': inventory['bundles']['application']['files'][-1]['source'],
                      'std': {}, 'framework': {}, 'pack': inventory['compileInputs']['pack']['sourceText']}
    for key, item in inventory['compileInputs'].items():
        if key.startswith('framework/'):
            compile_assets['framework'][key[len('framework/'):-len('.deal')]] = item['sourceText']
    lines.append('static const char* const compile_assets =\n' + c_string(json.dumps(compile_assets, ensure_ascii=True)) + ';')
    # Fixed checked application identity and exact admitted declaration bytes.
    # This is an independent accessor, not a legacy compile-assets field or a
    # second runtime; the host does not yet consume it.
    lines.append('static const char* const checked_inputs =\n'
                 + c_string(json.dumps(checked_bundle(inventory['checkedInputs']), ensure_ascii=True)) + ';')
    entries = {name: inventory['bundles'][name]['entryPath'] for name in BUNDLES}
    ui = [m['path'] for m in inventory['bundles']['application']['modules'] if m['modulePath'] == 'ui.core']
    if len(ui) != 1:
        raise ValueError('Missing canonical application UI module')
    entries['ui'] = ui[0]
    bootstrap = 'globalThis.generationFactories=Object.freeze(__nativeBundles.generation);\n'
    bootstrap += 'globalThis.generationEntry=' + json.dumps(entries['generation']) + ';\n'
    bootstrap += '__bootInventory(__nativeBundles.application,__nativeBundles.controller,' + json.dumps(entries) + ');\n'
    lines.append('static const char* const bootstrap =\n' + c_string(bootstrap) + ';')
    lines.append('} // namespace embedding_native\n')
    return '\n'.join(lines)


def package(stage, output=None, allow_local_candidate=False):
    stage = stage.resolve(strict=True)
    inventory = validate(stage)
    if inventory['testOnly'] is True and not allow_local_candidate:
        raise ValueError('Local-candidate inventory is test-only; explicit --allow-local-candidate required')
    text = header(inventory)  # all validation/generation before touching a target
    target = output or stage / 'controller_bundle.h'
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=target.name + '.', dir=target.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--allow-local-candidate', action='store_true')
    args = parser.parse_args()
    print(f'wrote {package(args.stage, args.output, args.allow_local_candidate)} atomically')


if __name__ == '__main__':
    main()
