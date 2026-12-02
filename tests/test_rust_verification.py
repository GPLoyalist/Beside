"""Exact downloaded Rust artifacts, pinned sqv, offline container only.

No extraction or installation is performed; retained cases exercise the same
pre-extraction verifier used by install_rust.main.
"""
import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'build/firefox'), str(ROOT / 'build')]
import install_rust


@unittest.skipUnless(sys.platform == 'linux' and Path('/input/channel-rust-1.95.0.toml').is_file(),
                     'requires pinned offline builder and downloaded release fixtures')
class HistoricalRustTests(unittest.TestCase):
    def setUp(self):
        self.lock = json.loads((ROOT / 'build/firefox/build-lock.json').read_text())
        self.pin = copy.deepcopy(self.lock['rust'])
        self.root = Path(os.environ['BESIDE_RUST_TEST_ROOT']) / (self._testMethodName + '-' + uuid4().hex)
        self.inputs = self.root / 'input'
        self.inputs.mkdir(parents=True)
        for path in Path('/input').iterdir():
            if path.is_file():
                (self.inputs / path.name).symlink_to(path)
        self.source = self.root / ('firefox-' + self.lock['firefox']['version'])
        original = Path('/source') / self.source.name
        key = self.source / self.pin['keySource']
        key.parent.mkdir(parents=True)
        shutil.copy2(original / self.pin['keySource'], key)
        shutil.copy2(original.with_name(original.name + '.verify.json'),
                     self.source.with_name(self.source.name + '.verify.json'))
        self.calls = []
        self.real_run = subprocess.run

    def invoke(self):
        def observed(argv, **kwargs):
            result = self.real_run(argv, **kwargs)
            policy = Path(kwargs['env']['SEQUOIA_CRYPTO_POLICY']).read_text()
            self.calls.append({'argv': argv, 'exit': result.returncode,
                               'stdout': result.stdout, 'stderr': result.stderr, 'policy': policy})
            return result
        try:
            with patch.object(install_rust.subprocess, 'run', side_effect=observed):
                install_rust.verify_manifest(self.pin, self.inputs, self.source)
        finally:
            (self.root / 'sqv-calls.json').write_text(json.dumps(self.calls, indent=2) + '\n')

    def modify(self, name):
        path = self.inputs / name
        # Preserve the original symlink as evidence instead of deleting it.
        path.rename(path.with_name(path.name + '.original-link'))
        original = Path('/input') / name
        data = original.read_bytes()
        path.write_bytes(bytes([data[0] ^ 1]) + data[1:])

    def test_original_artifacts_verify_historically(self):
        self.invoke()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]['exit'], 0)
        self.assertIn(self.pin['signingFingerprint'], self.calls[0]['stdout'])
        self.assertIn('sha1.collision_resistance = "never"', self.calls[0]['policy'])
        self.assertIn('sha1.second_preimage_resistance = 2026-10-27', self.calls[0]['policy'])
        for flag, value in (('--policy-as-of', '2026-04-16T12:26:52Z'),
                            ('--not-before', '2026-04-16T00:00:00Z'),
                            ('--not-after', '2026-04-16T23:59:59Z')):
            argv = self.calls[0]['argv']
            self.assertEqual(argv[argv.index(flag) + 1], value)

    def test_modified_key_rejected_before_sqv(self):
        key = self.source / self.pin['keySource']
        key.write_text(key.read_text().replace('mQINBFJEwMk', 'nQINBFJEwMk', 1))
        with self.assertRaisesRegex(RuntimeError, 'certificate differs'):
            self.invoke()
        self.assertEqual(self.calls, [])

    def test_modified_manifest_rejected_before_sqv(self):
        self.modify('channel-rust-1.95.0.toml')
        with self.assertRaisesRegex(RuntimeError, 'manifest or signature differs'):
            self.invoke()
        self.assertEqual(self.calls, [])

    def test_modified_signature_rejected_before_sqv(self):
        self.modify('channel-rust-1.95.0.toml.asc')
        with self.assertRaisesRegex(RuntimeError, 'manifest or signature differs'):
            self.invoke()
        self.assertEqual(self.calls, [])

    def test_modified_component_rejected_before_sqv(self):
        cargo = next(c for c in self.pin['components'] if c['package'] == 'cargo')
        self.modify(cargo['url'].rsplit('/', 1)[1])
        with self.assertRaisesRegex(RuntimeError, 'component checksum mismatch before signature'):
            self.invoke()
        self.assertEqual(self.calls, [])

    def test_invalid_signature_date_bound_rejected(self):
        self.pin['historicalVerification']['signatureNotAfter'] = '2026-04-16T12:26:51Z'
        with self.assertRaisesRegex(RuntimeError, 'manifest verification failed'):
            self.invoke()
        self.assertEqual(len(self.calls), 1)
        self.assertNotEqual(self.calls[0]['exit'], 0)

    def test_wrong_fingerprint_rejected_after_crypto_verification(self):
        self.pin['signingFingerprint'] = '0' * 40
        with self.assertRaisesRegex(RuntimeError, 'manifest verification failed'):
            self.invoke()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]['exit'], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
