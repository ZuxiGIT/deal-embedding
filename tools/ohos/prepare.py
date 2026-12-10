#!/usr/bin/env python3
"""Stage framework runtime resources, the canonical compiler and the candidate worker."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import dependencies

ROOT = dependencies.ROOT
TOOLS = Path(__file__).resolve().parent
MODULE = ROOT / 'ohos/embedding/src/main'


def main():
    provenance = dependencies.admitted()
    paths = dependencies.selected_paths()
    sdk = json.loads(subprocess.check_output(['python3', TOOLS / 'check-sdk.py', '--identity'], text=True))
    with tempfile.TemporaryDirectory(prefix='embedding-ohos-resources-') as directory:
        stage = Path(directory)
        tsc = Path(sdk['language']['loader']) / 'node_modules/typescript/bin/tsc'
        subprocess.run(['node', tsc, '--target', 'ES2020', '--module', 'commonjs', '--strict', '--skipLibCheck',
                        '--outDir', stage, TOOLS / 'bridge/Protocol.ts'], check=True)
        raw = stage / 'generated'
        raw.mkdir()
        protocol = (stage / 'Protocol.js').read_text()
        (raw / 'protocol.js').write_text('globalThis.ArkProtocol=(()=>{const exports={};\n' + protocol + '\nreturn exports;})();\n')
        shutil.copyfile(paths['ui'] / 'runtime-js/session.js', raw / 'session.js')
        # Android packages this transport as embedding/bindings/checkpoint.js and
        # SandboxProgram evaluates it as a raw script beside sandbox.js before the
        # binding factories. It is sandbox input, never an exact-origin page resource.
        shutil.copyfile(paths['ui'] / 'runtime-js/checkpoint.js', raw / 'checkpoint.js')
        for name in ('bootstrap.html', 'adapter.js'):
            shutil.copyfile(TOOLS / 'web' / name, raw / name)
        # The renderer input uses the same projections and validator as Android's
        # RendererContract/DealSessionBindings. These are host-only raw resources,
        # not additions to the legacy exact-origin RESOURCE_NAMES allowlist.
        subprocess.run(['python3', ROOT / 'tools/pack-conformance.py',
                        '--pack', ROOT / 'ui/platform.dealui-pack',
                        '--theme', ROOT / 'ui/theme.json',
                        '--constraints', ROOT / 'ui/prop-constraints.json',
                        '--inventory', ROOT / 'tools/ui-vocabulary.json',
                        '--assets', raw], check=True)
        for name in ('renderer-admission.js', 'text-pattern.js'):
            shutil.copyfile(ROOT / 'android/assets/embedding/bindings' / name, raw / name)
        resources = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(raw.iterdir())}
        subprocess.run(['python3', TOOLS / 'sync-compiler.py'], check=True)
        # The opt-in checked worker, input helper and private host lane are
        # package source only in the explicit nonpublication candidate lane.
        # They are copied next to CompileWorkerWire so their relative imports use
        # the synchronized compiler. Production preparation removes a previously
        # staged candidate copy and never publishes them.
        for name in ('CheckedCompileWorkerWire.ets', 'CheckedWorkerInputs.ets',
                     'CheckedEmbeddingHost.ets', 'CheckedConsumerApi.ets', 'PayloadConsumption.ets',
                     'CheckedCandidateStage.ets'):
            target = MODULE / 'ets' / name
            if provenance['mode'] == 'local-candidate':
                shutil.copyfile(ROOT / 'ohos/checked-worker' / name, target)
            else:
                target.unlink(missing_ok=True)
        if dependencies.admitted() != provenance:
            raise ValueError('Preparation inputs changed')
        (raw / 'manifest.json').write_text(json.dumps({'adapterVersion': 1,
            'testOnly': provenance['mode'] == 'local-candidate', 'sourceProvenance': provenance,
            'sdkProvenance': sdk, 'resources': resources}, indent=2, sort_keys=True) + '\n')
        target = MODULE / 'resources/rawfile/generated'
        if target.exists():
            shutil.rmtree(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(raw, target)
        shutil.copyfile(TOOLS / 'bridge/Protocol.ts', MODULE / 'ets/Protocol.ts')
        print('Prepared neutral resources:', ', '.join(resources))


if __name__ == '__main__':
    main()
