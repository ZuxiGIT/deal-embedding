#!/usr/bin/env python3
"""Assemble and build the isolated checked-execution consumer (test-only).

This tool packages a disposable Stage HAP from candidate HAR evidence, the
maintained consumer-owned worker entry, and the unchanged Android numeric
fixture. It stages the exact runtime bytes already linked into the HAR (the
private staging API needs them as input), then builds through the installed
`arkui-hvigor` wrapper. It never signs, installs, launches, or changes
production pins, public exports or the library build.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import zipfile

import dependencies

ROOT = dependencies.ROOT
TOOLS = Path(__file__).resolve().parent
SKELETON = ROOT / 'tests/ohos/checked-worker/consumer'
WORKER = ROOT / 'ohos/checked-worker/compiler-worker.ets'
FIXTURE = ROOT / 'tests/android/TargetTransportChecks.kt'
REQUIRED_EXPORT = b"buildPackagedCheckedWorkerInputs"
REQUIRED_WORKER_EXPORT = b"compileCheckedWorkerRequest"
CHECKING_RESOURCES = {'bootstrap.html', 'sandbox.js', 'checkpoint.js', 'persisted-copy.js',
                      'text-pattern.js', 'renderer-admission.js', 'checking-session.js', 'checking-adapter.js',
                      'prop-constraints.json', 'card-profile.json', 'prop-declarations.json'}
RESOURCE_PREFIX = 'package/src/main/resources/rawfile/generated/'
RUNTIME_RAWFILE = 'checked-fixture/deal-runtime.js'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fixture_sources():
    # Do not edit or normalize the unchanged Android numeric fixture.
    parts = FIXTURE.read_text().split('"""')
    if len(parts) < 4:
        raise SystemExit('Expected the Android target transport source fixture')
    return parts[1].strip() + '\n', parts[3].strip() + '\n'


def write_fixture(target, deal, dealui):
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text('// Generated from tests/android/TargetTransportChecks.kt; do not edit.\n'
                      + 'export const DEAL_SOURCE: string = ' + json.dumps(deal) + ';\n'
                      + 'export const DEALUI_SOURCE: string = ' + json.dumps(dealui) + ';\n')


def candidate_inputs(evidence_path):
    evidence_bytes = evidence_path.read_bytes()
    evidence = json.loads(evidence_bytes)
    har = Path(evidence['artifact'])
    if not evidence_path.is_absolute() or not har.is_absolute() or not har.is_file():
        raise SystemExit('Expected absolute candidate HAR evidence and artifact paths')
    if evidence.get('testOnly') is not True or evidence.get('sourceHar') is not True:
        raise SystemExit('Expected test-only source HAR evidence')
    har_bytes = har.read_bytes()
    har_sha = digest(har_bytes)
    if har_sha != evidence['sha256'] or len(har_bytes) != evidence['size']:
        raise SystemExit('Candidate HAR does not match the evidence')
    with tarfile.open(har, 'r:gz') as tar:
        def member(name):
            data = tar.extractfile(name).read()
            if digest(data) != evidence['files'].get(name):
                raise SystemExit('Candidate HAR member does not match evidence: ' + name)
            return data

        index = member('package/Index.ets')
        exports = (REQUIRED_EXPORT, REQUIRED_WORKER_EXPORT, b'stageSuppliedCandidate', b'CheckedExecutionOwner',
                   b'configureCheckingRenderer', b'CHECKING_ASSETS', b'ExecutionWeb')
        if any(symbol not in index for symbol in exports):
            raise SystemExit('Candidate HAR does not expose the checked execution fixture surface')
        for name in ('CheckedCompileWorkerWire', 'CheckedWorkerInputs', 'CheckedConsumerApi',
                     'CheckedCandidateStage', 'CheckedExecutionOwner', 'ExecutionWeb'):
            member('package/src/main/ets/' + name + '.ets')
        manifest_bytes = member(RESOURCE_PREFIX + 'manifest.json')
        manifest = json.loads(manifest_bytes)
        if manifest.get('testOnly') is not True:
            raise SystemExit('Candidate HAR manifest is not marked testOnly')
        resources = {}
        for name in sorted(CHECKING_RESOURCES):
            data = member(RESOURCE_PREFIX + name)
            if digest(data) != manifest['resources'].get(name):
                raise SystemExit('Candidate rawfile does not match its own manifest: ' + name)
            resources['generated/' + name] = digest(data)
        native = member('package/libs/arm64-v8a/libjsvmhost.so')

    stage = Path(evidence['nativeStage'])
    inventory_bytes = (stage / 'inventory.json').read_bytes()
    if not stage.is_absolute() or digest(inventory_bytes) != evidence['nativeInventorySha256']:
        raise SystemExit('Native inventory does not match candidate HAR evidence')
    inventory = json.loads(inventory_bytes)
    dependencies_bytes = (stage / 'dependencies.json').read_bytes()
    if (inventory.get('testOnly') is not True
            or inventory['provenance']['dependencies.json'] != digest(dependencies_bytes)
            or json.loads(dependencies_bytes) != manifest['sourceProvenance']):
        raise SystemExit('Native inventory is not from this test-only candidate')
    runtime_entry = inventory['bundles']['application']['runtime']
    if runtime_entry['path'] != 'deal/runtime.js':
        raise SystemExit('Unexpected candidate application runtime path')
    runtime = (stage / 'application/assets/deal/runtime.js').read_bytes()
    if not runtime or digest(runtime) != runtime_entry['sha256'] or runtime not in native:
        raise SystemExit('Staged runtime is not the runtime linked into the candidate HAR')
    resources[RUNTIME_RAWFILE] = digest(runtime)
    provenance = {'artifact': str(har), 'evidence': str(evidence_path), 'evidenceSha256': digest(evidence_bytes),
                  'sha256': har_sha, 'size': len(har_bytes), 'testOnly': True, 'indexSha256': digest(index),
                  'manifestSha256': digest(manifest_bytes), 'nativeInventorySha256': digest(inventory_bytes)}
    return har_bytes, runtime, provenance, resources


