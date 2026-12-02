"""First-party fixtures only: locked cache reuse, isolation and stage closure."""
import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT / 'build')]
import portable_inputs
import beside
from artifacts import runtime_inputs, sha, write_json


class PortableInputTests(unittest.TestCase):
    def setUp(self):
        runs = ROOT / '.local/test-portable-inputs'
        runs.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=runs))

    def test_fetch_reuses_only_verified_bytes_and_preserves_bad_cache(self):
        raw = b'locked first-party fixture'
        target = self.root / 'input.tgz'
        integrity = 'sha512-' + base64.b64encode(hashlib.sha512(raw).digest()).decode()
        with patch.object(portable_inputs, 'urlopen', return_value=io.BytesIO(raw)) as request:
            portable_inputs.fetch('https://example.invalid/input.tgz', target, integrity)
            portable_inputs.fetch('https://example.invalid/input.tgz', target, integrity)
            self.assertEqual(request.call_count, 1)
        target.write_bytes(b'tampered')
        with patch.object(portable_inputs, 'urlopen') as request:
            with self.assertRaisesRegex(RuntimeError, 'integrity mismatch'):
                portable_inputs.fetch('https://example.invalid/input.tgz', target, integrity)
            request.assert_not_called()
        self.assertEqual(target.read_bytes(), b'tampered')

    def test_offline_extractor_rejects_escaping_archive(self):
        archive = self.root / 'fixture.tar'
        with tarfile.open(archive, 'w') as output:
            member = tarfile.TarInfo('../escape')
            member.size = 1
            output.addfile(member, io.BytesIO(b'x'))
        with self.assertRaises(tarfile.FilterError):
            portable_inputs.extract(archive, self.root / 'unpack')
        self.assertFalse((self.root / 'escape').exists())

    def test_interrupted_download_is_preserved_and_full_verified_retry_succeeds(self):
        target = self.root / 'retry.tgz'
        raw = b'complete locked archive'
        integrity = 'sha512-' + base64.b64encode(hashlib.sha512(raw).digest()).decode()
        with patch.object(portable_inputs, 'urlopen') as request:
            request.return_value.__enter__.return_value.read.side_effect = [b'first bytes', OSError('interrupted')]
            with self.assertRaisesRegex(OSError, 'interrupted'):
                portable_inputs.fetch('https://example.invalid/retry.tgz', target, integrity)
        partials = list(self.root.glob('retry.tgz.partial-*'))
        self.assertEqual([p.read_bytes() for p in partials], [b'first bytes'])
        self.assertFalse(target.exists())
        with patch.object(portable_inputs, 'urlopen', return_value=io.BytesIO(raw)):
            portable_inputs.fetch('https://example.invalid/retry.tgz', target, integrity)
        self.assertEqual(target.read_bytes(), raw)
        self.assertEqual([p.read_bytes() for p in partials], [b'first bytes'])

    def test_runtime_receipt_rejects_changed_preparation_code_or_archive_pin(self):
        pins = json.loads((ROOT / 'runtime-lock.json').read_text())
        for name in ('scripts/prepare_runtime.py', 'scripts/runtime_config.py', 'scripts/portable_inputs.py',
                     'build/artifacts.py', 'runtime-lock.json', 'build/firefox/build-lock.json'):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / name).read_bytes())
        node = self.root / '.local/runtime/node/bin/node'
        node.parent.mkdir(parents=True)
        node.write_bytes(b'node fixture')
        archive = self.root / '.local/inputs/runtime' / pins['node']['archiveUrl'].rsplit('/', 1)[1]
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b'archive fixture')
        pins['node'].update(executableSha256=sha(node), archiveSha256=sha(archive))
        receipt = self.root / '.local/runtime-preparation.json'
        write_json(receipt, {'inputs': runtime_inputs(self.root, pins)})
        with patch.multiple(beside, ROOT=self.root, LOCAL=self.root / '.local', RUNTIME=pins):
            self.assertTrue(beside.check_runtime(False)[0])
            script = self.root / 'scripts/portable_inputs.py'
            original = script.read_bytes()
            script.write_bytes(original + b'\n# changed recipe\n')
            self.assertFalse(beside.check_runtime(False)[0])
            script.write_bytes(original)
            pins['node']['archiveSha256'] = '0' * 64
            self.assertFalse(beside.check_runtime(False)[0])

    def test_fetch_and_unpack_have_separate_network_and_no_home_or_checkout_mount(self):
        (self.root / 'build/firefox').mkdir(parents=True)
        image = 'python@sha256:' + '1' * 64
        (self.root / 'build/firefox/build-lock.json').write_text(json.dumps({'images': {'prepare': image}}))
        with patch.object(portable_inputs, 'ROOT', self.root), patch.object(portable_inputs.subprocess, 'run') as run:
            portable_inputs.prepare('runtime')
        fetch, unpack = [call.args[0] for call in run.call_args_list]
        self.assertNotIn('--network=none', fetch)
        self.assertIn('--network=none', unpack)
        self.assertEqual(fetch[-1], 'fetch')
        self.assertEqual(unpack[-1], 'unpack')
        for command in (fetch, unpack):
            mounts = [command[i + 1] for i, value in enumerate(command) if value == '--mount']
            self.assertEqual(len(mounts), 4)
            self.assertNotIn(f'type=bind,src={self.root},dst=/project,readonly', mounts)
            self.assertTrue(all('/home' not in value.lower() for value in mounts))
            self.assertIn('--read-only', command)

    def test_public_product_graph_does_not_install_or_need_upstream_browser(self):
        self.assertNotIn('install', beside.PRODUCT_STAGES)
        self.assertNotIn('firefox-build', beside.PRODUCT_STAGES)
        self.assertEqual(beside.PRODUCT_STAGES[0], 'images')
        for stage in ('deps', 'runtime', 'firefox-source', 'builder-image'):
            self.assertIn('images', beside.BY_NAME[stage][2])
        with patch.object(beside, 'docker_image', return_value=None):
            commands = beside.image_download_commands(1)
        self.assertTrue(commands)
        self.assertTrue(all(command[:2] == ['docker', 'pull'] and '@sha256:' in command[-1] for command in commands))


if __name__ == '__main__':
    unittest.main()
