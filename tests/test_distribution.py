"""Privacy audit and installation gates using retained synthetic fixture bytes."""
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile
from contextlib import ExitStack

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'build'))
from artifacts import sha, tree_entries
from distribution import audit_bundle, copy_cli, copy_dependencies, copy_file, copy_service, packaged_runtime_lock, policy
import install_app
from product_pipeline import validate_library_paths


class DistributionTests(unittest.TestCase):
    def setUp(self):
        runs = ROOT / '.local/worker-cli-ai-settings-distribution'
        runs.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=runs))
        self.app = self.root / 'Beside.app'
        self.app.mkdir()
        self.rules = policy(ROOT)
        self.private = '/Users/beside-fixture-owner'

    def write(self, path, data=b'public fixture'):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def audit(self):
        return audit_bundle(self.app, self.rules, (self.private,), check_xattrs=False)

    def test_release_version_must_be_a_numeric_triple(self):
        for version in (None, 1, '0.2', '0.02.0', 'v0.2.0', '1.0.0/other'):
            with self.subTest(version=version):
                self.write(self.root / 'build/distribution-lock.json',
                           json.dumps(dict(self.rules, releaseVersion=version)).encode())
                with self.assertRaisesRegex(RuntimeError, 'release version'):
                    policy(self.root)

    def test_shared_node_data_and_licenses_survive_without_pnpm_metadata(self):
        source = self.root / 'dependencies'
        self.write(source / 'pkg/index.js')
        self.write(source / 'pkg/LICENSE', b'license')
        for name in self.rules['dependencyExcludedPaths']:
            self.write(source / name, self.private.encode())
        self.write(source / '.bin/tool', b'#!/bin/sh')
        target = self.app / 'Contents/Resources/beside/node_modules'
        copy_dependencies(source, target, dict(self.rules, dependencyPatches={}))
        self.assertEqual((target / 'pkg/LICENSE').read_bytes(), b'license')
        self.assertFalse((target / '.bin').exists())
        self.assertTrue(all(not (target / name).exists() for name in self.rules['dependencyExcludedPaths']))
        self.assertTrue(self.audit()['metadataExcluded'])

    def test_packaging_removes_only_the_pinned_store_and_its_links_and_patches_only_the_copy(self):
        source = self.root / 'source'
        store = source / '.pnpm'
        unwanted = store / '@scope+feature@1.0.0/node_modules/@scope/feature'
        self.write(unwanted / 'index.js')
        consumer = store / 'consumer@1.0.0/node_modules'
        entry = self.write(consumer / 'consumer/index.js', b'optional import')
        link = consumer / '@scope/feature'
        link.parent.mkdir()
        link.symlink_to(os.path.relpath(unwanted, link.parent))
        expected = self.write(self.root / 'expected', b'refuse unsupported operation')
        relative = entry.relative_to(source)
        patch_rule = {'edits': [['optional import', expected.read_text()]],
                      'upstreamSha256': sha(entry), 'packagedSha256': sha(expected)}
        rules = dict(self.rules, dependencyOmissions={'@scope/feature': '1.0.0'},
                     dependencyPatches={relative.as_posix(): patch_rule})
        target = self.app / 'modules'
        copy_dependencies(source, target, rules)
        self.assertEqual(sha(target / relative), sha(expected))
        self.assertFalse((target / '.pnpm/@scope+feature@1.0.0').exists())
        self.assertFalse((target / link.relative_to(source)).is_symlink())
        self.assertEqual(entry.read_bytes(), b'optional import')
        self.assertTrue(link.is_dir())
        for key in ('upstreamSha256', 'packagedSha256'):
            changed = dict(rules, dependencyPatches={relative.as_posix(): {**patch_rule, key: '0' * 64}})
            with self.assertRaisesRegex(RuntimeError, 'patch'):
                copy_dependencies(source, self.root / key, changed)
        with self.assertRaisesRegex(RuntimeError, 'Missing dependency patch'):
            copy_dependencies(source, self.root / 'missing', dict(rules, dependencyPatches={'absent': patch_rule}))

    def test_unlisted_service_file_cannot_enter_app(self):
        self.write(self.root / 'src/app-entry.mjs')
        self.write(self.root / 'src/personal.json', b'private')
        with self.assertRaisesRegex(RuntimeError, 'allowlist'):
            copy_service(self.root, self.app / 'src', {**self.rules, 'serviceFiles': ['app-entry.mjs']})

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS metadata propagation')
    def test_cli_payload_is_exactly_the_listed_launcher_and_entry(self):
        launcher = self.write(self.root / 'cli/beside', b'#!/bin/sh\n')
        launcher.chmod(0o755)
        self.write(self.root / 'cli/beside.mjs', b'// entry')
        copy_cli(self.root, self.app / 'cli', self.rules)
        self.assertTrue((self.app / 'cli/beside').stat().st_mode & 0o111)
        self.assertEqual(sorted(p.name for p in (self.app / 'cli').iterdir()), sorted(self.rules['cliFiles']))
        self.write(self.root / 'cli/notes.txt', b'not part of the app')
        with self.assertRaisesRegex(RuntimeError, 'allowlist'):
            copy_cli(self.root, self.app / 'cli-extra', self.rules)
        (self.root / 'cli/notes.txt').rename(self.root / 'notes.txt')
        launcher.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, 'executable'):
            copy_cli(self.root, self.app / 'cli-mode', self.rules)

    def test_service_allowlist_matches_the_checkout(self):
        # Every control module ships; nothing else under src/ can enter the app.
        source = ROOT / 'src'
        actual = {p.relative_to(source).as_posix() for p in source.rglob('*') if p.is_file()}
        self.assertEqual(actual, set(self.rules['serviceFiles']))
        self.assertTrue({'app-entry.mjs', 'app-service.mjs'} <= actual)
        for name in actual:
            data = (source / name).read_bytes()
            for marker in (b'verify-model.json', b'--verify-app', b'beside-verify-', b'BESIDE_AUTH_MODE',
                           b'BESIDE_CONNECTION_FILE', b'deleteForTesting', b'fixtureEndpoint'):
                self.assertNotIn(marker, data, name)
        self.assertEqual(len(self.rules['serviceFiles']), len(set(self.rules['serviceFiles'])))
        self.assertTrue({'control/ai-read.mjs', 'control/ai-read-contract.mjs', 'control/settings.mjs', 'control/settings-contract.mjs'} <= actual)
        self.assertEqual({p.name for p in (ROOT / 'cli').iterdir() if p.is_file()}, set(self.rules['cliFiles']))

    def test_missing_ai_or_settings_module_cannot_be_packaged(self):
        # Real copying checks the closed service list, including both contracts.
        files = ['control/ai-read.mjs', 'control/ai-read-contract.mjs', 'control/settings.mjs', 'control/settings-contract.mjs']
        for name in files:
            self.write(self.root / 'src' / name, (ROOT / 'src' / name).read_bytes())
        for missing in files:
            path = self.root / 'src' / missing
            held = self.root / path.name
            path.rename(held)
            try:
                with self.assertRaisesRegex(RuntimeError, 'allowlist'):
                    copy_service(self.root, self.app / 'src', {**self.rules, 'serviceFiles': files})
            finally:
                held.rename(path)

    def test_file_copy_preserves_bytes_and_mode_without_origin_metadata(self):
        source = self.write(self.root / 'fixture', b'fixture bytes')
        source.chmod(0o755)
        subprocess.run(['/usr/bin/xattr', '-w', 'com.apple.quarantine',
                        '0083;00000000;BesideFixture;', str(source)], check=True)
        target = self.app / 'fixture'
        copy_file(source, target)
        self.assertEqual(source.read_bytes(), target.read_bytes())
        self.assertEqual(target.stat().st_mode & 0o777, 0o755)
        attributes = subprocess.check_output(['/usr/bin/xattr', str(target)], text=True).splitlines()
        self.assertNotIn('com.apple.quarantine', attributes)

    def test_rejects_old_compiled_prototype_and_embedded_fixtures(self):
        for marker in (b'beside.control.keyPrototype.enabled', b'besideKeyPrototype', b'BesideKeyPrototype',
                       b'beside.verifyApp', b'verify-model.json', b'beside-verify-small', b'BESIDE_AUTH_MODE', b'BESIDE_CONNECTION_FILE'):
            self.write(self.app / 'Contents/MacOS/XUL', bytes(1024 * 1024 - 3) + marker)
            with self.assertRaisesRegex(RuntimeError, 'test-only-code'):
                self.audit()

    def test_private_path_is_found_in_binary_and_utf16(self):
        for encoding in ('utf-8', 'utf-16le', 'utf-16be'):
            self.write(self.app / 'runtime/node', b'\0binary\0' + (self.private + '/project').encode(encoding))
            with self.assertRaisesRegex(RuntimeError, 'private-build-path') as raised:
                self.audit()
            self.assertNotIn(self.private, str(raised.exception))

    def test_compressed_nested_member_is_scanned(self):
        nested = io.BytesIO()
        with zipfile.ZipFile(nested, 'w', compression=zipfile.ZIP_DEFLATED) as zipped:
            zipped.writestr('secret.txt', self.private)
        with zipfile.ZipFile(self.app / 'omni.ja', 'w', compression=zipfile.ZIP_DEFLATED) as zipped:
            zipped.writestr('inner.zip', nested.getvalue())
        with self.assertRaisesRegex(RuntimeError, 'omni.ja::inner.zip::secret.txt'):
            self.audit()

    def test_private_archive_member_name_is_rejected(self):
        with zipfile.ZipFile(self.app / 'omni.ja', 'w', compression=zipfile.ZIP_DEFLATED) as zipped:
            zipped.writestr('build' + self.private + '/file', 'fixture')
        with self.assertRaisesRegex(RuntimeError, 'private-build-path'):
            self.audit()

    def test_library_search_path_cannot_escape_app(self):
        binary = self.app / 'Contents/MacOS/beside'
        self.write(binary, struct.pack('<4I', 0xfeedfacf, 0x100000c, 0, 2))
        for value, allowed in (('@executable_path', True), ('@loader_path/../Resources', True),
                               ('@loader_path/../../../../external', False), ('/opt/local/lib', False)):
            output = 'cmd LC_RPATH\ncmdsize 32\npath ' + value + ' (offset 12)\n'
            with patch('product_pipeline.subprocess.run', return_value=subprocess.CompletedProcess([], 0, output)):
                if allowed:
                    validate_library_paths(binary, self.app)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'non-portable'):
                        validate_library_paths(binary, self.app)

    def test_nested_helper_resolves_its_own_executable_path(self):
        binary = self.app / 'Contents/MacOS/helper.app/Contents/MacOS/helper'
        self.write(binary, struct.pack('<4I', 0xfeedfacf, 0x100000c, 0, 2))
        output = 'cmd LC_RPATH\ncmdsize 48\npath @executable_path/../../../ (offset 12)\n'
        with patch('product_pipeline.subprocess.run', return_value=subprocess.CompletedProcess([], 0, output)):
            validate_library_paths(binary, self.app)

    def test_archive_traversal_and_expansion_limits_fail_closed(self):
        archive = self.app / 'omni.ja'
        with zipfile.ZipFile(archive, 'w') as zipped:
            zipped.writestr('../escape', 'fixture')
        with self.assertRaisesRegex(RuntimeError, 'Unsafe/duplicate'):
            self.audit()
        with zipfile.ZipFile(archive, 'w') as zipped:
            zipped.writestr('safe', '12345')
        self.rules['maximumArchiveExpandedBytes'] = 4
        with self.assertRaisesRegex(RuntimeError, 'expansion limit'):
            self.audit()

    def test_absolute_internal_link_is_not_portable(self):
        target = self.write(self.app / 'real')
        (self.app / 'link').symlink_to(target)
        with self.assertRaisesRegex(RuntimeError, 'absolute-link'):
            self.audit()

    def test_credentials_are_rejected_without_disclosing_values(self):
        secret = 'sk-' + 'A' * 40
        self.write(self.app / 'app.js', secret.encode())
        with self.assertRaisesRegex(RuntimeError, 'openai-key') as raised:
            self.audit()
        self.assertNotIn(secret, str(raised.exception))

    def test_runtime_manifest_omits_development_configuration(self):
        pins = json.loads((ROOT / 'runtime-lock.json').read_text())
        result = packaged_runtime_lock(pins)
        self.assertNotIn('developmentExecutable', result['node'])
        self.assertNotIn('python', result)
        self.assertEqual(result['node']['executableSha256'], pins['node']['executableSha256'])

    def test_install_rejects_failed_gate_before_quitting_or_copying(self):
        pipeline = SimpleNamespace(check_distribution=lambda verify: (False, 'not verified'))
        with patch('install_app.subprocess.run') as run, patch('install_app.quit_installed') as quit_app:
            with self.assertRaisesRegex(RuntimeError, 'requires current'):
                install_app.install(pipeline)
            run.assert_not_called()
            quit_app.assert_not_called()

    def test_failed_new_app_is_preserved_and_previous_app_restored(self):
        old = self.root / 'Applications/Beside.app'
        self.write(old / 'old', b'previous app')
        self.write(self.app / 'new', b'new app')
        work = self.root / 'work'
        work.mkdir()
        pipeline = SimpleNamespace(app=self.app, work=work,
            b=SimpleNamespace(ROOT=ROOT, read_json=lambda _: {'entries': tree_entries(self.app)}),
            check_distribution=lambda _: (True, 'ok'), check_verification=lambda _: (True, 'ok'))
        def command(args, **kwargs):
            if args[0] == '/bin/cp':
                shutil.copytree(args[-2], args[-1])
            return subprocess.CompletedProcess(args, 0, '')
        with patch('install_app.INSTALLED', old), patch('install_app.inputs', return_value={'app': 'fixture'}), \
             patch('install_app.check_headless', return_value=(True, 'ok')), \
             patch('install_app.audit_bundle'), patch('install_app.quit_installed'), \
             patch('install_app.subprocess.run', side_effect=command), \
             patch('install_app.launch_and_observe', side_effect=RuntimeError('fixture start failed')):
            with self.assertRaisesRegex(RuntimeError, 'fixture start failed'):
                install_app.install(pipeline)
        self.assertEqual((old / 'old').read_bytes(), b'previous app')
        self.assertFalse((old / 'new').exists())
        self.assertEqual(len(list(self.root.glob('.previous-installed-*/failed-new-Beside.app/new'))), 1)
        self.assertEqual(json.loads((work / 'install.json').read_text())['phase'], 'rolled-back')

    def first_install_fixture(self, stack, *, launch_error=None, quit_error=None):
        target = self.root / 'Applications/Beside.app'
        target.parent.mkdir()
        self.write(self.app / 'new', b'new app')
        work = self.root / 'work'
        work.mkdir()
        pipeline = SimpleNamespace(app=self.app, work=work,
            b=SimpleNamespace(ROOT=ROOT, read_json=lambda _: {'entries': tree_entries(self.app)}),
            check_distribution=lambda _: (True, 'ok'), check_verification=lambda _: (True, 'ok'))
        def command(args, **kwargs):
            if args[0] == '/bin/cp':
                shutil.copytree(args[-2], args[-1])
            return subprocess.CompletedProcess(args, 0, '')
        stack.enter_context(patch('install_app.INSTALLED', target))
        stack.enter_context(patch('install_app.inputs', return_value={'app': 'fixture'}))
        stack.enter_context(patch('install_app.check_headless', return_value=(True, 'ok')))
        stack.enter_context(patch('install_app.audit_bundle'))
        stack.enter_context(patch('install_app.app_processes', return_value=[]))
        quit_app = stack.enter_context(patch('install_app.quit_installed', side_effect=quit_error))
        run = stack.enter_context(patch('install_app.subprocess.run', side_effect=command))
        launch = stack.enter_context(patch('install_app.launch_and_observe', side_effect=launch_error,
            return_value={'serviceListening': True, 'unauthenticatedRequestRejected': True}))
        return target, pipeline, quit_app, run, launch

    def test_first_install_succeeds_without_quit_or_backup(self):
        with ExitStack() as stack:
            target, pipeline, quit_app, run, launch = self.first_install_fixture(stack)
            install_app.install(pipeline)
            quit_app.assert_not_called()
            launch.assert_called_once_with()
            self.assertEqual((target / 'new').read_bytes(), b'new app')
            receipt = json.loads((pipeline.work / 'install.json').read_text())
            self.assertEqual(receipt['phase'], 'running')
            self.assertIsNone(receipt['backup'])
            self.assertFalse(receipt['previousInstallation'])
            self.assertTrue(all(receipt[key] is True for key in install_app.REQUIRED))
            self.assertFalse(list(self.root.glob('.previous-installed-*')))
            self.assertTrue(any(call.args[0][0] == '/usr/bin/codesign' for call in run.call_args_list))

    def test_first_install_failure_preserves_new_app_without_relaunch(self):
        with ExitStack() as stack:
            target, pipeline, quit_app, run, _ = self.first_install_fixture(
                stack, launch_error=RuntimeError('fixture launch failed'))
            with self.assertRaisesRegex(RuntimeError, 'fixture launch failed'):
                install_app.install(pipeline)
            quit_app.assert_called_once_with()
            self.assertFalse(target.exists())
            receipt = json.loads((pipeline.work / 'install.json').read_text())
            self.assertEqual(receipt['phase'], 'first-install-failed')
            self.assertIsNone(receipt['backup'])
            self.assertEqual((Path(receipt['failedApp']) / 'new').read_bytes(), b'new app')
            self.assertFalse(any(call.args[0][0] == '/usr/bin/open' for call in run.call_args_list))

    def test_first_install_failed_quit_leaves_app_in_place_for_recovery(self):
        with ExitStack() as stack:
            target, pipeline, quit_app, _, _ = self.first_install_fixture(stack,
                launch_error=RuntimeError('fixture launch failed'), quit_error=RuntimeError('still running'))
            with self.assertRaisesRegex(RuntimeError, 'still running'):
                install_app.install(pipeline)
            quit_app.assert_called_once_with()
            self.assertEqual((target / 'new').read_bytes(), b'new app')
            self.assertEqual(json.loads((pipeline.work / 'install.json').read_text())['phase'], 'failed')

    def test_first_install_rejects_unsafe_destination_without_effect(self):
        with ExitStack() as stack:
            target, pipeline, quit_app, run, launch = self.first_install_fixture(stack)
            unsafe = [self.write(target.parent / 'file'), target.parent / 'link', target.parent / 'dangling']
            unsafe[1].symlink_to(self.app, target_is_directory=True)
            unsafe[2].symlink_to(target.parent / 'missing', target_is_directory=True)
            for path in unsafe:
                with self.subTest(path=path.name), patch('install_app.INSTALLED', path):
                    with self.assertRaisesRegex(RuntimeError, 'regular Beside.app directory'):
                        install_app.install(pipeline)
            run.assert_not_called()
            quit_app.assert_not_called()
            launch.assert_not_called()


if __name__ == '__main__':
    unittest.main()
