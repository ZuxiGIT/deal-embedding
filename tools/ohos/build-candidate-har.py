#!/usr/bin/env python3
"""Explicit nonpublishing SDK HAR proof through the installed app-only wrapper."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

import dependencies

ROOT = dependencies.ROOT
TOOLS = Path(__file__).resolve().parent
PROJECT = ROOT / 'ohos'


def run(args, log):
    with log.open('w') as stream:
        subprocess.run([str(a) for a in args], cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT, check=True)


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text + '\n')


def write_json(path, data):
    write(path, json.dumps(data, indent=2))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def harness(project):
    # This shell is needed only because arkui-hvigor requires an entry HAP.
    # It has no dependency on embedding and is not an input of assembleHar.
    shutil.copytree(PROJECT / 'AppScope', project / 'AppScope')
    shutil.copytree(PROJECT / 'hvigor', project / 'hvigor')
    shutil.copyfile(PROJECT / 'oh-package.json5', project / 'oh-package.json5')
    profile = json.loads((PROJECT / 'build-profile.json5').read_text())
    profile['app']['products'][0]['buildOption'] = {'strictMode': {'useNormalizedOHMUrl': True}}
    profile['modules'].append({'name': 'entry', 'srcPath': './entry', 'targets': [
        {'name': 'default', 'applyToProducts': ['default']}]})
    write_json(project / 'build-profile.json5', profile)
    write(project / 'hvigorfile.ts', """import { getHvigorNode, hvigor } from '@ohos/hvigor';
