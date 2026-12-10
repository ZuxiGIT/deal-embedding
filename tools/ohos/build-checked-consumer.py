#!/usr/bin/env python3
"""Assemble and build the isolated checked-compile consumer (test-only).

This tool packages a disposable Stage HAP that consumes an explicitly prepared
test-only source HAR. It copies the maintained consumer-owned worker entry and
the unchanged Android numeric fixture from this repository, then builds through
the installed `arkui-hvigor` wrapper. It never signs, installs, launches, or
changes production pins, public exports or the library build.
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

import dependencies

ROOT = dependencies.ROOT
TOOLS = Path(__file__).resolve().parent
SKELETON = ROOT / 'tests/ohos/checked-worker/consumer'
WORKER = ROOT / 'ohos/checked-worker/compiler-worker.ets'
FIXTURE = ROOT / 'tests/android/TargetTransportChecks.kt'
REQUIRED_EXPORT = b"buildPackagedCheckedWorkerInputs"
REQUIRED_WORKER_EXPORT = b"compileCheckedWorkerRequest"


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


def verify_har(path):
    if not path.is_absolute() or not path.is_file():
        raise SystemExit('Expected an absolute candidate HAR file')
    with tarfile.open(path, 'r:gz') as tar:
        names = {member.name for member in tar.getmembers() if member.isfile()}
        required = {'package/Index.ets', 'package/src/main/ets/CheckedCompileWorkerWire.ets',
                    'package/src/main/ets/CheckedWorkerInputs.ets',
                    'package/src/main/ets/CheckedConsumerApi.ets',
                    'package/src/main/resources/rawfile/generated/manifest.json'}
        if not required.issubset(names):
            raise SystemExit('Candidate HAR is missing checked sources: '
                             + ', '.join(sorted(required - names)))
        index = tar.extractfile('package/Index.ets').read()
        if REQUIRED_EXPORT not in index or REQUIRED_WORKER_EXPORT not in index:
            raise SystemExit('Candidate HAR does not expose the test-only checked entry')
        manifest = json.loads(tar.extractfile(
            'package/src/main/resources/rawfile/generated/manifest.json').read())
        if manifest.get('testOnly') is not True:
            raise SystemExit('Candidate HAR is not marked testOnly')
        return {'sha256': digest(path.read_bytes()), 'size': path.stat().st_size,
                'testOnly': True, 'indexSha256': digest(index),
                'manifestSha256': digest(json.dumps(manifest, sort_keys=True).encode())}


def run(args, log):
    with log.open('w') as stream:
        subprocess.run([str(a) for a in args], cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--har', required=True, type=Path, help='Absolute test-only candidate HAR')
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
    provenance = verify_har(args.har.resolve())
    out.mkdir(parents=True)
    consumer = out / 'consumer'
    shutil.copytree(SKELETON, consumer)
    libs = consumer / 'libs'
    libs.mkdir()
    shutil.copyfile(args.har.resolve(), libs / 'embedding.har')
    workers = consumer / 'entry/src/main/ets/workers'
    workers.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(WORKER, workers / 'compiler-worker.ets')
    deal, dealui = fixture_sources()
    write_fixture(consumer / 'entry/src/main/ets/fixture/Fixture.ets', deal, dealui)
    run([args.wrapper, consumer, '--mode', 'release', '--directory', out / 'out', '--json'],
        out / 'consumer-hvigor.log')
    artifact = consumer / 'entry/build/default/outputs/default/entry-default-unsigned.hap'
    if not artifact.is_file() or artifact.is_symlink() or artifact.stat().st_size == 0:
        candidates = sorted((consumer / 'entry/build/default/outputs/default').glob('*.hap'))
        if len(candidates) != 1:
            raise SystemExit('No successful unsigned consumer HAP')
        artifact = candidates[0]
    shutil.copyfile(artifact, out / 'consumer-unsigned.hap')
    result = {'artifact': str((out / 'consumer-unsigned.hap').resolve()),
              'sha256': digest((out / 'consumer-unsigned.hap').read_bytes()),
              'size': (out / 'consumer-unsigned.hap').stat().st_size,
              'signed': False, 'workerEntry': digest(WORKER.read_bytes()),
              'fixtureSha256': digest((deal + '\0' + dealui).encode()),
              'fixtureDealBytes': len(deal.encode()), 'fixtureViewBytes': len(dealui.encode()),
              'har': provenance}
    (out / 'consumer-artifact.json').write_text(json.dumps(result, indent=2, sort_keys=True) + '\n')
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