def verify_hap(artifact, rawfiles, runtime):
    with zipfile.ZipFile(artifact) as hap:
        for path, sha in rawfiles.items():
            if digest(hap.read('resources/rawfile/' + path)) != sha:
                raise SystemExit('Packaged rawfile differs from candidate input: ' + path)
        if runtime not in hap.read('libs/arm64-v8a/libjsvmhost.so'):
            raise SystemExit('Packaged native library lacks the candidate runtime')
        if not hap.read('ets/modules.abc'):
            raise SystemExit('Packaged consumer is missing compiled ArkTS')


def run(args, log):
    with log.open('w') as stream:
        subprocess.run([str(a) for a in args], cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--har-evidence', required=True, type=Path,
                        help='Absolute test-only har-artifact.json from the candidate build')
    parser.add_argument('--output', required=True, type=Path,
                        help='Fresh absolute evidence directory outside the repository')
    parser.add_argument('--wrapper', required=True, type=Path, help='Absolute installed arkui-hvigor')
    args = parser.parse_args()
    if os.environ.get('DEAL_NATIVE_TEST_MODE') != 'local-candidate':
        raise SystemExit('Only the explicit nonpublication candidate lane is supported')
    out = args.output.resolve()
    if out.is_relative_to(ROOT) or not args.output.is_absolute():
        raise SystemExit('Specify an absolute external evidence directory')
    if out.exists():
        raise SystemExit('Output directory must not exist')
    if args.wrapper.name != 'arkui-hvigor' or not args.wrapper.is_absolute() or not args.wrapper.is_file():
        raise SystemExit('Expected the installed arkui-hvigor wrapper')
    har, runtime, provenance, rawfiles = candidate_inputs(args.har_evidence)
    out.mkdir(parents=True)
    consumer = out / 'consumer'
    shutil.copytree(SKELETON, consumer)
    libs = consumer / 'libs'
    libs.mkdir()
    (libs / 'embedding.har').write_bytes(har)
    runtime_file = consumer / 'entry/src/main/resources/rawfile' / RUNTIME_RAWFILE
    runtime_file.parent.mkdir(parents=True)
    runtime_file.write_bytes(runtime)
    workers = consumer / 'entry/src/main/ets/workers'
    workers.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(WORKER, workers / 'compiler-worker.ets')
    deal, dealui = fixture_sources()
    write_fixture(consumer / 'entry/src/main/ets/fixture/Fixture.ets', deal, dealui)
    run([args.wrapper, consumer, '--mode', 'release', '--directory', out / 'out', '--json'],
        out / 'consumer-hvigor.log')
    artifact = consumer / 'entry/build/default/outputs/default/entry-default-unsigned.hap'
    if not artifact.is_file() or artifact.is_symlink() or artifact.stat().st_size == 0:
        raise SystemExit('No successful unsigned consumer HAP')
    verify_hap(artifact, rawfiles, runtime)
    shutil.copyfile(artifact, out / 'consumer-unsigned.hap')
    result = {'artifact': str((out / 'consumer-unsigned.hap').resolve()),
              'sha256': digest((out / 'consumer-unsigned.hap').read_bytes()),
              'size': (out / 'consumer-unsigned.hap').stat().st_size,
              'signed': False, 'workerEntry': digest(WORKER.read_bytes()),
              'fixtureSha256': digest((deal + '\0' + dealui).encode()),
              'fixtureDealBytes': len(deal.encode()), 'fixtureViewBytes': len(dealui.encode()),
              'har': provenance, 'verifiedRawfiles': rawfiles}
    (out / 'consumer-artifact.json').write_text(json.dumps(result, indent=2, sort_keys=True) + '\n')
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
