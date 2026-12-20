"""Disk image checks use disposable first-party data without mounting a volume."""
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'build'))
from artifacts import sha, tree_sha, write_json
import dmg


class DiskImageTests(unittest.TestCase):
    def setUp(self):
        runs = ROOT / '.local/test-product-pipeline'
        runs.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=runs))
        self.pipeline = SimpleNamespace(
            b=SimpleNamespace(ROOT=self.root, read_json=lambda p: json.loads(p.read_text())),
            app=self.root / 'dist/Beside.app', work=self.root / 'work',
            check_verification=lambda verify: (True, ''))
        self.pipeline.work.mkdir()
        (self.root / 'build').mkdir()
        (self.root / 'LICENSES').mkdir()
        for name in ('LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES/test.txt'):
            (self.root / name).write_text(name)
        write_json(self.root / 'build/distribution-lock.json', {
            'schemaVersion': 1, 'releaseVersion': '0.2.3', 'licenseTreeSha256': tree_sha(self.root / 'LICENSES')})

    def test_unreviewed_files_cannot_enter_notices(self):
        self.assertEqual(len(dmg.notices(self.root)), 3)
        (self.root / 'LICENSES/extra').write_text('extra')
        with self.assertRaisesRegex(RuntimeError, 'licenses differ'):
            dmg.notices(self.root)

    def test_dmg_receipt_binds_image_checksum_and_verified_inputs(self):
        for name in ('app', 'verify-app', 'verify-headless', 'verify-distribution'):
            write_json(self.pipeline.work / (name + '.json'), {})
        image = dmg.output(self.pipeline)
        self.assertEqual(image.name, 'Beside-v0.2.3-macOS-arm64.dmg')
        image.parent.mkdir(parents=True)
        image.write_bytes(b'image')
        sums = image.with_name('SHA256SUMS')
        sums.write_text(f'{sha(image)}  {image.name}\n')
        write_json(self.pipeline.work / 'dmg.json', {'inputs': dmg.inputs(self.pipeline), 'sha256': sha(image)})
        with patch.object(dmg, 'check_headless', return_value=(True, '')):
            for file in (sums, image, self.root / 'LICENSE', self.pipeline.work / 'verify-app.json'):
                original = file.read_bytes()
                self.assertTrue(dmg.check_dmg(self.pipeline)[0])
                file.write_bytes(b'X' * len(original))
                self.assertFalse(dmg.check_dmg(self.pipeline)[0])
                file.write_bytes(original)

    def test_failed_mount_check_always_detaches(self):
        with patch.object(dmg.subprocess, 'run') as run, \
             patch.object(dmg.os, 'statvfs', return_value=SimpleNamespace(f_flag=0)):
            with self.assertRaisesRegex(RuntimeError, 'Mounted image'):
                dmg.verify_image(dmg.output(self.pipeline), self.root, self.pipeline, {}, {})
            self.assertEqual([call.args[0][1] for call in run.call_args_list], ['verify', 'attach', 'detach'])
            self.assertIn('-readonly', run.call_args_list[1].args[0])

    def test_only_hfs_catalog_metadata_is_normalized(self):
        raw = self.root / 'scratch.dmg'
        data = bytearray(12288)
        data[512:514] = data[1024:1026] = b'PM'
        struct.pack_into('>I', data, 516, 2)
        struct.pack_into('>II', data, 1032, 8, 16)
        data[1072:1082] = b'Apple_HFS\0'
        header, alternate, catalog = 5120, 11264, 6144
        data[header:header+4] = data[alternate:alternate+4] = b'H+\0\4'
        struct.pack_into('>II', data, header + 40, 512, 16)
        struct.pack_into('>III', data, header + 284, 2, 4, 2)
        struct.pack_into('>II', data, catalog + 20, 1, 1)
        struct.pack_into('>H', data, catalog + 32, 512)
        leaf = catalog + 512
        data[leaf + 8] = 255
        struct.pack_into('>H', data, leaf + 10, 1)
        struct.pack_into('>HH', data, leaf + 508, 120, 14)
        struct.pack_into('>H', data, leaf + 14, 8)
        record = leaf + 24
        struct.pack_into('>H', data, record, 1)
        data[record+32:record+80] = b'Z' * 48
        data[8192:8196] = b'file'
        raw.write_bytes(data)
        dmg.normalize_hfs(raw, 1700000000)
        result = raw.read_bytes()
        self.assertEqual(result[record+32:record+80], bytes(8) + b'Z' * 8 + bytes(32))
        self.assertEqual(result[8192:8196], b'file')
        self.assertEqual(result[header+16:header+32], result[alternate+16:alternate+32])
        struct.pack_into('>I', data, leaf, 1)  # Invalid cycle in the catalog.
        raw.write_bytes(data)
        with self.assertRaisesRegex(RuntimeError, 'HFS'):
            dmg.normalize_hfs(raw, 1700000000)
