"""Regression checks for stale receipts, interrupted extraction and mount boundaries.

Uses only first-party fixture bytes. Test directories stay recoverable in .local/.
"""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

PRODUCT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PRODUCT / 'build'))
from artifacts import builder_inputs, dependency_inputs, sha, tree_entries, tree_sha, vault_inputs, write_json


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


beside = load('beside_test', PRODUCT / 'build/beside.py')
unpacker = load('unpack_test', PRODUCT / 'build/firefox/unpack_toolchains.py')
rust_installer = load('install_rust_test', PRODUCT / 'build/firefox/install_rust.py')
preflight = load('preflight_test', PRODUCT / 'build/firefox/check-build.py')
prepare = load('prepare_test', PRODUCT / 'scripts/prepare_dependencies.py')


class BuildIntegrityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        runs = PRODUCT / '.local/test-build-integrity'
        runs.mkdir(parents=True, exist_ok=True)
        cls.run_root = Path(tempfile.mkdtemp(dir=runs))

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=self.run_root))
        self.local = self.root / '.local'
        self.local.mkdir()
        self.work = self.local / 'firefox-build'
        self.config = self.root / 'build/firefox'
        self.config.mkdir(parents=True)
        for name in ('Dockerfile', 'build-lock.json', 'builder-packages.lock.json', 'toolchains.lock.json',
                     'install_builder_packages.py', 'build_builder.py', 'fetch_builder_packages.py',
                     'unpack_toolchains.py', 'install_rust.py', 'mozconfig', 'run-build.sh', 'check-build.py'):
            shutil.copy2(PRODUCT / 'build/firefox' / name, self.config / name)
        shutil.copy2(PRODUCT / 'build/artifacts.py', self.root / 'build/artifacts.py')
        self.pins = json.loads((PRODUCT / 'runtime-lock.json').read_text())
        self.patcher = patch.multiple(beside, ROOT=self.root, LOCAL=self.local, WORK=self.work,
                                     OBJ=self.work / 'obj', CONFIG=self.config, RUNTIME=self.pins)
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def dependencies(self):
        for name in ('runtime-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'reviewed-packages.json',
                     'scripts/prepare_dependencies.py', 'scripts/portable_inputs.py', 'scripts/container-install.cjs'):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PRODUCT / name, target)
        tree = self.root / 'node_modules'
        (tree / '.pnpm').mkdir(parents=True)
        (tree / '.pnpm/a.js').write_text('original')
        write_json(self.local / 'dependency-preparation.json', {
            'lockSha256': self.pins['javascript']['sha256'], 'packages': 1, 'originalFilesVerified': 1,
            'inputs': dependency_inputs(self.root, self.pins), 'entries': tree_entries(tree)})
        return tree

    def toolchain(self):
        pin = beside.TOOLCHAINS[0].copy()
        pin['sha256'] = hashlib.sha256(b'fixture archive').hexdigest()
        archive = self.work / 'input/toolchains' / beside.toolchain_archive(pin)
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b'fixture archive')
        target = self.work / 'toolchains-arm64' / pin['tree']
        (target / 'bin').mkdir(parents=True)
        (target / 'bin/tool').write_bytes(b'original')
        write_json(target.with_name(target.name + '.verify.json'), {
            'inputs': {'archiveSha256': pin['sha256'], 'extractorSha256': sha(self.config / 'unpack_toolchains.py'),
                       'integrityCodeSha256': sha(self.root / 'build/artifacts.py')},
            'entries': tree_entries(target)})
        return pin, archive, target

    def test_dependencies_reject_current_lock_change(self):
        self.dependencies()
        self.assertTrue(beside.check_deps(True)[0])
        (self.root / 'pnpm-lock.yaml').write_text('changed')
        self.assertFalse(beside.check_deps(False)[0])
        self.assertFalse(beside.check_deps(True)[0])

    def test_dependencies_reject_changed_recipe(self):
        self.dependencies()
        (self.root / 'pnpm-workspace.yaml').write_text('changed')
        self.assertFalse(beside.check_deps(False)[0])

    def test_dependency_full_check_rejects_same_size_corruption(self):
        tree = self.dependencies()
        (tree / '.pnpm/a.js').write_text('modified')
        self.assertFalse(beside.check_deps(True)[0])

    def test_dependency_quick_check_rejects_missing_file(self):
        tree = self.dependencies()
        (tree / '.pnpm/a.js').rename(self.root / 'preserved.js')
        self.assertFalse(beside.check_deps(False)[0])

    def test_pnpm_same_version_changed_tool_is_rejected(self):
        tool = self.root / 'pnpm'
        tool.mkdir()
        (tool / 'package.json').write_text('{"version":"10.33.0"}')
        (tool / 'tool.cjs').write_text('original')
        self.pins['javascript']['packageManagerTreeSha256'] = tree_sha(tool)
        prepare.verify_pnpm_tool(tool, self.pins)
        (tool / 'tool.cjs').write_text('modified')
        with self.assertRaisesRegex(RuntimeError, 'reviewed hash'):
            prepare.verify_pnpm_tool(tool, self.pins)

    def test_vault_source_and_binary_changes_invalidate_receipt(self):
        (self.root / 'native').mkdir()
        for name in ('credential-vault.m', 'build-credential-vault.py'):
            shutil.copy2(PRODUCT / 'native' / name, self.root / 'native' / name)
        helper = self.local / 'runtime/beside-credential-vault'
        helper.parent.mkdir(parents=True)
        helper.write_bytes(b'helper')
        write_json(helper.with_suffix('.build.json'), {'inputs': vault_inputs(self.root), 'outputSha256': sha(helper)})
        self.assertTrue(beside.check_vault(False)[0])
        helper.write_bytes(b'edited')
        self.assertFalse(beside.check_vault(False)[0])
        helper.write_bytes(b'helper')
        (self.root / 'native/credential-vault.m').write_text('changed source')
        self.assertFalse(beside.check_vault(False)[0])

    def test_image_recipe_and_exact_image_id_must_match_receipt(self):
        self.work.mkdir(parents=True)
        write_json(self.work / 'builder-image.json', {'inputs': builder_inputs(self.config), 'imageId': 'sha256:old'})
        with patch.object(beside, 'docker_image', return_value='sha256:old arm64') as lookup:
            self.assertTrue(beside.check_image(False)[0])
            lookup.assert_called_once_with('sha256:old')
        with patch.object(beside, 'docker_image', return_value='sha256:old amd64'):
            self.assertFalse(beside.check_image(False)[0])
        with patch.object(beside, 'docker_image', return_value='sha256:other arm64'):
            self.assertFalse(beside.check_image(False)[0])
        (self.config / 'Dockerfile').write_text('changed')
        with patch.object(beside, 'docker_image', return_value='sha256:old arm64'):
            self.assertFalse(beside.check_image(False)[0])

    def test_toolchain_empty_directory_is_not_complete(self):
        pin, archive, target = self.toolchain()
        target.rename(target.with_name('preserved'))
        target.mkdir()
        self.assertFalse(beside.toolchain_ready(pin, False))
        self.assertFalse(beside.toolchain_ready(pin, True))
        with patch.object(beside, 'TOOLCHAINS', [pin]), patch.object(beside, 'rust_ready', return_value=True):
            self.assertIn('/build/firefox/unpack_toolchains.py', beside.toolchain_commands(2)[2])

    def test_toolchain_full_check_rejects_same_size_corruption(self):
        pin, archive, target = self.toolchain()
        self.assertTrue(beside.toolchain_ready(pin, True))
        (target / 'bin/tool').write_bytes(b'modified')
        self.assertFalse(beside.toolchain_ready(pin, True))

    def archive(self, entries, name='fixture.tar.zst', mode='w'):
        archive = self.root / name
        with tarfile.open(archive, mode, format=tarfile.USTAR_FORMAT) as tar:
            for member_name, data, link in entries:
                member = tarfile.TarInfo(member_name)
                if link is not None:
                    member.type, member.linkname = tarfile.SYMTYPE, link
                    tar.addfile(member)
                else:
                    member.size = len(data)
                    member.mode = 0o755
                    tar.addfile(member, io.BytesIO(data))
        return archive, {'tree': 'fixture', 'artifact': 'public/build/fixture.tar.zst', 'sha256': sha(archive)}

    @staticmethod
    def elf(machine):
        return b'\x7fELF\x02\x01\x01' + bytes(9) + (2).to_bytes(2, 'little') + machine.to_bytes(2, 'little') + bytes(44)

    def test_executable_for_another_cpu_is_not_published(self):
        archive, pin = self.archive([('fixture/bin/tool', self.elf(62), None)])
        output = self.root / 'tools'
        with self.assertRaisesRegex(RuntimeError, 'another CPU'):
            unpacker.unpack(pin, archive, output)
        self.assertFalse((output / 'fixture.verify.json').exists())
        archive, pin = self.archive([('fixture/bin/tool', self.elf(183), None),
                                     ('fixture/lib/libother.so', self.elf(62), None)])
        self.assertEqual(unpacker.unpack(pin, archive, output)['name'], 'fixture.tar.zst')

    def rust_archive(self, manifest, files):
        prefix = 'rust-std-1.95.0-aarch64-apple-darwin'
        entries = [(f'{prefix}/install.sh', b'#!/bin/sh\nexit 1\n', None),
                   (f'{prefix}/components', b'rust-std-aarch64-apple-darwin\n', None),
                   (f'{prefix}/rust-std-aarch64-apple-darwin/manifest.in', manifest.encode(), None)]
        entries += [(f'{prefix}/rust-std-aarch64-apple-darwin/{name}', data, None) for name, data in files]
        return self.archive(entries, prefix + '.tar.xz', 'w:xz')[0]

    def test_rust_components_are_placed_from_manifest_without_install_script(self):
        archive = self.rust_archive('file:lib/rustlib/aarch64-apple-darwin/lib/libcore.rlib\ndir:share/doc',
                                    [('lib/rustlib/aarch64-apple-darwin/lib/libcore.rlib', b'rlib'),
                                     ('share/doc/README', b'doc')])
        staging, tree, entries = rust_installer.install([archive], self.root / 'tools', 183)
        self.assertEqual((tree / 'lib/rustlib/aarch64-apple-darwin/lib/libcore.rlib').read_bytes(), b'rlib')
        self.assertTrue((tree / 'share/doc/README').is_file())
        self.assertNotIn('install.sh', entries)
        self.assertTrue(staging.name.startswith('.staging-rustc-'))

    def test_rust_manifest_cannot_place_files_outside_the_tree(self):
        archive = self.rust_archive('file:../escape', [])
        with self.assertRaisesRegex(RuntimeError, 'Unexpected manifest entry'):
            rust_installer.install([archive], self.root / 'tools', 183)

    def test_rust_receipt_matches_installer_and_is_required(self):
        self.assertEqual(beside.rust_inputs(), rust_installer.rust_inputs(beside.RUST, self.config))
        self.assertFalse(beside.rust_ready(False))
        target = self.work / 'toolchains-arm64/rustc'
        (target / 'bin').mkdir(parents=True)
        (target / 'bin/rustc').write_bytes(b'rustc')
        for path in beside.rust_archives():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'archive')
        write_json(target.with_name('rustc.verify.json'), {'inputs': beside.rust_inputs(), 'entries': tree_entries(target)})
        self.assertTrue(beside.rust_ready(False))
        self.assertFalse(beside.rust_ready(True))  # archives differ from the pinned hashes

    def test_default_jobs_follow_docker_memory_and_cpus(self):
        self.assertEqual(beside.default_jobs(('aarch64', 10, 8_217_059_328)), 2)
        self.assertEqual(beside.default_jobs(('aarch64', 10, 24 * 1024**3)), 9)
        self.assertEqual(beside.default_jobs(('aarch64', 10, 30 * 1024**3)), 10)
        self.assertEqual(beside.default_jobs(('aarch64', 10, 1024**3)), 1)
        with patch.object(beside, 'docker_resources', return_value=None):
            self.assertEqual(beside.default_jobs(), 2)

    def test_zero_jobs_is_rejected_instead_of_using_default(self):
        with self.assertRaisesRegex(SystemExit, 'positive'):
            beside.run([], True, 0)

    def test_preflight_rejects_x86_tools_and_wrong_target_files(self):
        tool = self.root / 'tool'
        tool.write_bytes(self.elf(62))
        with self.assertRaisesRegex(RuntimeError, 'ARM64 ELF'):
            preflight.require_elf_arm64(tool)
        tool.write_bytes(self.elf(183))
        preflight.require_elf_arm64(tool)
        with self.assertRaisesRegex(RuntimeError, 'macOS ARM64'):
            preflight.require_macho_arm64(tool)
        import struct
        tool.write_bytes(struct.pack('<4I', 0xfeedfacf, 0x100000c, 0, 2))
        preflight.require_macho_arm64(tool)

    def test_preflight_rejects_x86_configure_host(self):
        path = self.root / 'config.status'
        values = {'RUST_HOST_TARGET': 'x86_64-unknown-linux-gnu',
                  'RUST_TARGET': 'aarch64-apple-darwin', 'OS_TARGET': 'Darwin',
                  'DEVELOPER_OPTIONS': '1'}
        path.write_text('substs = ' + repr(values))
        with self.assertRaisesRegex(RuntimeError, 'host/target/developer'):
            preflight.check_configure(path)
        values['RUST_HOST_TARGET'] = 'aarch64-unknown-linux-gnu'
        path.write_text('substs = ' + repr(values))
        preflight.check_configure(path)

    def test_preflight_receipt_binds_inputs_and_outputs(self):
        output = self.work / 'obj/arm64-check'
        output.mkdir(parents=True)
        for name in ('c-macos', 'cpp-macos', 'rust-macos', 'report.json'):
            (output / name).write_bytes(b'checked')
        inputs = {'config': {'check-build.py': 'recipe'}}
        write_json(self.work / 'firefox-check.json', {
            'inputs': inputs, 'outputs': {p.name: sha(p) for p in output.iterdir()}})
        with patch.object(beside, 'firefox_build_inputs', return_value=inputs):
            self.assertTrue(beside.check_firefox_check(False)[0])
            (output / 'c-macos').write_bytes(b'tampered')
            self.assertFalse(beside.check_firefox_check(False)[0])
        with patch.object(beside, 'firefox_build_inputs', return_value={'config': {}}):
            self.assertFalse(beside.check_firefox_check(False)[0])

    def test_arm_mounts_preserve_paused_x86_build_inputs(self):
        command = beside.preflight_commands(2)[0]
        self.assertIn('--network=none', command)
        self.assertEqual(command[-1], '--check')
        mounts = [arg for arg in command if arg.startswith('type=bind')]
        for old in ('toolchains', 'build-home', 'mozbuild-state', 'obj-baseline'):
            self.assertFalse(any('src=' + str(self.work / old) + ',' in arg for arg in mounts))
        self.assertIn('firefox-check', beside.BY_NAME['firefox-build'][2])

    def test_interrupted_tree_is_replaced_only_after_success_and_preserved(self):
        archive, pin = self.archive([('fixture/bin/tool', b'good', None)])
        output = self.root / 'tools'
        (output / 'fixture').mkdir(parents=True)
        (output / 'fixture/partial').write_text('keep')
        unpacker.unpack(pin, archive, output)
        self.assertEqual((output / 'fixture/bin/tool').read_bytes(), b'good')
        self.assertTrue(list(output.glob('.previous-fixture-*/partial')))
        self.assertTrue((output / 'fixture.verify.json').is_file())
        self.assertTrue(unpacker.unpack(pin, archive, output)['reused'])

    def test_archive_traversal_does_not_publish_or_replace_old_tree(self):
        archive, pin = self.archive([('../escape', b'bad', None)])
        output = self.root / 'tools'
        (output / 'fixture').mkdir(parents=True)
        (output / 'fixture/old').write_text('keep')
        with self.assertRaises(RuntimeError):
            unpacker.unpack(pin, archive, output)
        self.assertEqual((output / 'fixture/old').read_text(), 'keep')
        self.assertFalse((output / 'fixture.verify.json').exists())
        self.assertFalse((output / 'escape').exists())

    def test_archive_absolute_symlink_is_rejected(self):
        archive, pin = self.archive([('fixture/escape', b'', '/outside')])
        with self.assertRaises(RuntimeError):
            unpacker.unpack(pin, archive, self.root / 'tools')

    def test_firefox_inputs_are_readonly_and_only_outputs_are_writable(self):
        command = beside.build_commands(2)[0]
        mounts = [command[i + 1] for i, arg in enumerate(command) if arg == '--mount']
        self.assertIn('--network=none', command)
        self.assertFalse(any('src=' + str(self.work) + ',' in value for value in mounts))
        self.assertFalse(any('/input' in value for value in mounts))
        for value in mounts:
            if any('dst=' + dest + ',' in value for dest in ('/config', '/work/source', '/work/toolchains')) or 'dst=/sdk/' in value:
                self.assertTrue(value.endswith(',readonly'), value)
        writable = [v.split('dst=')[1] for v in mounts if not v.endswith(',readonly')]
        self.assertEqual(set(writable), {'/work/obj', '/work/build-home', '/work/mozbuild-state', '/work/logs'})
        self.assertEqual(command[command.index('--platform') + 1], 'linux/arm64')

    def test_build_halves_jobs_only_after_a_memory_kill(self):
        log = self.work / 'logs/firefox-build.log'
        log.parent.mkdir(parents=True)
        calls = []

        def build(command, **_):
            calls.append(command[command.index('--env') + 1])
            if len(calls) == 1:
                log.write_text('error: rustc (signal: 9, SIGKILL: kill)')
                return subprocess.CompletedProcess(command, 2)
            return subprocess.CompletedProcess(command, 0)
        with patch.object(beside.subprocess, 'run', side_effect=build):
            beside.build_with_memory_fallback(8)
        self.assertEqual(calls, ['BESIDE_JOBS=8', 'BESIDE_JOBS=4'])
        self.assertTrue(list(log.parent.glob('firefox-build-*.log')))
        log.write_text('error: other failure')
        with patch.object(beside.subprocess, 'run', return_value=subprocess.CompletedProcess([], 2)), \
                self.assertRaises(subprocess.CalledProcessError):
            beside.build_with_memory_fallback(8)

    def test_toolchain_unpack_has_no_write_access_to_archives(self):
        with patch.object(beside, 'toolchain_ready', return_value=False), \
                patch.object(beside, 'rust_ready', return_value=False):
            commands = beside.toolchain_commands(2)[2:]
        self.assertEqual(len(commands), 2)
        for command in commands:
            self.assertIn('--network=none', command)
            self.assertTrue(any('dst=/input,readonly' in arg for arg in command))
            self.assertFalse(any('src=' + str(self.work) + ',' in arg for arg in command))

    def test_app_needs_a_receipt_for_current_inputs(self):
        app = self.work / 'obj/dist/firefox/Firefox.app'
        (app / 'Contents/MacOS').mkdir(parents=True)
        (app / 'Contents/MacOS/firefox').write_bytes(b'binary')
        self.assertFalse(beside.check_firefox_build(True)[0])
        inputs = {'config': {}, 'receipts': {}}
        write_json(self.work / 'firefox-build.json', {'inputs': inputs, 'app': app.name, 'entries': tree_entries(app)})
        with patch.object(beside, 'firefox_build_inputs', return_value=inputs):
            self.assertTrue(beside.check_firefox_build(True)[0])
            (app / 'Contents/MacOS/firefox').write_bytes(b'edited')
            self.assertTrue(beside.check_firefox_build(False)[0])
            self.assertFalse(beside.check_firefox_build(True)[0])
        with patch.object(beside, 'firefox_build_inputs', return_value={'config': {'mozconfig': 'changed'}}):
            self.assertFalse(beside.check_firefox_build(False)[0])

    def test_corrupt_receipt_is_reported_instead_of_crashing_status(self):
        self.dependencies()
        (self.local / 'dependency-preparation.json').write_text('[1,2]')
        self.assertFalse(beside.evaluate('deps', True)[0])

    def test_sdk_26_5_pin_and_package_comparison_remain_required(self):
        self.assertEqual(beside.SDK['version'], '26.5')
        sdk = self.work / 'sdk' / beside.SDK['name']
        sdk.mkdir(parents=True)
        write_json(sdk / 'SDKSettings.json', {'Version': '26.5'})
        write_json(sdk.with_name(sdk.name + '.json'), {'sha512': beside.SDK['sha512']})
        self.assertFalse(beside.check_sdk(False)[0])
        self.assertEqual(beside.sdk_commands(2)[-1][-1], '/config/verify_sdk.py')

    def test_run_skips_completed_stage_unless_forced(self):
        calls = []
        with patch.object(beside, 'evaluate', return_value=(True, 'done')), \
                patch.object(beside, 'prune_preserved'), \
                patch.object(beside.subprocess, 'run', side_effect=lambda command, **_: calls.append(command)):
            beside.run(['vault-helper'], False, 2)
            self.assertEqual(calls, [])
            beside.run(['vault-helper'], False, 2, force=True)
        self.assertEqual(len(calls), 1)

    def test_run_checks_earlier_stages_quickly_unless_verify(self):
        seen = []

        def evaluate(name, verify=False):
            seen.append((name, verify))
            return True, 'done'
        with patch.object(beside, 'evaluate', side_effect=evaluate), patch.object(beside, 'prune_preserved'):
            beside.run(['toolchains'], False, 2)
            self.assertEqual(seen, [('builder-image', False), ('firefox-source', False), ('toolchains', False)])
            seen.clear()
            beside.run(['toolchains'], False, 2, verify=True)
        self.assertEqual(seen, [('builder-image', True), ('firefox-source', True), ('toolchains', True)])

    def test_forced_toolchain_run_sends_every_tree_to_the_extractor(self):
        with patch.object(beside, 'toolchain_ready', return_value=True), \
                patch.object(beside, 'rust_ready', return_value=True):
            self.assertEqual(len(beside.toolchain_commands(2)), 2)
            unpack, rust = beside.toolchain_commands(2, recheck=True)[2:]
        self.assertEqual(unpack[-len(beside.TOOLCHAINS):], beside.toolchain_names())
        self.assertEqual(rust[-1], '/build/firefox/install_rust.py')

    def test_prune_moves_oldest_preserved_copies_to_trash_only_over_limit(self):
        def kept(path, size, mtime):
            path.mkdir(parents=True)
            (path / 'data').write_bytes(b'x' * size)
            os.utime(path, (mtime, mtime))
            return path
        oldest = kept(self.work / 'toolchains-arm64/.previous-clang-a', 600, 1_000)
        kept(self.work / 'toolchains-arm64/.previous-clang-b', 600, 2_000)
        current = kept(self.local / 'dependency-runs/current', 600, 500)
        kept(self.work / 'input/toolchains', 600, 100)
        write_json(self.local / 'dependency-preparation.json', {'stage': str(current)})
        trashed = []

        def trash(command, **_):
            trashed.append(Path(command[1]))
            return subprocess.CompletedProcess(command, 0)
        with patch.object(beside.subprocess, 'run', side_effect=trash):
            beside.prune_preserved(limit=10_000)
            self.assertEqual(trashed, [])
            beside.prune_preserved(limit=1_000)
        self.assertEqual(trashed, [oldest])


if __name__ == '__main__':
    unittest.main()
