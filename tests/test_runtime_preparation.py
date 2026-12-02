"""Check local-runtime pin enforcement and recoverable migration using fixture bytes."""
import json
from pathlib import Path
import platform
import sys
import tempfile
import unittest
from unittest.mock import patch

PRODUCT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PRODUCT / 'scripts'))
import prepare_runtime
import runtime_config


class RuntimePreparationTests(unittest.TestCase):
    def setUp(self):
        runs = PRODUCT / '.local/test-runtime-preparation'
        runs.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=runs)) / 'product'
        self.root.mkdir()
        self.cache = self.root / '.local/inputs/runtime'
        self.source = self.write(self.root / '.local/inputs/runtime/unpacked/node-fixture/bin/node', b'approved node')
        self.node = self.write(self.root / '.local/runtime/node/bin/node', b'previous node')
        self.firefox = self.root / '.local/runtime/Firefox.app/Contents/MacOS/firefox'
        archive = self.write(self.root / '.local/inputs/runtime/node-fixture.tar.gz', b'archive')
        lock = self.write(self.root / 'pnpm-lock.yaml', b'lock')
        self.pins = {
            'node': {'archiveUrl': 'https://example.invalid/node-fixture.tar.gz',
                     'archiveSha256': runtime_config.digest(archive), 'executableSha256': runtime_config.digest(self.source)},
            'firefox': {'executableSha256': 'unused optional smoke fixture'},
            'python': {'version': platform.python_version()},
            'javascript': {'lockfile': lock.name, 'sha256': runtime_config.digest(lock)},
        }
        (self.root / 'runtime-lock.json').write_text(json.dumps(self.pins))
        for module in (prepare_runtime, runtime_config):
            fields = dict(ROOT=self.root, NODE=self.node)
            if module is runtime_config:
                fields['FIREFOX'] = self.firefox
            patcher = patch.multiple(module, **fields)
            patcher.start()
            self.addCleanup(patcher.stop)

    @staticmethod
    def write(path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_existing_node_is_preserved_and_local_copy_is_used(self):
        prepare_runtime.stage_node(self.cache, self.pins)
        self.assertFalse(self.node.is_symlink())
        self.assertEqual(self.node.read_bytes(), self.source.read_bytes())
        previous = list(self.node.parent.glob('.previous-node-*'))
        self.assertEqual([p.read_bytes() for p in previous], [b'previous node'])
        runtime_config.verify_runtime(browser=False)
        prepare_runtime.stage_node(self.cache, self.pins)
        self.assertEqual(list(self.node.parent.glob('.previous-node-*')), previous)

    def test_unapproved_source_does_not_replace_existing_runtime(self):
        self.source.write_bytes(b'changed node')
        with self.assertRaisesRegex(RuntimeError, 'does not match pins'):
            prepare_runtime.stage_node(self.cache, self.pins)
        self.assertFalse(self.node.is_symlink())
        self.assertEqual(self.node.read_bytes(), b'previous node')
        self.assertEqual(list(self.node.parent.glob('.previous-node-*')), [])

    def test_later_local_runtime_change_is_rejected_before_launch(self):
        prepare_runtime.stage_node(self.cache, self.pins)
        self.node.write_bytes(b'changed node')
        with self.assertRaisesRegex(RuntimeError, 'Runtime pin mismatch'):
            runtime_config.verify_runtime(browser=False)


if __name__ == '__main__':
    unittest.main()
