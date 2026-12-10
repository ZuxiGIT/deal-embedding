#!/usr/bin/env python3
"""Synchronization must fail without deleting the bundled compiler."""
import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
TOOLS = ROOT / 'tools/ohos'
FILE = TOOLS / 'sync-compiler.py'
sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location('sync_compiler', FILE)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
REQUIRED = ('main.ets', 'compiler.ets', 'project/compile.ets', 'ast/nodes.ets', 'parser/parser.ets')


class SyncCompiler(unittest.TestCase):
    def invoke(self, source, destination, check=False):
        with patch.object(sync, 'SOURCE', source), \
             patch.object(sync, 'DEST', destination), \
             patch.object(sys, 'argv', [str(FILE)] + (['--check'] if check else [])), \
             contextlib.redirect_stdout(io.StringIO()):
            sync.main()

    def test_unavailable_sources_preserve_destination(self):
        for mode in ('missing', 'empty', 'incomplete', 'empty-entry'):
            for check in (False, True):
                with self.subTest(mode=mode, check=check), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    source, destination = root / 'source', root / 'destination'
                    destination.mkdir()
                    (destination / 'keep.ets').write_bytes(b'original compiler bytes')
                    if mode != 'missing':
                        source.mkdir()
                    if mode in ('incomplete', 'empty-entry'):
                        for name in REQUIRED if mode == 'empty-entry' else ['main.ets']:
                            file = source / name
                            file.parent.mkdir(parents=True, exist_ok=True)
                            file.write_text('// source fixture')
                        if mode == 'empty-entry':
                            (source / 'compiler.ets').write_text('')
                    before = {p.name: p.read_bytes() for p in destination.iterdir()}
                    with self.assertRaises(SystemExit):
                        self.invoke(source, destination, check)
                    self.assertEqual({p.name: p.read_bytes() for p in destination.iterdir()}, before)

    def test_valid_sync_and_read_only_drift_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, destination = Path(tmp) / 'source', Path(tmp) / 'destination'
            destination.mkdir()
            (destination / 'stale.ets').write_text('stale')
            for name in REQUIRED:
                file = source / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('// fixture ' + name)
            with self.assertRaises(SystemExit):
                self.invoke(source, destination, check=True)
            self.assertTrue((destination / 'stale.ets').exists())
            self.invoke(source, destination)
            self.assertEqual(sync.sources(source), sync.sources(destination))
            self.invoke(source, destination, check=True)
            (source / 'compiler.ets').write_bytes(b'// updated compiler')
            (source / 'added.ets').write_bytes(b'// new source')
            self.invoke(source, destination)
            self.assertEqual(sync.sources(source), sync.sources(destination))
            self.invoke(source, destination, check=True)


if __name__ == '__main__':
    unittest.main()
