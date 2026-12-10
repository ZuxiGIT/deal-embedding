#!/usr/bin/env python3
"""Ordinary OHOS dependency admission: clean pins, read-only drift and explicit roots.

These are disposable local repositories; no network, real checkout edits or
publishable candidate state is touched. Adversarial filesystem cases (symlinked
checkout, alternates) are intentionally out of this ordinary lane.
"""
from contextlib import ExitStack
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
FILE = ROOT / 'tools/ohos/dependencies.py'
CLEARED = ['DEAL_ROOT', 'DEAL_UI_ROOT', 'DEAL_ALLOW_LOCAL_DEPS', 'DEAL_NATIVE_EMBEDDING_ROOT',
           'DEAL_NATIVE_TEST_MODE', 'DEAL_NATIVE_COMPILER_ROOT', 'DEAL_NATIVE_UI_ROOT',
           'DEAL_NATIVE_BASE_ROOT', 'DEAL_NATIVE_MANIFEST']


def git(root, *args):
    return subprocess.check_output([
        'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', *args,
    ], cwd=root, text=True).strip()


class OhosDependencyPins(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'embedding'
        self.root.mkdir()
        git(self.root, 'init', '-q')
        (self.root / 'README.md').write_text('framework root\n')
        git(self.root, 'add', 'README.md')
        git(self.root, 'commit', '-qm', 'root')
        self.paths = {}
        entries = {}
        for name, relative in [('deal', 'dependencies/deal'), ('deal-ui', 'dependencies/deal-ui')]:
            checkout = self.root / relative
            checkout.mkdir(parents=True)
            git(checkout, 'init', '-q')
            (checkout / 'source.ets').write_text('pinned\n')
            git(checkout, 'add', 'source.ets')
            git(checkout, 'commit', '-qm', 'pin')
            entries[name] = {'path': relative, 'repository': 'https://example.invalid/' + name,
                             'commit': git(checkout, 'rev-parse', 'HEAD')}
            self.paths[name] = checkout
        self.lock = self.root / 'dependencies.lock.json'
        self.lock.write_text(json.dumps({'version': 1, 'dependencies': entries}))
        spec = importlib.util.spec_from_file_location('ohos_dependencies', FILE)
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        patches = ExitStack()
        self.addCleanup(patches.close)
        patches.enter_context(patch.object(self.module, 'ROOT', self.root))
        patches.enter_context(patch.object(self.module, 'LOCK', self.lock))
        environment = {key: value for key, value in os.environ.items() if key not in CLEARED}
        patches.enter_context(patch.dict(os.environ, environment, clear=True))

    def test_clean_pins_resolve_the_explicit_absolute_checkouts(self):
        pins, sources = self.module.inspect()
        self.assertEqual(pins, {
            'deal': json.loads(self.lock.read_text())['dependencies']['deal']['commit'],
            'ui': json.loads(self.lock.read_text())['dependencies']['deal-ui']['commit'],
            'embedding': git(self.root, 'rev-parse', 'HEAD'),
        })
        for name, path in [('deal', self.paths['deal']), ('ui', self.paths['deal-ui'])]:
            self.assertEqual(sources[name]['path'], str(path))
            self.assertEqual(sources[name]['revision'], pins[name])
            self.assertEqual(sources[name]['status'], '')
            self.assertEqual(list(sources[name]['files']), ['source.ets'])
            self.assertEqual(len(sources[name]['files']['source.ets']), 64)

    def test_dirty_dependency_is_refused_without_resetting_source(self):
        source = self.paths['deal'] / 'source.ets'
        source.write_text('local\n')
        with self.assertRaisesRegex(ValueError, 'deal: expected clean production pin'):
            self.module.inspect()
        self.assertEqual(source.read_text(), 'local\n')

    def test_lock_revision_mismatch_is_refused(self):
        entries = json.loads(self.lock.read_text())
        entries['dependencies']['deal']['commit'] = '0' * 40
        self.lock.write_text(json.dumps(entries))
        with self.assertRaisesRegex(ValueError, 'deal: expected clean production pin'):
            self.module.inspect()

    def test_implicit_local_overrides_are_forbidden(self):
        for name in ['DEAL_ALLOW_LOCAL_DEPS', 'DEAL_NATIVE_EMBEDDING_ROOT']:
            with self.subTest(name=name), patch.dict(os.environ, {name: '1'}):
                with self.assertRaisesRegex(ValueError, 'Implicit local dependency overrides are forbidden'):
                    self.module.selected_paths()

    def test_production_roots_must_be_absolute_checkouts(self):
        with patch.dict(os.environ, {'DEAL_ROOT': 'dependencies/deal'}):
            with self.assertRaisesRegex(ValueError, 'explicit absolute non-symlink path'):
                self.module.selected_paths()

    def test_candidate_mode_requires_explicit_roots_and_rejects_mixed_configuration(self):
        with patch.dict(os.environ, {'DEAL_NATIVE_TEST_MODE': 'local-candidate', 'DEAL_ROOT': str(self.paths['deal'])}):
            with self.assertRaisesRegex(ValueError, 'Mixed production and candidate dependency configuration'):
                self.module.selected_paths()
        with patch.dict(os.environ, {'DEAL_NATIVE_TEST_MODE': 'local-candidate'}):
            with self.assertRaisesRegex(ValueError, 'explicit absolute non-symlink path'):
                self.module.selected_paths()

    def test_unknown_test_mode_is_refused(self):
        with patch.dict(os.environ, {'DEAL_NATIVE_TEST_MODE': 'other'}):
            with self.assertRaisesRegex(ValueError, 'Unsupported DEAL_NATIVE_TEST_MODE'):
                self.module.selected_paths()

    def test_ignored_dependency_files_are_not_admitted(self):
        checkout = self.paths['deal-ui']
        (checkout / '.gitignore').write_text('ignored.ets\n')
        git(checkout, 'add', '.gitignore')
        git(checkout, 'commit', '-qm', 'ignore')
        (checkout / 'ignored.ets').write_text('hidden\n')
        with self.assertRaisesRegex(ValueError, 'ignored dependency files are not admitted'):
            self.module.inspect()


if __name__ == '__main__':
    unittest.main()