import { appTasks } from '@ohos/hvigor-ohos-plugin';
hvigor.nodesEvaluated(() => {
  const root = getHvigorNode(__filename);
  const library = root?.findModuleByName('embedding');
  const task = root?.getTaskByName('assembleApp');
  if (task === undefined || library === undefined) throw Error('SDK HAR task unavailable');
  task.dependsOn('assembleHar', library);
});
export default { system: appTasks, plugins: [] };""")
    app = json.loads((project / 'AppScope/app.json5').read_text())
    app['app'].update({'icon': '$media:placeholder', 'label': '$string:build_title'})
    write_json(project / 'AppScope/app.json5', app)
    write_json(project / 'AppScope/resources/base/element/string.json', {'string': [{'name': 'build_title', 'value': 'Embedding SDK build'}]})
    write_json(project / 'AppScope/resources/base/element/color.json', {'color': [{'name': 'build_background', 'value': '#284055'}]})
    write(project / 'AppScope/resources/base/media/placeholder.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#284055"/></svg>')
    entry = project / 'entry'
    write(entry / 'hvigorfile.ts', "export { hapTasks } from '@ohos/hvigor-ohos-plugin';")
    write_json(entry / 'oh-package.json5', {'name': 'entry', 'version': '1.0.0', 'dependencies': {}})
    write_json(entry / 'build-profile.json5', {'apiType': 'stageMode', 'buildOption': {}, 'targets': [{'name': 'default'}]})
    write_json(entry / 'src/main/module.json5', {'module': {'name': 'entry', 'type': 'entry',
        'mainElement': 'BuildAbility', 'deviceTypes': ['default'], 'deliveryWithInstall': True,
        'installationFree': False, 'abilities': [{'name': 'BuildAbility', 'srcEntry': './ets/entryability/BuildAbility.ets',
            'exported': False, 'startWindowIcon': '$media:placeholder', 'startWindowBackground': '$color:build_background'}]}})
    write(entry / 'src/main/ets/entryability/BuildAbility.ets', "import UIAbility from '@ohos.app.ability.UIAbility';\nexport default class BuildAbility extends UIAbility {}")
    library = project / 'embedding'
    library.mkdir()
    for name in ('src', 'Index.ets', 'build-profile.json5', 'oh-package.json5', 'hvigorfile.ts'):
        source = PROJECT / 'embedding' / name
        if source.is_dir():
            shutil.copytree(source, library / name)
        else:
            shutil.copyfile(source, library / name)
    profile = json.loads((library / 'build-profile.json5').read_text())
    profile['buildOption']['arkOptions'] = {'byteCodeHar': False}
    write_json(library / 'build-profile.json5', profile)
    # Test-only candidate export surface. The production module keeps Index.ets
    # unchanged; this harness copy exposes the opt-in checked compile entry so an
    # isolated launchable consumer worker can import it from `embedding`. The
    # checked wire sources are staged by prepare.py only in the explicit
    # nonpublication candidate lane, so this cannot affect production.
    index = library / 'Index.ets'
    index.write_text(index.read_text()
                     + "export { compileCheckedWorkerRequest } from './src/main/ets/CheckedCompileWorkerWire';\n"
                     + "export { buildPackagedCheckedWorkerInputs } from './src/main/ets/CheckedConsumerApi';\n"
                      + "export { CheckedExecutionOwner, configureCheckingRenderer, CHECKING_ASSETS } from './src/main/ets/CheckedExecutionOwner';\n"
                      + "export { stageSuppliedCandidate, CheckedStagedCandidate, CheckedStageResult } from './src/main/ets/CheckedCandidateStage';\n")


def inspect_har(project, artifact, provenance, stage):
    library = project / 'embedding'
    expected = {'package/Index.ets': library / 'Index.ets'}
    for folder in ('src/main/ets', 'src/main/resources/rawfile/generated', 'src/main/cpp/types'):
        for path in (library / folder).rglob('*'):
            if path.is_file():
                expected['package/' + path.relative_to(library).as_posix()] = path
    with tarfile.open(artifact, 'r:gz') as tar:
        members = tar.getmembers()
        names = [m.name for m in members if m.isfile()]
        if len(set(names)) != len(names) or any(not (m.isfile() or m.isdir()) for m in members):
            raise ValueError('Unexpected archive member type or duplicate')
        files = {n: tar.extractfile(n).read() for n in names}
    for name, path in expected.items():
        if files.get(name) != path.read_bytes():
            raise ValueError('Missing or changed HAR source: ' + name)
    metadata = json.loads(files['package/oh-package.json5'])
    module = json.loads(files['package/src/main/module.json'])['module']
    if metadata['name'] != 'embedding' or metadata['main'] != 'Index.ets' or metadata['metadata']['arkTSVersion'] != '1.1' or module['type'] != 'har':
        raise ValueError('Unexpected HAR package metadata')
    if module.get('requestPermissions') or module.get('abilities'):
        raise ValueError('HAR includes application permissions or abilities')
    resources = 'package/src/main/resources/rawfile/generated/'
    manifest = json.loads(files[resources + 'manifest.json'])
    if manifest['testOnly'] is not True or manifest['sourceProvenance'] != provenance:
        raise ValueError('HAR resource provenance mismatch')
    expected_resources = {'bootstrap.html', 'protocol.js', 'session.js', 'adapter.js', 'checkpoint.js',
                          'prop-constraints.json', 'card-profile.json', 'prop-declarations.json',
                          'text-pattern.js', 'renderer-admission.js', 'sandbox.js',
                          'persisted-copy.js', 'checking-session.js', 'checking-adapter.js'}
    if set(manifest['resources']) != expected_resources:
        raise ValueError('Unexpected HAR manifest resource inventory')
    for name, value in manifest['resources'].items():
        if digest(files[resources + name]) != value:
            raise ValueError('HAR runtime resource drift: ' + name)
    if set(n[len(resources):] for n in names if n.startswith(resources)) != expected_resources | {'manifest.json'}:
        raise ValueError('Unexpected HAR runtime resource')
    embedding_files = provenance['inputs']['embedding']['files']
    for name in ('text-pattern.js', 'renderer-admission.js', 'sandbox.js', 'persisted-copy.js', 'checking-session.js'):
        if manifest['resources'][name] != embedding_files['android/assets/embedding/bindings/' + name]:
            raise ValueError('HAR shared binding provenance mismatch: ' + name)
    if manifest['resources']['checking-adapter.js'] != embedding_files['ohos/checked-worker/checking-adapter.js']:
        raise ValueError('HAR checking adapter provenance mismatch')
    if digest(files['package/src/main/ets/CheckedExecutionOwner.ets']) != embedding_files['ohos/checked-worker/CheckedExecutionOwner.ets']:
        raise ValueError('HAR checking owner provenance mismatch')
    # The shared Deal UI runtime scripts are packaged verbatim; checkpoint.js keeps
    # Android's sandbox-evaluation ownership and is not part of RESOURCE_NAMES.
    for name in ('session.js', 'checkpoint.js'):
        if manifest['resources'][name] != provenance['inputs']['ui']['files']['runtime-js/' + name]:
            raise ValueError('HAR shared runtime script provenance mismatch: ' + name)
    native = files['package/libs/arm64-v8a/libjsvmhost.so']
    if native[:4] != b'\x7fELF' or native[4:6] != b'\x02\x01' or int.from_bytes(native[18:20], 'little') != 183 or int.from_bytes(native[16:18], 'little') != 3:
        raise ValueError('Expected ARM64 shared object')
    native_record = json.loads((stage / 'dependencies.json').read_text())
    if native_record != provenance:
        raise ValueError('Native inventory provenance mismatch')
    inventory = json.loads((stage / 'inventory.json').read_text())
    # Confirm actual trusted directly-copied runtime and bindings are embedded in the linked library.
    for name, bundle in inventory['bundles'].items():
        for item in [*bundle['modules'], bundle['runtime']]:
            data = (stage / name / 'assets' / item['path']).read_bytes()
            if digest(data) != item['sha256'] or data not in native:
                raise ValueError('Missing native bundle payload: ' + name + '/' + item['path'])
    for item in inventory['bindings'].values():
        data = (stage / item['path']).read_bytes()
        if digest(data) != item['sha256'] or data not in native:
            raise ValueError('Missing native binding: ' + item['path'])
    return {'artifact': str(artifact), 'sha256': digest(artifact.read_bytes()), 'size': artifact.stat().st_size,
            'sourceHar': True, 'testOnly': True, 'module': module, 'package': metadata,
            'files': {n: digest(data) for n, data in sorted(files.items())}, 'nativeInventorySha256': digest((stage / 'inventory.json').read_bytes()),
            'nativeStage': str(stage), 'headerSha256': digest((library / 'src/main/cpp/controller_bundle.h').read_bytes())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path, help='Fresh evidence directory outside the repository')
    parser.add_argument('--wrapper', required=True, type=Path, help='Absolute arkui-hvigor executable')
    args = parser.parse_args()
    if os.environ.get('DEAL_NATIVE_TEST_MODE') != 'local-candidate':
        raise SystemExit('Only the explicitly pinned nonpublication candidate lane is supported')
    out = args.output.resolve()
    if out.is_relative_to(ROOT) or not args.output.is_absolute() or not args.wrapper.is_absolute():
        raise SystemExit('Specify absolute external evidence directory and SDK wrapper')
    if args.wrapper.name != 'arkui-hvigor' or not args.wrapper.is_file():
        raise SystemExit('Expected installed arkui-hvigor wrapper')
    out.mkdir(parents=True, exist_ok=False)
    provenance = dependencies.admitted()
    run(['python3', TOOLS / 'prepare.py'], out / 'prepare.log')
    with (out / 'native.stderr.log').open('w') as stderr:
        stage = Path(subprocess.check_output(['node', TOOLS / 'build-native.cjs'], cwd=ROOT, stderr=stderr, text=True).strip())
    write(out / 'native-stage.txt', str(stage))
    run(['python3', TOOLS / 'gen_controller_bundle.py', '--stage', stage, '--output', PROJECT / 'embedding/src/main/cpp/controller_bundle.h', '--allow-local-candidate'], out / 'header.log')
    run(['python3', TOOLS / 'sync-compiler.py', '--check'], out / 'sync-check.log')
    if dependencies.admitted() != provenance:
        raise ValueError('Build source provenance changed')
    project = out / 'sdk-harness'
    harness(project)
    run([args.wrapper, project, '--mode', 'release', '--directory', out / 'wrapper-output', '--json'], out / 'sdk.log')
    log = project / '.hvigor/outputs/build-logs/build.log'
    shutil.copyfile(log, out / 'sdk-hvigor-build.log')
    for task in ('Finished :embedding:default@HarCompileArkTS', 'Finished :embedding:default@PackageHar', 'Finished :embedding:assembleHar'):
        if task not in log.read_text():
            raise ValueError('SDK did not execute ' + task)
    artifact = project / 'embedding/build/default/outputs/default/embedding.har'
    result = inspect_har(project, artifact, provenance, stage)
    if dependencies.admitted() != provenance:
        raise ValueError('Build source provenance changed during SDK assembly')
    write_json(out / 'har-artifact.json', result)
    print('Nonpublication source HAR:', artifact, result['sha256'])


if __name__ == '__main__':
    main()
