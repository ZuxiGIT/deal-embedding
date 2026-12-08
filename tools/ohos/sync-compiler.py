#!/usr/bin/env python3
"""Synchronize the native compiler from deal/arkts/src, or check for drift."""
import argparse
from pathlib import Path
import shutil
from dependencies import selected_paths

ROOT = Path(__file__).resolve().parents[2]
SOURCE = selected_paths()['deal'] / 'arkts' / 'src'
DEST = ROOT / 'ohos/embedding/src/main/ets/deal-compiler'


def sources(root):
    return {path.relative_to(root): path.read_bytes() for path in root.rglob('*.ets')}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    if not SOURCE.is_dir():
        raise SystemExit('Canonical compiler source directory is missing: ' + str(SOURCE))
    expected = sources(SOURCE)
    required = ('main.ets', 'compiler.ets', 'project/compile.ets', 'ast/nodes.ets', 'parser/parser.ets')
    missing = [name for name in required if not expected.get(Path(name))]
    if not expected or missing:
        raise SystemExit('Canonical compiler sources are empty or incomplete: ' + ', '.join(missing))
    actual = sources(DEST)
    changed = sorted(path for path in expected.keys() | actual.keys()
                     if expected.get(path) != actual.get(path))
    if args.check and changed:
        raise SystemExit('Native compiler drift:\n' + '\n'.join(str(p) for p in changed))
    if not args.check:
        for path in changed:
            target = DEST / path
            if path not in expected:
                target.unlink()
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(SOURCE / path, target)
    print('Native compiler ' + ('matches source' if args.check else 'synchronized'))


if __name__ == '__main__':
    main()
