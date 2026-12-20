"""Product build contracts with first-party fixture bytes; no compiler/download.

Fixtures stay in .local/test-product-pipeline for recoverability. Native signing
and launching are tested by app/verify-app, not claimed by these unit checks.
"""
import io
import ast
import json
import os
import re
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'build'))
import beside
import product_overlay
from artifacts import sha, tree_entries, write_json
from product_overlay import patch_source, prepare, replace_once, validate_links, BROWSER_FILES, CHILD_END, CHILD_PICK, PARENT_HOOK, PARENT_IMPORT
from product_pipeline import ProductPipeline, minimum_macos, require_arm64, validate_bundle
from verify_app import (descendants, still_running, check_headless, headless_inputs, auto_compaction_requests, capture_directory,
                        preserve_captures, CAPTURES, HEADLESS_CHECKS, isolate_credentials, prepare_fixture_copy)
from verify_cli import CLI_APP_CHECKS, CLI_CHECKS, CLI_HEADLESS_CHECKS


class ProductPipelineTests(unittest.TestCase):
    def setUp(self):
        directory = ROOT / '.local/test-product-pipeline'
        directory.mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(dir=directory)) / 'product'
        self.root.mkdir()
        self.local = self.root / '.local'
        self.local.mkdir()
        self.config = self.root / 'build/firefox'
        self.config.mkdir(parents=True)
        self.pin = json.loads((ROOT / 'build/product-lock.json').read_text())
        (self.root / 'build/product-lock.json').write_text(json.dumps(self.pin))
        self.b = SimpleNamespace(ROOT=self.root, LOCAL=self.local, CONFIG=self.config,
            WORK=self.local / 'firefox-build', read_json=beside.read_json,
            mount=beside.mount, HARDENED=beside.HARDENED, PLATFORM=beside.PLATFORM,
            OFFLINE=beside.OFFLINE, tmpfs=beside.tmpfs, SDK=beside.SDK,
            builder_reference=lambda: 'sha256:fixture', killed_for_memory=beside.killed_for_memory,
            evaluate=lambda *args: (True, 'fixture'))
        self.pipeline = ProductPipeline(self.b)
        self.pipeline.work.mkdir()

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def bundle(self, path, bundle_id=None):
        (path / 'Contents/MacOS').mkdir(parents=True)
        (path / 'Contents/Resources').mkdir()
        info = {'CFBundleIdentifier': bundle_id or self.pin['bundleId'],
                'CFBundleName': 'Beside', 'CFBundleExecutable': 'beside',
                'CFBundleIconFile': 'firefox.icns', 'CFBundleIconName': 'AppIcon',
                'MozillaDeveloperRepoPath': '/work/source'}
        (path / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
        self.native(path / 'Contents/MacOS/beside', (11, 0, 0))
        return path

    def native(self, path, version):
        path.parent.mkdir(parents=True, exist_ok=True)
        packed = (version[0] << 16) | (version[1] << 8) | version[2]
        path.write_bytes(struct.pack('<8I', 0xfeedfacf, 0x100000c, 0, 2, 1, 24, 0, 0)
                         + struct.pack('<6I', 0x32, 24, 1, packed, packed, 0))
        return path

    def test_verifier_entry_is_exclusive_to_the_verified_copy(self):
        app = self.bundle(self.root / 'Copy.app')
        entry = self.write(self.root / 'build/verify-entry.mjs', 'fixture')
        target = self.write(app / 'Contents/Resources/beside/src/app-entry.mjs', 'native')
        other = self.write(target.with_name('app-service.mjs'), 'unchanged')
        original = tree_entries(app)
        with patch('verify_app.subprocess.run') as sign:
            with self.assertRaisesRegex(RuntimeError, 'Invalid verifier entry'):
                prepare_fixture_copy(app, original, entry, 'invalid')
            self.assertFalse(sign.called)
            self.assertEqual(target.read_text(), 'native')
            copied = prepare_fixture_copy(app, original, entry, sha(entry))
            self.assertEqual(target.read_text(), 'fixture')
            self.assertEqual(copied, tree_entries(app))
            self.assertEqual([call.args[0][1] for call in sign.call_args_list], ['--force', '--verify'])
            other.write_text('changed')
            with self.assertRaisesRegex(RuntimeError, 'Unexpected change'):
                prepare_fixture_copy(app, original, entry, sha(entry))

    def test_verifier_blocks_both_native_vaults_in_a_new_profile(self):
        profile = self.root / 'isolated'
        isolate_credentials(profile)
        for name in ('vault.lock', 'connections.lock'):
            self.assertTrue((profile / 'beside/sessions/auth' / name).is_dir())
        with self.assertRaises(FileExistsError):
            isolate_credentials(profile)

    def overlay_input_fixture(self):
        """Real input hashes and receipt checks over small, first-party files."""
        self.b.SOURCE = self.root / 'original'
        self.b.FIREFOX = {'hgRevision': 'fixture'}
        self.write(self.b.SOURCE.with_name('original.verify.json'), '{}')
        for name in BROWSER_FILES:
            source = self.write(self.root / 'browser' / name, '// own module\n')
            target = self.pipeline.source / 'browser/components' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
        self.write(self.root / 'build/product_overlay.py', '# fixture\n')
        self.write(self.root / 'src/panel/theme.css', ':root {}\n')
        self.write(self.root / self.pin['icon'], 'icon')
        write_json(self.pipeline.work / 'overlay.json', {
            'inputs': self.pipeline.overlay_inputs(), 'entries': tree_entries(self.pipeline.source)})

    def configured_product(self, **changes):
        # configure.py sanitizes True to '1' and serializes flag sequences as lists.
        values = {
            'MOZ_APP_BASENAME': 'Beside', 'MOZ_APP_DISPLAYNAME': 'Beside',
            'MOZ_MACBUNDLE_ID': self.pin['bundleId'], 'MOZ_APP_ID': self.pin['applicationId'],
            'ENABLE_CLANG_PLUGIN': '1',
            'CLANG_PLUGIN': '/work/obj/build/clang-plugin/libclang-plugin.so',
            'CLANG_PLUGIN_FLAGS': ['-Xclang', '-load', '-Xclang',
                                   '/work/obj/build/clang-plugin/libclang-plugin.so',
                                   '-Xclang', '-add-plugin', '-Xclang', 'moz-check'],
            'LLVM_CONFIG': '/work/toolchains/clang/bin/llvm-config',
            'HOST_DLL_PREFIX': 'lib', 'HOST_DLL_SUFFIX': '.so',
        }
        values.update(changes)
        return values

    def configure_fixture(self, values=None):
        values = self.configured_product() if values is None else values
        # Other upstream substitutions include enum constructor expressions. They
        # are outside our literal allowlist and must never be evaluated/imported.
        text = 'substs = ' + repr(values)[:-1] + ", 'HOST_OS_ARCH': Kernel('Linux')}\n"
        text += "topobjdir = '/work/obj'\nraise RuntimeError('must not execute config.status')\n"
        return self.write(self.pipeline.obj / 'config.status', text)

    def preflight_fixture(self):
        self.overlay_input_fixture()
        self.b.firefox_build_inputs = lambda: {'firefox': 'fixed upstream fixture'}
        for path in (self.config / 'mozconfig.beside', self.config / 'run-product.sh',
                     self.root / 'build/product_pipeline.py'):
            self.write(path, '# fixture\n')
        for name in ('c-macos', 'cpp-macos', 'rust-macos', 'report.json'):
            self.write(self.pipeline.obj / 'arm64-check' / name, 'fixture ' + name)
        return self.configure_fixture()

    def test_checker_preflight_accepts_generated_literals_without_execution(self):
        self.preflight_fixture()
        with patch('product_pipeline.subprocess.run', return_value=SimpleNamespace(returncode=0)) as run:
            self.pipeline.run_build(2, preflight=True)
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0][-1], '--check')
        record = beside.read_json(self.pipeline.work / 'beside-check.json')
        self.assertEqual(record['inputs'], self.pipeline.build_inputs())
        self.assertEqual(set(record), {'inputs', 'outputs'})
        self.assertEqual(record['outputs']['config.status'], sha(self.pipeline.obj / 'config.status'))
        self.assertFalse((self.pipeline.work / 'beside-build.json').exists())
        self.assertTrue(self.pipeline.check_preflight()[0])
        self.assertIn('checker 구성', self.pipeline.check_preflight()[1])

    def test_checker_preflight_refuses_incomplete_or_wrong_configuration(self):
        self.preflight_fixture()
        good = self.configured_product()
        cases = [(f'missing {key}', {k: v for k, v in good.items() if k != key}) for key in good]
        cases += [('disabled ' + repr(value), {**good, 'ENABLE_CLANG_PLUGIN': value})
                  for value in ('', '0', 'true', True, 1, False, None)]
        cases += [('plugin path ' + value, {**good, 'CLANG_PLUGIN': value}) for value in (
            '/work/other/build/clang-plugin/libclang-plugin.so',
            '/work/obj/build/clang-plugin/libclang-plugin.dylib',
            'build/clang-plugin/libclang-plugin.so')]
        cases += [('wrong llvm', {**good, 'LLVM_CONFIG': '/usr/bin/llvm-config'}),
                  ('wrong host suffix', {**good, 'HOST_DLL_SUFFIX': '.dylib'}),
                  ('wrong host prefix', {**good, 'HOST_DLL_PREFIX': ''}),
                  ('different product', {**good, 'MOZ_APP_BASENAME': 'Firefox'})]
        flags = good['CLANG_PLUGIN_FLAGS']
        wrong_flags = [[], ' '.join(flags), tuple(flags),
                       [*flags[:3], '/other/libclang-plugin.so', *flags[4:]],
                       [*flags[:-1], 'other-check'], [*flags, '-Xclang', '-add-plugin', '-Xclang', 'mozsearch-index']]
        wrong_flags += [flags[:i] + flags[i + 1:] for i in range(len(flags))]
        cases += [(f'flags {i}', {**good, 'CLANG_PLUGIN_FLAGS': value}) for i, value in enumerate(wrong_flags)]
        with patch('product_pipeline.subprocess.run', return_value=SimpleNamespace(returncode=0)):
            for label, values in cases:
                with self.subTest(label=label):
                    self.configure_fixture(values)
                    with self.assertRaises(RuntimeError):
                        self.pipeline.run_build(2, preflight=True)
                    self.assertFalse((self.pipeline.work / 'beside-check.json').exists())

    def test_checker_preflight_refuses_ambiguous_and_nonliteral_substitutions(self):
        path = self.preflight_fixture()
        text = path.read_text()
        cases = [text.replace("'ENABLE_CLANG_PLUGIN': '1'", "'ENABLE_CLANG_PLUGIN': str(1)"),
                 text.replace("'moz-check'", "plugin_name()"),
                 text.replace("'ENABLE_CLANG_PLUGIN': '1'", "'ENABLE_CLANG_PLUGIN': '', 'ENABLE_CLANG_PLUGIN': '1'"),
                 text.replace('substs = ', 'substs = alias = '), text + text,
                 text.replace('substs = ', 'substs: dict = '), 'substs = {}\n', 'substs = build_config()\n',
                 "substs = {**other}\n", 'substs = {\n']
        with patch('product_pipeline.subprocess.run', return_value=SimpleNamespace(returncode=0)):
            for i, invalid in enumerate(cases):
                with self.subTest(case=i):
                    path.write_text(invalid)
                    with self.assertRaises(RuntimeError):
                        self.pipeline.run_build(2, preflight=True)
                    self.assertFalse((self.pipeline.work / 'beside-check.json').exists())

    def test_checker_preflight_revalidates_matching_receipts_and_preserves_failures(self):
        config = self.preflight_fixture()
        receipt = self.pipeline.work / 'beside-check.json'
        with patch('product_pipeline.subprocess.run', return_value=SimpleNamespace(returncode=0)):
            self.pipeline.run_build(2, preflight=True)
            original = receipt.read_bytes()
            self.configure_fixture({k: v for k, v in self.configured_product().items()
                                    if k not in ('ENABLE_CLANG_PLUGIN', 'CLANG_PLUGIN')})
            with self.assertRaises(RuntimeError):
                self.pipeline.run_build(2, preflight=True)
            self.assertEqual(receipt.read_bytes(), original)
        self.assertFalse(self.pipeline.check_preflight()[0])
        # Even a re-hashed old disabled config must not count as checker configuration.
        record = json.loads(original)
        record['outputs']['config.status'] = sha(config)
        write_json(receipt, record)
        for verify in (False, True):
            self.assertFalse(self.pipeline.check_preflight(verify)[0])
        self.configure_fixture()
        receipt.write_bytes(original)
        self.assertTrue(self.pipeline.check_preflight()[0])
        config.rename(config.with_suffix('.missing'))
        self.assertFalse(self.pipeline.check_preflight()[0])

    def test_checker_input_changes_invalidate_preflight_and_downstream_receipts(self):
        self.overlay_input_fixture()
        self.downstream_receipt_fixture()
        checks = (self.pipeline.check_preflight, self.pipeline.check_build, self.pipeline.check_app,
                  self.pipeline.check_distribution, self.pipeline.check_verification,
                  lambda verify: check_headless(self.pipeline, verify))
        before = self.pipeline.build_inputs()
        self.assertEqual(before['config']['mozconfig.beside'], sha(self.config / 'mozconfig.beside'))
        self.assertEqual(before['orchestrator'], sha(self.root / 'build/product_pipeline.py'))
        receipts = {path.name: sha(path) for path in self.pipeline.work.glob('*.json')}
        for path in (self.config / 'mozconfig.beside', self.root / 'build/product_pipeline.py'):
            with self.subTest(path=path.name):
                for check in checks:
                    self.assertTrue(check(False)[0], check)
                original, stat = path.read_bytes(), path.stat()
                path.write_bytes(original.replace(b'fixture', b'changed', 1))
                os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                self.assertEqual(path.stat().st_size, stat.st_size)
                self.assertEqual(path.stat().st_mtime_ns, stat.st_mtime_ns)
                self.assertNotEqual(before, self.pipeline.build_inputs())
                self.assertTrue(self.pipeline.check_overlay()[0])
                for verify in (False, True):
                    for check in checks:
                        self.assertFalse(check(verify)[0], check)
                self.assertEqual({p.name: sha(p) for p in self.pipeline.work.glob('*.json')}, receipts)
                path.write_bytes(original)
                os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                for check in checks:
                    self.assertTrue(check(False)[0], check)

    def downstream_receipt_fixture(self):
        """Synthetic outputs, but unmocked overlay/build/app/verifier input paths.

        These receipts exercise invalidation only; no compiler, signing or app
        runs here. Upstream Firefox/toolchain bytes are held constant.
        """
        self.b.firefox_build_inputs = lambda: {'firefox': 'fixed upstream fixture'}
        self.b.vault_inputs = beside.vault_inputs
        self.b.runtime_inputs = beside.runtime_inputs
        self.b.RUNTIME = json.loads((ROOT / 'runtime-lock.json').read_text())
        self.write(self.config / 'build-lock.json', json.dumps({'images': {'prepare': 'fixture-image'}}))
        for name in ('mozconfig.beside', 'run-product.sh'):
            self.write(self.config / name, '# fixture\n')
        for name in ('build/product_pipeline.py', 'runtime-lock.json', 'build/distribution.py',
                     'build/distribution-lock.json', 'reviewed-packages.json', 'package.json',
                     'pnpm-lock.yaml', 'DEPENDENCY_ADAPTATIONS.md', 'cli/beside.mjs',
                     'native/credential-vault.m', 'native/build-credential-vault.py', 'build/artifacts.py',
                     'scripts/prepare_runtime.py', 'scripts/runtime_config.py', 'scripts/portable_inputs.py',
                     'build/verify_app.py', 'build/verify_cli.py', 'browser/marionette_client.py',
                     'browser/check-app-panel.js', 'browser/check-panel-ui.js',
                     'build/seed-panel-fixture.mjs', 'build/verify-entry.mjs', 'browser/check-shell-ui.js', 'browser/check-workspace-ui.js'):
            self.write(self.root / name, '# fixture ' + name)
        for name in ('dependency-preparation.json', 'runtime-preparation.json', 'runtime/node/bin/node',
                     'runtime/beside-credential-vault.build.json', 'runtime/beside-credential-vault'):
            self.write(self.local / name, 'fixture ' + name)
        outputs = {name: sha(self.write(self.pipeline.obj / 'arm64-check' / name, 'fixture ' + name))
                   for name in ('c-macos', 'cpp-macos', 'rust-macos', 'report.json')}
        outputs['config.status'] = sha(self.configure_fixture())
        write_json(self.pipeline.work / 'beside-check.json', {
            'inputs': self.pipeline.build_inputs(), 'outputs': outputs})
        staged = self.bundle(self.pipeline.obj / 'dist/beside/Beside.app')
        write_json(self.pipeline.work / 'beside-build.json', {
            'inputs': self.pipeline.build_inputs(), 'app': str(staged.relative_to(self.pipeline.obj)),
            'entries': tree_entries(staged)})
        self.bundle(self.pipeline.app)
        write_json(self.pipeline.work / 'app.json', {
            'inputs': self.pipeline.app_inputs(), 'entries': tree_entries(self.pipeline.app),
            'signing': self.pin['signing']})
        distribution_checks = ('privatePathsAbsent', 'credentialPatternsAbsent', 'portableLinks',
                               'metadataExcluded', 'extendedAttributesChecked', 'nodeRuntime',
                               'signatureVerified', 'cliLauncher')
        write_json(self.pipeline.work / 'verify-distribution.json', {
            'inputs': self.pipeline.distribution_inputs(), 'checks': dict.fromkeys(distribution_checks, True)})
        app_checks = ('launchServices', 'serviceReady', 'panelReady', 'tokenRemovedFromURL',
                      'unprivilegedPanel', 'pageRead', 'pageReadExclusions', 'gracefulQuit',
                      'noRemainingProcesses', 'noRemainingListeners', *CLI_CHECKS, *CLI_APP_CHECKS)
        write_json(self.pipeline.work / 'verify-app.json', {
            'inputs': self.pipeline.verification_inputs(), 'checks': dict.fromkeys(app_checks, True)})
        _, captures = self.captured_run()
        write_json(self.pipeline.work / 'verify-headless.json', {
            'inputs': headless_inputs(self.pipeline), 'checks': dict.fromkeys(HEADLESS_CHECKS, True),
            'run': 'beside-app-verification-fixture1', 'captures': captures})

    def test_product_graph_does_not_require_pristine_firefox_compile(self):
        self.assertNotIn('firefox-build', beside.PRODUCT_STAGES)
        self.assertNotIn('firefox-check', beside.PRODUCT_STAGES)
        for name in ('overlay', 'beside-check', 'beside-build', 'app', 'verify-distribution', 'verify-app', 'verify-headless', 'install'):
            self.assertIsNotNone(beside.BY_NAME[name][4])
        self.assertIn('vault-helper', beside.BY_NAME['app'][2])
        self.assertIn('beside-build', beside.BY_NAME['app'][2])
        self.assertEqual(beside.BY_NAME['verify-app'][2], ['verify-distribution'])
        self.assertEqual(beside.BY_NAME['verify-headless'][2], ['verify-distribution'])
        self.assertEqual(set(beside.BY_NAME['install'][2]), {'verify-distribution', 'verify-app', 'verify-headless'})
        self.assertNotIn('install', beside.PRODUCT_STAGES)
        self.assertNotIn('dmg', beside.PRODUCT_STAGES)
        self.assertEqual(set(beside.BY_NAME['dmg'][2]), {'verify-distribution', 'verify-app', 'verify-headless'})
        self.assertLess(beside.PRODUCT_STAGES.index('overlay'), beside.PRODUCT_STAGES.index('beside-build'))

    def test_product_mounts_are_offline_readonly_inputs_and_separate_outputs(self):
        command = self.pipeline.build_commands(3)[0]
        self.assertIn('--network=none', command)
        self.assertIn('--read-only', command)
        self.assertEqual(command[command.index('--platform') + 1], 'linux/arm64')
        mounts = [command[i + 1] for i, value in enumerate(command) if value == '--mount']
        writable = [item for item in mounts if not item.endswith(',readonly')]
        self.assertEqual(len(writable), 4)
        self.assertTrue(all(str(self.pipeline.work) in item for item in writable))
        self.assertTrue(any(f'src={self.pipeline.source},dst=/work/source,readonly' in item for item in mounts))
        self.assertTrue(self.pipeline.build_commands(3, preflight=True)[0][-1] == '--check')

    def test_overlay_patch_hooks_real_startup_and_preserves_original_input(self):
        source = self.root / 'original'
        # Native patches must match the actual pinned source. The small browser
        # fixture below is still first-party; no compiler or app runs here.
        for relative in (product_overlay.MAC_RESTART_SOURCE,):
            origin = beside.SOURCE / relative
            if not origin.is_file():
                self.skipTest('Pinned Firefox source required for native overlay contexts')
            target = source / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(origin, target)
        self.write(source / 'dom/base/nsFocusManager.cpp', '// pristine focus manager')
        self.write(source / 'browser/components/moz.build', 'EXTRA_JS_MODULES += [\n    "AccountsGlue.sys.mjs",\n'
                   '    "BrowserContentHandler.sys.mjs",\n    "BrowserGlue.sys.mjs",\n]\n')
        self.write(source / 'browser/components/BrowserGlue.sys.mjs',
                   '  _onFirstWindowLoaded: function BG__onFirstWindowLoaded(aWindow) {\n  },\n')
        self.write(source / 'browser/components/BrowserComponents.manifest',
                   'category app-startup nsBrowserGlue @mozilla.org/browser/browserglue;1 '
                   'application={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n')
        self.write(source / 'browser/components/sidebar/sidebar-main.mjs', '<slot name="tabstrip"></slot>\n')
        self.write(source / 'browser/components/sidebar/sidebar-main.css', '/* upstream */\n')
        self.write(source / 'browser/components/newtab/AboutNewTabRedirector.sys.mjs', '  get defaultURL() {\n')
        passwords = source / 'toolkit/components/passwordmgr'
        self.write(passwords / 'LoginManagerParent.sys.mjs', 'ChromeUtils.defineESModuleGetters(lazy, {\n' + PARENT_IMPORT + '});\n'
                   '  async receiveMessage(msg) {\n    let data = msg.data;\n    if (data.origin || data.formOrigin) {\n      throw new Error(\n'
                   + PARENT_HOOK + '\n    switch (msg.name) {\n')
        self.write(passwords / 'LoginManagerChild.sys.mjs', '  onFieldAutoComplete(acInputField, login) {\n'
                   '    if (lazy.LoginHelper.isUsernameFieldType(acInputField)) {\n' + CHILD_PICK
                   + '    } else if (acInputField.hasBeenTypePassword) {\n      const docState = this.stateForDocument(acInputField.ownerDocument);\n'
                   + CHILD_END)
        self.write(source / 'browser/moz.configure',
                   'imply_option("MOZ_APP_VENDOR", "Mozilla")\n'
                   'imply_option("MOZ_APP_ID", "{ec8030f7-c20a-464f-9b0e-13a3a9e97384}")\n')
        branding = source / 'browser/branding/unofficial'
        self.write(branding / 'configure.sh', 'MOZ_APP_DISPLAYNAME=Nightly\nMOZ_MACBUNDLE_ID=nightlyunofficial\n')
        self.write(branding / 'locales/en-US/brand.ftl', '-brand-short-name = Nightly\n-brand-product-name = Firefox\n-vendor-short-name = Mozilla\n')
        self.write(branding / 'locales/en-US/brand.properties', 'brandShortName=Nightly\n')
        self.write(branding / 'pref/firefox-branding.js', '// original\n')
        for name in BROWSER_FILES:
            self.write(self.root / 'browser' / name, '// own module\n')
        self.write(self.root / 'src/panel/theme.css', ':root { --beside-surface: white; }\n')
        before = tree_entries(source)
        copied = self.root / 'copy'
        shutil.copytree(source, copied)
        result = patch_source(copied, self.root / 'browser', self.pin)
        self.assertEqual(tree_entries(source), before)
        self.assertIn('.Beside.init();', (copied / 'browser/components/BrowserGlue.sys.mjs').read_text())
        self.assertIn('application=' + self.pin['applicationId'],
                      (copied / 'browser/components/BrowserComponents.manifest').read_text())
        modules = ast.literal_eval(ast.parse((copied / 'browser/components/moz.build').read_text()).body[0].value)
        self.assertEqual(modules, sorted(modules, key=str.lower), 'Mozilla EXTRA_JS_MODULES requires case-insensitive sorted paths')
        self.assertIn('BesideTheme.css', modules)
        self.assertNotIn('BesideHome.mjs', modules)
        self.assertIn('resource beside-ui resource:///modules/beside-home/ contentaccessible=yes', (copied / 'browser/components/BrowserComponents.manifest').read_text())
        self.assertIn('EXTRA_JS_MODULES["beside-home"]', (copied / 'browser/components/moz.build').read_text())
        self.assertIn('slot name="beside-navigation"', (copied / 'browser/components/sidebar/sidebar-main.mjs').read_text())
        parent = (copied / 'toolkit/components/passwordmgr/LoginManagerParent.sys.mjs').read_text()
        self.assertIn('BesidePasswords: "resource:///modules/BesidePasswords.sys.mjs"', parent)
        # The hook runs after Firefox's origin check and before its message switch.
        self.assertLess(parent.index('bug 1513003'), parent.index('lazy.BesidePasswords.handles(msg.name)'))
        self.assertLess(parent.index('beforeLoginRequest'), parent.index('switch (msg.name)'))
        child = (copied / 'toolkit/components/passwordmgr/LoginManagerChild.sys.mjs').read_text()
        self.assertIn('.then(() =>\n        this.#besideSubmitAfterFill(acInputField)', child)
        self.assertIn('#besideSubmitAfterFill(field) {', child)
        self.assertIn('"beside.passwords.autoSubmit", true', child)
        self.assertIn('BesidePasswords.sys.mjs', modules)
        self.assertIn('BesideControl.sys.mjs', modules)
        self.assertIn('pref("sidebar.verticalTabs", true)', (result / 'pref/firefox-branding.js').read_text())
        self.assertIn('MOZ_MACBUNDLE_ID=' + self.pin['bundleId'].rsplit('.', 1)[1], (result / 'configure.sh').read_text())
        self.assertNotIn('network.proxy', (result / 'pref/firefox-branding.js').read_text())
        with self.assertRaises(RuntimeError):
            patch_source(copied, self.root / 'browser', self.pin)

    def test_every_beside_module_the_browser_imports_is_compiled_in(self):
        # A module imported from resource:///modules/ but missing from the overlay
        # list would only fail when the packaged browser starts.
        imported = set()
        for path in (ROOT / 'browser').glob('*.sys.mjs'):
            imported.update(re.findall(r'resource:///modules/(Beside[A-Za-z]*\.sys\.mjs)', path.read_text()))
        self.assertIn('BesideControl.sys.mjs', imported)
        self.assertLessEqual(imported, set(BROWSER_FILES))
        # ...and a change to it invalidates the overlay receipt.
        self.b.SOURCE = self.root / 'source'
        self.b.FIREFOX = {'hgRevision': 'fixture'}
        (self.root / 'source.verify.json').write_text('{}')
        for name in BROWSER_FILES:
            self.write(self.root / 'browser' / name, '// own module\n')
        self.write(self.root / 'build/product_overlay.py', '# fixture\n')
        self.write(self.root / 'src/panel/theme.css', ':root {}\n')
        icon = self.root / self.pin['icon']
        icon.parent.mkdir(parents=True, exist_ok=True)
        icon.write_bytes(b'icon')
        before = self.pipeline.overlay_inputs()
        self.assertIn('browser/BesideControl.sys.mjs', before['files'])
        self.write(self.root / 'browser/BesideControl.sys.mjs', '// changed adapter\n')
        self.assertNotEqual(self.pipeline.overlay_inputs(), before)

    def test_overlay_tracks_every_packaged_browser_file_and_existing_inputs(self):
        self.overlay_input_fixture()
        before = self.pipeline.overlay_inputs()
        expected = {'build/product-lock.json', 'build/product_overlay.py', 'src/panel/theme.css',
                    *('browser/' + name for name in BROWSER_FILES)}
        self.assertEqual(set(before['files']), expected)
        self.assertEqual(before['files'], {name: sha(self.root / name) for name in expected})
        self.assertEqual(before['sourceReceipt'], sha(self.b.SOURCE.with_name('original.verify.json')))
        self.assertEqual(before['sourceRevision'], self.b.FIREFOX['hgRevision'])
        self.assertEqual(before['icon'], sha(self.root / self.pin['icon']))
        # Every copied file, theme, branding lock, source receipt and icon must
        # invalidate the real receipt, even with identical size and mtime.
        paths = [*(self.root / name for name in sorted(expected)),
                 self.b.SOURCE.with_name('original.verify.json'), self.root / self.pin['icon']]
        for path in paths:
            with self.subTest(path=path.relative_to(self.root)):
                original, stat = path.read_bytes(), path.stat()
                # Keep the policy-bearing lock valid; mutate its vendor only.
                if path.name == 'product-lock.json':
                    changed = original.replace(b'"vendor": "Beside"', b'"vendor": "Ceside"', 1)
                else:
                    changed = bytes([original[0] ^ 1]) + original[1:]
                self.assertNotEqual(changed, original)
                for verify in (False, True):
                    self.assertTrue(self.pipeline.check_overlay(verify)[0])
                path.write_bytes(changed)
                os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                for verify in (False, True):
                    self.assertFalse(self.pipeline.check_overlay(verify)[0])
                path.write_bytes(original)
                os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        self.b.FIREFOX['hgRevision'] = 'other revision'
        self.assertFalse(self.pipeline.check_overlay()[0])
        self.b.FIREFOX['hgRevision'] = before['sourceRevision']
        self.assertTrue(self.pipeline.check_overlay(True)[0])

    def test_new_browser_file_needs_no_second_input_registration(self):
        self.overlay_input_fixture()
        before = self.pipeline.overlay_inputs()
        path = self.write(self.root / 'browser/BesideFuture.sys.mjs', '// future A\n')
        with patch('product_overlay.BROWSER_FILES', (*BROWSER_FILES, path.name)):
            added = self.pipeline.overlay_inputs()
            self.assertEqual(added, {**before, 'files': {**before['files'],
                                                      'browser/' + path.name: sha(path)}})
            self.assertFalse(self.pipeline.check_overlay()[0])
            # A completed overlay for that new list must also track later edits.
            target = self.pipeline.source / 'browser/components' / path.name
            shutil.copy2(path, target)
            write_json(self.pipeline.work / 'overlay.json', {
                'inputs': added, 'entries': tree_entries(self.pipeline.source)})
            self.assertTrue(self.pipeline.check_overlay(True)[0])
            path.write_text('// future B\n')
            self.assertFalse(self.pipeline.check_overlay()[0])

    def test_find_bytes_alone_invalidate_overlay_build_app_and_verification(self):
        self.assert_input_change_invalidates_downstream('browser/BesideFind.sys.mjs', b'own', b'new')

    def test_removing_patch_invalidates_older_restored_source_for_incremental_build(self):
        source = self.root / 'clone'
        restored = self.write(source / 'a.h', 'old patch')
        same = self.write(source / 'b.cpp', 'unchanged')
        before = tree_entries(source)
        restored.write_text('upstream!')
        for path in (restored, same):
            os.utime(path, (100, 100))
        entries = tree_entries(source)
        product_overlay.invalidate_changed_inputs(source, before, entries)
        self.assertGreater(restored.stat().st_mtime, 100)
        self.assertEqual(same.stat().st_mtime, 100)
        self.assertEqual(tree_entries(source), entries)

    def test_experimental_input_patch_is_not_a_build_input(self):
        self.overlay_input_fixture()
        self.assertNotIn('build/native_key_prototype.py', self.pipeline.overlay_inputs()['files'])
        self.assertFalse(any(path.startswith(('dom/', 'widget/', 'editor/', 'layout/'))
                             for path in product_overlay.MODIFIED_ROOTS))

    def assert_input_change_invalidates_downstream(self, relative, old, new):
        self.overlay_input_fixture()
        self.downstream_receipt_fixture()
        checks = (self.pipeline.check_overlay, self.pipeline.check_preflight, self.pipeline.check_build,
                  self.pipeline.check_app, self.pipeline.check_distribution, self.pipeline.check_verification,
                  lambda verify: check_headless(self.pipeline, verify))
        inputs = {'overlay': self.pipeline.overlay_inputs, 'build': self.pipeline.build_inputs,
                  'app': self.pipeline.app_inputs, 'verify': self.pipeline.verification_inputs,
                  'headless': lambda: headless_inputs(self.pipeline)}
        before = {name: read() for name, read in inputs.items()}
        receipts = {path.name: sha(path) for path in self.pipeline.work.glob('*.json')}
        outputs = tree_entries(self.pipeline.source)
        distribution = self.pipeline.distribution_inputs()
        for verify in (False, True):
            for check in checks:
                self.assertTrue(check(verify)[0], check)
        path = self.root / relative
        original, stat = path.read_bytes(), path.stat()
        path.write_bytes(original.replace(old, new, 1))
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        self.assertEqual(path.stat().st_size, stat.st_size)
        self.assertEqual(path.stat().st_mtime_ns, stat.st_mtime_ns)
        self.assertNotEqual(path.read_bytes(), original)
        after = {name: read() for name, read in inputs.items()}
        self.assertEqual(after['overlay'], {**before['overlay'], 'files': {
            **before['overlay']['files'], relative: sha(path)}})
        self.assertEqual(after['build'], {**before['build'], 'overlayInputs': after['overlay']})
        self.assertEqual(after['app'], {**before['app'], 'buildInputs': after['build']})
        self.assertEqual(after['verify'], {**before['verify'], 'appInputs': after['app']})
        self.assertEqual(after['headless'], {**before['headless'], 'appInputs': after['app']})
        for name in inputs:
            self.assertNotEqual(before[name], after[name], name)
        # Distribution uses the old app receipt hash but must still reject it
        # through its real check_app gate, as must both execution verifiers.
        self.assertEqual(self.pipeline.distribution_inputs(), distribution)
        for verify in (False, True):
            for check in checks:
                self.assertFalse(check(verify)[0], check)
        self.assertEqual({path.name: sha(path) for path in self.pipeline.work.glob('*.json')}, receipts)
        self.assertEqual(tree_entries(self.pipeline.source), outputs)
        path.write_bytes(original)
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        for verify in (False, True):
            for check in checks:
                self.assertTrue(check(verify)[0], check)

    def test_overlay_reuses_valid_source_copy_and_preserves_replaced_files(self):
        self.test_overlay_patch_hooks_real_startup_and_preserves_original_input()
        self.b.SOURCE = self.root / 'original'
        (self.root / 'copy').rename(self.pipeline.source)
        untouched = self.write(self.pipeline.source / 'unchanged.txt', 'untouched')
        stamp = untouched.stat().st_mtime_ns
        source_before = tree_entries(self.b.SOURCE)
        icon = self.write(self.root / 'icon.png', 'fixture icon')
        self.pin.update(icon='icon.png', iconSha256=sha(icon))
        (self.root / 'build/product-lock.json').write_text(json.dumps(self.pin))
        old = {'sourceReceipt': 'verified source', 'sourceRevision': 'revision', 'browser': 'old'}
        new = {**old, 'browser': 'new'}
        write_json(self.pipeline.work / 'overlay.json', {'inputs': old, 'entries': tree_entries(self.pipeline.source),
                                                          'modifiedRoots': product_overlay.MODIFIED_ROOTS})
        self.write(self.root / 'browser/Beside.sys.mjs', '// updated browser module')
        with patch.object(self.pipeline, 'overlay_inputs', return_value=new), \
             patch('product_overlay.create_icons', side_effect=lambda branding, *_: self.write(branding / 'firefox.icns', 'icon')), \
             patch('product_overlay.subprocess.run') as clone:
            prepare(self.pipeline)
            clone.assert_not_called()
            self.assertTrue(self.pipeline.check_overlay(True)[0])
        self.assertEqual(untouched.stat().st_mtime_ns, stamp)
        self.assertEqual(tree_entries(self.b.SOURCE), source_before)
        self.assertEqual((self.pipeline.source / 'browser/components/Beside.sys.mjs').read_text(), '// updated browser module')
        self.assertEqual(sha(self.pipeline.source / 'dom/base/nsFocusManager.cpp'),
                         sha(self.b.SOURCE / 'dom/base/nsFocusManager.cpp'))
        backups = list(self.pipeline.work.glob('.previous-overlay-changes-*/browser/components/Beside.sys.mjs'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), '// own module\n')

    def test_changed_patch_context_fails_before_rewriting(self):
        path = self.write(self.root / 'source', 'duplicate duplicate')
        with self.assertRaises(RuntimeError):
            replace_once(path, 'duplicate', 'replacement')
        self.assertEqual(path.read_text(), 'duplicate duplicate')

    def test_mac_restart_guard_preserves_enabled_code_and_fails_closed(self):
        relative = product_overlay.MAC_RESTART_SOURCE
        path = self.root / relative
        path.parent.mkdir(parents=True)
        original = (beside.SOURCE / relative).read_bytes()
        path.write_bytes(original)
        self.assertEqual(sha(path), product_overlay.MAC_RESTART_SHA256)
        product_overlay.patch_mac_restart(self.root)
        changed = path.read_text()
        # The entire enabled path, argument copying, bundle conversion and
        # foreground policy remain byte-identical after removing the guard.
        self.assertEqual(changed.replace('#ifdef MOZ_UPDATER\n', '').replace('#endif  // MOZ_UPDATER\n', ''), original.decode())
        branch = changed.split('#ifdef MOZ_UPDATER\n')[1].split('#endif  // MOZ_UPDATER\n')[0]
        self.assertIn('updater.app/Contents/MacOS/org.mozilla.updater', branch)
        without = changed.replace('#ifdef MOZ_UPDATER\n' + branch + '#endif  // MOZ_UPDATER\n', '')
        self.assertNotIn('AddToCommandLine(updaterPath.UTF8String)', without)
        self.assertIn('AddToCommandLine(path.UTF8String)', without)
        self.assertIn(relative, product_overlay.MODIFIED_ROOTS)
        self.assertIn('DEFINES["MOZ_UPDATER"] = True', (beside.SOURCE/'toolkit/xre/moz.build').read_text())
        for data in (changed.encode(), original + b'// changed\n'):
            path.write_bytes(data)
            with self.assertRaises(RuntimeError):product_overlay.patch_mac_restart(self.root)
            self.assertEqual(path.read_bytes(), data)

    def test_external_and_broken_links_are_rejected(self):
        root = self.root / 'tree'
        root.mkdir()
        inside = self.write(root / 'file', 'safe')
        (root / 'link').symlink_to('file')
        validate_links(root)
        (root / 'outside').symlink_to(self.write(self.root / 'secret', 'not packaged'))
        with self.assertRaises(RuntimeError):
            validate_links(root)
        broken = self.root / 'broken-tree'
        broken.mkdir()
        (broken / 'link').symlink_to('missing')
        with self.assertRaises(RuntimeError):
            validate_links(broken)

    def test_original_firefox_cannot_be_accepted_as_product(self):
        app = self.bundle(self.root / 'Firefox.app', 'org.mozilla.firefox')
        with self.assertRaises(RuntimeError):
            validate_bundle(app, self.pin)

    def test_staged_app_ignores_helper_and_unstaged_bundles(self):
        for path in ('dist/Beside.app', 'dist/bin/plugin-container.app',
                     'dist/bin/gpu-helper.app', 'dist/bin/media-plugin-helper.app'):
            self.bundle(self.pipeline.obj / path)
        self.assertIsNone(self.pipeline.staged_app())
        staged = self.bundle(self.pipeline.obj / 'dist/beside/Beside.app')
        self.assertEqual(self.pipeline.staged_app(), staged)

    def test_wrong_cpu_or_linux_binary_cannot_be_packaged(self):
        path = self.root / 'binary'
        for header in (struct.pack('<4I', 0xfeedfacf, 0x1000007, 0, 2), b'\x7fELF' + b'\0' * 12, b'short'):
            path.write_bytes(header)
            with self.assertRaises(RuntimeError):
                require_arm64(path, executable=True)

    def test_minimum_os_comes_from_native_load_commands(self):
        path = self.native(self.root / 'native', (13, 5, 0))
        self.assertEqual(minimum_macos(path), (13, 5, 0))
        path.write_bytes(path.read_bytes()[:-1])
        with self.assertRaises(RuntimeError):
            minimum_macos(path)

    def test_overlay_receipt_detects_missing_and_same_size_corruption(self):
        self.pipeline.source.mkdir()
        file = self.write(self.pipeline.source / 'own.js', 'AAAA')
        with patch.object(self.pipeline, 'overlay_inputs', return_value={'revision': 'one'}):
            write_json(self.pipeline.work / 'overlay.json', {'inputs': {'revision': 'one'},
                                                           'entries': tree_entries(self.pipeline.source)})
            self.assertTrue(self.pipeline.check_overlay(True)[0])
            file.write_text('BBBB')
            self.assertFalse(self.pipeline.check_overlay(True)[0])
            file.rename(file.with_name('missing.js'))
            self.assertFalse(self.pipeline.check_overlay(False)[0])
        with patch.object(self.pipeline, 'overlay_inputs', return_value={'revision': 'two'}):
            self.assertFalse(self.pipeline.check_overlay(False)[0])

    def test_app_assembly_copies_only_payload_and_records_after_signing(self):
        origin = self.bundle(self.pipeline.obj / 'dist/beside/Beside.app')
        self.write(self.root / 'src/app-entry.mjs', '// service fixture')
        self.write(self.root / 'cli/beside', '#!/bin/sh\n# launcher fixture\n').chmod(0o755)
        self.write(self.root / 'cli/beside.mjs', '// cli fixture')
        self.write(self.root / 'node_modules/pkg/index.js', '// package fixture')
        self.write(self.local / 'sessions/private.json', 'must never be packaged')
        for name in ('package.json', 'pnpm-lock.yaml', 'runtime-lock.json', 'DEPENDENCY_ADAPTATIONS.md'):
            self.write(self.root / name, '{}')
        rules = json.loads((ROOT / 'build/distribution-lock.json').read_text())
        rules['serviceFiles'] = ['app-entry.mjs']
        rules['dependencyPatches'] = {}
        self.write(self.root / 'build/distribution-lock.json', json.dumps(rules))
        self.write(self.root / 'node_modules/.modules.yaml', 'storeDir: /Users/private-user/project/store')
        self.write(self.root / 'node_modules/.pnpm-workspace-state-v1.json', '{}')
        shared_node = self.root / 'shared-node/bin/node'
        self.native(shared_node, (13, 5, 0))
        node_link = self.local / 'runtime/node/bin/node'
        node_link.parent.mkdir(parents=True)
        node_link.symlink_to(shared_node)
        self.native(self.local / 'runtime/beside-credential-vault', (27, 0, 0))
        self.write(self.pipeline.source / 'browser/branding/beside/firefox.icns', 'icon fixture')
        archive = self.local / 'inputs/runtime/node-fixture.tar.gz'
        archive.parent.mkdir(parents=True)
        with tarfile.open(archive, 'w:gz') as tar:
            data = b'license fixture'
            item = tarfile.TarInfo('node-fixture/LICENSE')
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
        self.b.RUNTIME = json.loads((ROOT / 'runtime-lock.json').read_text())
        self.b.RUNTIME['node'].update(archiveUrl='https://example.invalid/node-fixture.tar.gz',
                                     archiveSha256=sha(archive), executableSha256=sha(shared_node))
        def command(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, 'fixture:\n' if args[0].endswith('/otool') else '')
        with patch.object(self.pipeline, 'app_inputs', return_value={'payload': 'one'}), \
             patch('product_pipeline.sign_bundle') as sign, \
             patch('product_pipeline.dependency_inventory', return_value=[]), \
             patch('product_pipeline.subprocess.run', side_effect=command):
            self.pipeline.assemble()
            sign.assert_called_once()
            self.assertTrue(self.pipeline.check_app(True)[0])
        payload = self.pipeline.app / 'Contents/Resources/beside'
        self.assertTrue((payload / 'runtime/node/bin/node').is_file())
        self.assertFalse((payload / 'runtime/node/bin/node').is_symlink())
        self.assertEqual(sha(payload / 'runtime/node/bin/node'), sha(shared_node))
        self.assertTrue((payload / 'runtime/beside-credential-vault').is_file())
        self.assertTrue((payload / 'runtime/node/LICENSE').is_file())
        self.assertEqual(sorted(p.name for p in (payload / 'cli').iterdir()), ['beside', 'beside.mjs'])
        self.assertTrue(os.access(payload / 'cli/beside', os.X_OK))
        self.assertFalse((payload / '.local').exists())
        self.assertFalse((payload / 'node_modules/.modules.yaml').exists())
        self.assertFalse((payload / 'node_modules/.pnpm-workspace-state-v1.json').exists())
        self.assertNotIn('developmentExecutable', json.loads((payload / 'runtime-lock.json').read_text())['node'])
        self.assertEqual(json.loads((payload / 'build-info.json').read_text())['packages'], [])
        self.assertFalse(any(p.name == 'private.json' for p in payload.rglob('*')))
        info = plistlib.loads((self.pipeline.app / 'Contents/Info.plist').read_bytes())
        self.assertNotIn('CFBundleIconName', info)
        self.assertNotIn('MozillaDeveloperRepoPath', info)
        self.assertEqual(info['LSMinimumSystemVersion'], '27.0.0')
        self.assertEqual(info['CFBundleShortVersionString'], rules['releaseVersion'])
        self.assertEqual(json.loads((payload / 'build-info.json').read_text())['version'], rules['releaseVersion'])
        (payload / 'src/app-entry.mjs').write_text('// changed service')
        with patch.object(self.pipeline, 'app_inputs', return_value={'payload': 'one'}):
            self.assertFalse(self.pipeline.check_app(True)[0])

    def test_verification_requires_every_lifecycle_check(self):
        fields = ('launchServices', 'serviceReady', 'panelReady', 'tokenRemovedFromURL', 'unprivilegedPanel',
                  'pageRead', 'pageReadExclusions', 'gracefulQuit', 'noRemainingProcesses', 'noRemainingListeners', *CLI_CHECKS, *CLI_APP_CHECKS)
        record = {'inputs': {'app': 'one'}, 'checks': {key: True for key in fields}}
        with patch.object(self.pipeline, 'verification_inputs', return_value={'app': 'one'}), \
             patch.object(self.pipeline, 'check_distribution', return_value=(True, 'fixture app')):
            write_json(self.pipeline.work / 'verify-app.json', record)
            self.assertTrue(self.pipeline.check_verification()[0])
            # A receipt from before the packaged CLI checks (or with any of them false) is not enough.
            for key in fields:
                broken = {**record, 'checks': {**record['checks'], key: False}}
                write_json(self.pipeline.work / 'verify-app.json', broken)
                self.assertFalse(self.pipeline.check_verification()[0], key)
                missing = {**record, 'checks': {name: True for name in fields if name != key}}
                write_json(self.pipeline.work / 'verify-app.json', missing)
                self.assertFalse(self.pipeline.check_verification()[0], key)
            # The headless-only scenarios are not asked of the LaunchServices run.
            self.assertFalse(set(CLI_HEADLESS_CHECKS) & set(fields))
            # app start launches through LaunchServices only, so verify-headless does not ask for it.
            self.assertFalse(set(CLI_APP_CHECKS) & set(HEADLESS_CHECKS))
            self.assertTrue(set(CLI_CHECKS) | set(CLI_HEADLESS_CHECKS) <= set(HEADLESS_CHECKS))
        write_json(self.pipeline.work / 'verify-app.json', record)
        with patch.object(self.pipeline, 'check_distribution', return_value=(False, 'app removed')):
            self.assertFalse(self.pipeline.check_verification()[0])

    def captured_run(self, run='beside-app-verification-fixture1'):
        """A finished run's temporary captures, preserved the way verify() does it."""
        temporary = self.root / 'temporary' / run
        captures = {}
        for name in CAPTURES:
            path = self.write(temporary / (name + '.png'), 'synthetic capture ' + name)
            captures[name] = {'path': str(path), 'sha256': sha(path), 'layout': {'ok': True}}
        return temporary, preserve_captures(self.pipeline, run, captures)

    def test_headless_record_cannot_substitute_for_native_launch_or_missing_captures(self):
        _, captures = self.captured_run()
        record = {'inputs': {'mode': 'headless'}, 'captures': captures, 'run': 'beside-app-verification-fixture1',
                  'checks': {key: True for key in HEADLESS_CHECKS}}
        with patch('verify_app.headless_inputs', return_value={'mode': 'headless'}), \
             patch.object(self.pipeline, 'check_distribution', return_value=(True, 'fixture app')):
            write_json(self.pipeline.work / 'verify-headless.json', record)
            self.assertTrue(check_headless(self.pipeline)[0])
            self.assertFalse(self.pipeline.check_verification()[0])
            for key in HEADLESS_CHECKS:
                broken = {**record, 'checks': {**record['checks'], key: False}}
                write_json(self.pipeline.work / 'verify-headless.json', broken)
                self.assertFalse(check_headless(self.pipeline)[0], key)
            # Conversation search: its probes (stored text, and text as shown),
            # the check that nothing reached the fixture server, and their
            # captures are all required.
            self.assertTrue({'workspaceSearch', 'workspaceSearchtext', 'searchLocal'} <= set(HEADLESS_CHECKS))
            for capture in ('workspace-search', 'workspace-searchtext'):
                missing = {**record, 'captures': {key: value for key, value in captures.items() if key != capture}}
                write_json(self.pipeline.work / 'verify-headless.json', missing)
                self.assertFalse(check_headless(self.pipeline)[0], capture)
            for key in (*CLI_CHECKS, *CLI_HEADLESS_CHECKS):
                missing = {**record, 'checks': {name: True for name in HEADLESS_CHECKS if name != key}}
                write_json(self.pipeline.work / 'verify-headless.json', missing)
                self.assertFalse(check_headless(self.pipeline)[0], key)
            write_json(self.pipeline.work / 'verify-headless.json', record)
            Path(captures['dark-300']['path']).write_text('changed capture')
            self.assertFalse(check_headless(self.pipeline)[0])

    def test_preserved_captures_outlive_the_temporary_run_and_stay_bound_to_it(self):
        temporary, captures = self.captured_run()
        self.assertEqual({Path(item['path']).parent for item in captures.values()},
                         {capture_directory(self.pipeline, 'beside-app-verification-fixture1')})
        record = {'inputs': {'mode': 'headless'}, 'captures': captures, 'run': 'beside-app-verification-fixture1',
                  'checks': {key: True for key in HEADLESS_CHECKS}}
        receipt = self.pipeline.work / 'verify-headless.json'
        with patch('verify_app.headless_inputs', return_value={'mode': 'headless'}), \
             patch.object(self.pipeline, 'check_distribution', return_value=(True, 'fixture app')):
            # The system's temporary folder is cleaned: the receipt still holds.
            temporary.rename(self.root / 'temporary-moved-away')
            write_json(receipt, record)
            self.assertTrue(check_headless(self.pipeline)[0])
            # A receipt that still points at the temporary files is refused.
            moved = self.root / 'temporary-moved-away'
            moved.rename(temporary)
            old = {**record, 'captures': {name: {**item, 'path': str(temporary / (name + '.png'))} for name, item in captures.items()}}
            write_json(receipt, old)
            self.assertFalse(check_headless(self.pipeline)[0])
            # Another run's captures cannot be mixed in, even with matching hashes.
            _, other = self.captured_run('beside-app-verification-fixture2')
            mixed = {**record, 'captures': {**captures, 'dark-300': other['dark-300']}}
            write_json(receipt, mixed)
            self.assertFalse(check_headless(self.pipeline)[0])
            write_json(receipt, {**record, 'run': 'beside-app-verification-fixture2'})
            self.assertFalse(check_headless(self.pipeline)[0])
            for run in (None, '../verification-captures/beside-app-verification-fixture1', 'other-run'):
                write_json(receipt, {**record, 'run': run})
                self.assertFalse(check_headless(self.pipeline)[0], run)
            # A missing preserved capture is refused.
            write_json(receipt, record)
            self.assertTrue(check_headless(self.pipeline)[0])
            Path(captures['shell-dark']['path']).rename(self.root / 'shell-dark-elsewhere.png')
            self.assertFalse(check_headless(self.pipeline)[0])

    def test_capture_copy_failure_writes_nothing_and_keeps_earlier_runs(self):
        _, earlier = self.captured_run()
        temporary = self.root / 'temporary/beside-app-verification-fixture3'
        captures = {}
        for name in CAPTURES:
            path = self.write(temporary / (name + '.png'), 'synthetic capture ' + name)
            captures[name] = {'path': str(path), 'sha256': sha(path)}
        Path(captures['workspace-models']['path']).write_text('changed after its check')
        with self.assertRaises(RuntimeError):
            preserve_captures(self.pipeline, 'beside-app-verification-fixture3', captures)
        self.assertFalse(capture_directory(self.pipeline, 'beside-app-verification-fixture3').exists())
        self.assertTrue(all(Path(item['path']).is_file() for item in earlier.values()))
        with self.assertRaises(RuntimeError):
            preserve_captures(self.pipeline, 'beside-app-verification-fixture1', {})
        with self.assertRaises(RuntimeError):
            # The same run is never preserved twice over its first copy.
            self.captured_run()

    def test_cli_verifier_change_requires_new_verification(self):
        for name in ('build/verify_app.py', 'build/verify_cli.py', 'browser/marionette_client.py', 'browser/check-app-panel.js'):
            self.write(self.root / name, '# fixture ' + name)
        for name in ('app.json', 'verify-distribution.json'):
            write_json(self.pipeline.work / name, {'fixture': name})
        with patch.object(self.pipeline, 'app_inputs', return_value={'app': 'one'}), \
             patch.object(self.pipeline, 'check_distribution', return_value=(True, 'fixture app')), \
             patch('verify_app.headless_inputs', side_effect=lambda pipeline: {**pipeline.verification_inputs(), 'mode': 'headless'}):
            fields = ('launchServices', 'serviceReady', 'panelReady', 'tokenRemovedFromURL', 'unprivilegedPanel',
                      'pageRead', 'pageReadExclusions', 'gracefulQuit', 'noRemainingProcesses', 'noRemainingListeners', *CLI_CHECKS, *CLI_APP_CHECKS)
            write_json(self.pipeline.work / 'verify-app.json', {'inputs': self.pipeline.verification_inputs(),
                                                                'checks': {key: True for key in fields}})
            _, captures = self.captured_run()
            write_json(self.pipeline.work / 'verify-headless.json', {
                'inputs': {**self.pipeline.verification_inputs(), 'mode': 'headless'}, 'captures': captures,
                'run': 'beside-app-verification-fixture1', 'checks': {key: True for key in HEADLESS_CHECKS}})
            self.assertTrue(self.pipeline.check_verification()[0])
            self.assertTrue(check_headless(self.pipeline)[0])
            self.write(self.root / 'build/verify_cli.py', '# changed CLI checks')
            self.assertFalse(self.pipeline.check_verification()[0])
            self.assertFalse(check_headless(self.pipeline)[0])

    def test_automatic_compaction_check_requires_what_each_request_carried(self):
        summary = {'kind': 'summary', 'fail': False, 'first': True, 'question': False, 'summary': False, 'system': False, 'tools': 0}
        answer = {'kind': 'answer', 'fail': False, 'first': False, 'question': True, 'summary': True, 'system': True, 'tools': 11}
        log = [dict(summary), dict(summary), answer, {**summary, 'fail': True}]
        self.assertTrue(auto_compaction_requests(log))
        self.assertTrue('workspaceAutocompact' in HEADLESS_CHECKS and 'autoCompactRequests' in HEADLESS_CHECKS)
        broken = {
            'whole history sent': [dict(summary), dict(summary), {**answer, 'first': True}, {**summary, 'fail': True}],
            'no summary in answer': [dict(summary), dict(summary), {**answer, 'summary': False}, {**summary, 'fail': True}],
            'no instructions or tools': [dict(summary), dict(summary), {**answer, 'tools': 0}, {**summary, 'fail': True}],
            'question summarized': [dict(summary), {**summary, 'question': True}, answer, {**summary, 'fail': True}],
            'stopped summary answered': [dict(summary), answer, dict(summary), answer, {**summary, 'fail': True}],
            'sent after refusal': [dict(summary), dict(summary), answer, {**summary, 'fail': True}, answer],
            'refusal missing': [dict(summary), dict(summary), answer],
        }
        for name, entries in broken.items():
            self.assertFalse(auto_compaction_requests(entries), name)

    def test_cleanup_tracks_descendants_but_not_reused_pids(self):
        snapshot = {1: {'parent': 0, 'started': 'a', 'command': 'own browser'},
                    2: {'parent': 1, 'started': 'b', 'command': 'own service'},
                    3: {'parent': 2, 'started': 'c', 'command': 'own helper'},
                    4: {'parent': 0, 'started': 'd', 'command': 'personal browser'}}
        tracked = descendants(snapshot, [1])
        self.assertEqual(set(tracked), {1, 2, 3})
        current = {1: {'parent': 0, 'started': 'new', 'command': 'own browser'}, 4: snapshot[4]}
        with patch('verify_app.processes', return_value=current):
            self.assertFalse(still_running(tracked))

    def test_execution_lock_rejects_second_writer(self):
        with patch.object(beside, 'LOCAL', self.local):
            with beside.execution_lock():
                with self.assertRaises(SystemExit):
                    with beside.execution_lock():
                        self.fail('second build entered')


if __name__ == '__main__':
    unittest.main()
