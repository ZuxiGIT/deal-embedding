import hashlib
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
COMPONENTS = ('ets', 'js', 'toolchains', 'native', 'previewer')
VERSION = '26.0.0.26'
FORBIDDEN = Path('/home/huawei/ohos/ohos/out')
def safe_path(value):
    path = Path(value)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('SDK inputs must be absolute paths without parent traversal')
    if path == FORBIDDEN or FORBIDDEN in path.parents:
        raise ValueError('Stale build directory is forbidden')
    for part in [*reversed(path.parents), path]:
        if part.is_symlink():
            raise ValueError('SDK inputs must not traverse symbolic links')
    return path


def ets_paths(sdk):
    ets = safe_path(str(sdk / 'ets'))
    dynamic = safe_path(str(ets / 'dynamic'))
    selected = dynamic if dynamic.is_dir() else ets
    loader = safe_path(str(selected / 'build-tools/ets-loader'))
    required = [loader / 'tsconfig.json', loader / 'node_modules/typescript/bin/tsc',
                loader / 'node_modules/typescript/lib/typescript.js',
                loader / 'node_modules/typescript/lib/lib.es2021.d.ts']
    for file in required:
        if not safe_path(str(file)).is_file():
            raise ValueError('Selected SDK has no complete dynamic ArkTS 1.1 checker and libraries')
    for name in ('api', 'arkts', 'kits'):
        if not safe_path(str(selected / name)).is_dir():
            raise ValueError(f'Selected SDK has no dynamic ArkTS 1.1 {name} declarations')
    return {'arkTSVersion': '1.1', 'etsRoot': str(selected), 'loader': str(loader),
            'typescriptLib': str(loader / 'node_modules/typescript/lib')}


def sdk_context():
    if not os.environ.get('OHOS_SDK') or not os.environ.get('ARKTS_AGENT_SDK_MANIFEST'):
        raise ValueError('Set OHOS_SDK to the downloaded ohos_sdk/26 directory and ARKTS_AGENT_SDK_MANIFEST to the kit SDK manifest')
    sdk = safe_path(os.environ['OHOS_SDK'])
    manifest = safe_path(os.environ['ARKTS_AGENT_SDK_MANIFEST'])
    manifest_bytes = manifest.read_bytes()
    declared = json.loads(manifest_bytes)['components']
    identities = {}
    for name in COMPONENTS:
        matches = [item for item in declared if item['name'] == f'ohos_sdk/26/{name}']
        if len(matches) != 1:
            raise ValueError(f'Missing or ambiguous SDK manifest component: {name}')
        item = matches[0]
        remote = item['remote']
        filename = f'{name}-linux-x64-{VERSION}-Beta.zip'
        if (item.get('destination') != 'ohos_sdk/26/' or remote.get('type') != 'multiplatform'
                or remote.get('linux', {}).get('type') != 'zip'
                or not remote['linux']['url'].endswith('/' + filename)):
            raise ValueError(f'SDK manifest does not pin {filename}')
        metadata = safe_path(str(sdk / name / 'oh-uni-package.json'))
        data = metadata.read_bytes()
        identity = json.loads(data)
        if (identity.get('version') != VERSION or str(identity.get('apiVersion')) != '26'
                or identity.get('releaseType') != 'Beta' or identity.get('path') != name):
            raise ValueError(f'{name} metadata does not match SDK {VERSION} API26 Beta')
        identities[name] = {'metadata': identity, 'sha256': hashlib.sha256(data).hexdigest(),
                            'source': remote['linux']['url']}
    return {'sdkRoot': str(sdk), 'manifestPath': str(manifest),
            'manifestSha256': hashlib.sha256(manifest_bytes).hexdigest(),
            'components': identities, 'language': ets_paths(sdk)}


def main():
    if sys.argv[1:] != ['--identity']:
        raise ValueError('Only --identity is supported; use SDK build wrapper for library compilation')
    print(json.dumps(sdk_context(), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError) as error:
        raise SystemExit(str(error)) from None
