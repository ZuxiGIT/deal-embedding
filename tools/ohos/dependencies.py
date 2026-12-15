"""Strict library-local dependency admission; explicit nonpublication candidate lane."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / 'dependencies.lock.json'
CANDIDATE = {
    'deal': '6d5735bc611ae70a80ca18f33feb365509217caf',
    'ui': '45e52a991e8f116b38913f2a4a6815edf2b2d7f2',
}
CANDIDATE_MANIFEST = '153bcb718c55363d13f95192f634b2813f18b15159bdde2c38504542a9f76160'
CANDIDATE_BASE_MANIFEST = '153bcb718c55363d13f95192f634b2813f18b15159bdde2c38504542a9f76160'
CANDIDATE_UI_MANIFEST = 'aa3a24b3f4c361da13c80710280a807edfe9dbcfd80612389f9a3f5cbbd55880'


def file_set_hash(files):
    return hashlib.sha256((json.dumps(files, indent=2, sort_keys=True) + '\n').encode()).hexdigest()


def git(directory, *args):
    return subprocess.check_output(['git', '-C', str(directory), *args], stderr=subprocess.DEVNULL)


def source_manifest(paths):
    result = {}
    for name, checkout in paths.items():
        if Path(os.fsdecode(git(checkout, 'rev-parse', '--show-toplevel')).strip()).resolve() != checkout:
            raise ValueError(f'{name}: not a checkout root')
        # Only library inputs, never application/test files from this repository.
        scope = ('core', 'api', 'ui', 'docs/spec-v0.9.md', 'dependencies.lock.json', 'ohos',
                 'tools/ohos', 'tools/controller-mechanisms.d.deal', 'tools/application-consumer.deal',
                 'tools/pack-conformance.py', 'tools/ui-vocabulary.json',
                 *('android/assets/embedding/bindings/' + name + '.js'
                   for name in ('sandbox', 'protocol-host', 'public-protocol', 'generation-session',
                                'renderer-admission', 'text-pattern'))) if name == 'embedding' else ()
        if name == 'embedding' and os.environ.get('DEAL_NATIVE_TEST_MODE') == 'local-candidate':
            scope += tuple('android/assets/embedding/bindings/' + name for name in
                           ('checking-policy.js', 'checking-session.js', 'persisted-copy.js'))
        files = set(git(checkout, 'ls-files', '-z', '--', *scope).decode().split('\0') +
                    git(checkout, 'ls-files', '--others', '--exclude-standard', '-z', '--', *scope).decode().split('\0')) - {''}
        if name != 'embedding' and git(checkout, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'):
            raise ValueError(f'{name}: ignored dependency files are not admitted')
        hashes = {}
        for relative in sorted(files):
            file = checkout / relative
            # Never traverse a symbolic link to admit an external source.
            if file.is_symlink():
                hashes[relative] = {'symlink': os.readlink(file)}
            elif file.is_file():
                hashes[relative] = hashlib.sha256(file.read_bytes()).hexdigest()
        result[name] = {'path': str(checkout), 'revision': git(checkout, 'rev-parse', 'HEAD').decode().strip(),
                        'status': git(checkout, 'status', '--porcelain', '--untracked-files=all').decode(), 'files': hashes}
    return result


def pins():
    entries = json.loads(LOCK.read_text())['dependencies']
    return {'deal': entries['deal']['commit'], 'ui': entries['deal-ui']['commit'],
            'embedding': git(ROOT, 'rev-parse', 'HEAD').decode().strip()}


def absolute_root(value):
    path = Path(value)
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise ValueError('Dependency root must be an explicit absolute non-symlink path')
    if (not (path / '.git').is_dir() or (path / '.git').is_symlink()
            or (path / '.git/objects/info/alternates').exists()):
        raise ValueError('Expected independent dependency checkout: ' + str(path))
    return path


def selected_paths():
    mode = os.environ.get('DEAL_NATIVE_TEST_MODE', '')
    if os.environ.get('DEAL_ALLOW_LOCAL_DEPS') or os.environ.get('DEAL_NATIVE_EMBEDDING_ROOT'):
        raise ValueError('Implicit local dependency overrides are forbidden')
    if mode == 'local-candidate':
        if os.environ.get('DEAL_ROOT') or os.environ.get('DEAL_UI_ROOT'):
            raise ValueError('Mixed production and candidate dependency configuration')
        paths = {'deal': absolute_root(os.environ.get('DEAL_NATIVE_COMPILER_ROOT', '')),
                 'ui': absolute_root(os.environ.get('DEAL_NATIVE_UI_ROOT', ''))}
    elif not mode:
        if any(os.environ.get(k) for k in ('DEAL_NATIVE_COMPILER_ROOT', 'DEAL_NATIVE_UI_ROOT', 'DEAL_NATIVE_BASE_ROOT', 'DEAL_NATIVE_MANIFEST')):
            raise ValueError('Candidate dependency configuration requires explicit test mode')
        entries = json.loads(LOCK.read_text())['dependencies']
        paths = {'deal': absolute_root(os.environ.get('DEAL_ROOT') or str(ROOT / entries['deal']['path'])),
                 'ui': absolute_root(os.environ.get('DEAL_UI_ROOT') or str(ROOT / entries['deal-ui']['path']))}
    else:
        raise ValueError('Unsupported DEAL_NATIVE_TEST_MODE')
    return {**paths, 'embedding': ROOT}


def inspection():
    return source_manifest(selected_paths()), pins()


def inspect():
    sources, expected = inspection()
    for name in ('deal', 'ui'):
        item = sources[name]
        if item['revision'] != expected[name] or item['status']:
            raise ValueError(f'{name}: expected clean production pin {expected[name]}')
    return expected, sources


def candidate_inspect():
    sources, expected = inspection()
    if os.environ.get('DEAL_NATIVE_TEST_MODE') != 'local-candidate':
        raise ValueError('Candidate mode must be explicit')
    base = absolute_root(os.environ.get('DEAL_NATIVE_BASE_ROOT', ''))
    base_record = source_manifest({'deal': base})['deal']
    if (base_record['revision'] != CANDIDATE['deal'] or base_record['status']
            or file_set_hash(base_record['files']) != CANDIDATE_BASE_MANIFEST):
        raise ValueError('Candidate requires exact clean compiler base')
    if (sources['ui']['revision'] != CANDIDATE['ui'] or sources['ui']['status']
            or file_set_hash(sources['ui']['files']) != CANDIDATE_UI_MANIFEST):
        raise ValueError('Candidate requires exact clean UI pin')
    manifest_file = Path(os.environ.get('DEAL_NATIVE_MANIFEST', ''))
    if not manifest_file.is_absolute():
        raise ValueError('Explicit candidate manifest required')
    manifest = manifest_file.read_bytes()
    if hashlib.sha256(manifest).hexdigest() != CANDIDATE_MANIFEST:
        raise ValueError('Unrecognized compiler candidate source manifest')
    if sources['deal']['revision'] != CANDIDATE['deal'] or sources['deal']['files'] != json.loads(manifest):
        raise ValueError('Compiler candidate source drift')
    return {'mode': 'local-candidate', 'productionPins': expected, 'candidatePins': CANDIDATE,
            'candidateManifestSha256': CANDIDATE_MANIFEST, 'compilerBase': base_record, 'inputs': sources}


def admitted():
    if os.environ.get('DEAL_NATIVE_TEST_MODE'):
        return candidate_inspect()
    expected, sources = inspect()
    return {'mode': 'pinned', 'productionPins': expected, 'inputs': sources}


if __name__ == '__main__':
    if sys.argv[1:] == ['--paths']:
        admitted()
        print(json.dumps({name: str(checkout) for name, checkout in selected_paths().items()}))
    elif sys.argv[1:] == ['--inspect']:
        print(json.dumps(admitted(), sort_keys=True))
    else:
        raise SystemExit('Usage: dependencies.py --paths|--inspect')
