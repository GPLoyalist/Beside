"""Beside overlay, modified Firefox, local signed app and launch receipts.

No release/upload operation lives here. Signing is explicitly ad-hoc for this Mac.
Source/tool execution stays in the existing offline ARM64 builder.
"""
import json
from datetime import datetime, timezone
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import tarfile
import time
from uuid import uuid4

from artifacts import check_tree, fingerprint, preserve, sha, tree_entries, write_json
import product_overlay
from product_overlay import validate_links
from verify_cli import CLI_APP_CHECKS, CLI_CHECKS
from distribution import (audit_bundle, copy_cli, copy_dependencies, copy_file, copy_service,
                          dependency_inventory, packaged_runtime_lock, policy, write_build_info)


MACHO = {b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xfe\xed\xfa\xce',
         b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca', b'\xca\xfe\xba\xbf'}


def macho_files(root):
    for path in sorted(Path(root).rglob('*')):
        if path.is_file() and not path.is_symlink():
            with path.open('rb') as stream:
                if stream.read(4) in MACHO:
                    yield path


def require_arm64(path, executable=False):
    # This pipeline produces thin arm64 Mach-O, not Linux ELF or an x86 app.
    with Path(path).open('rb') as stream:
        header = stream.read(16)
    if len(header) != 16:
        raise RuntimeError(f'Truncated Mach-O: {path.name}')
    magic, cpu, _, kind = struct.unpack('<4I', header)
    if magic != 0xfeedfacf or cpu != 0x100000c or (executable and kind != 2):
        raise RuntimeError(f'Expected macOS arm64 code: {path.name}')


def minimum_macos(path):
    """Read the actual deployment target from bounded Mach-O load commands."""
    require_arm64(path)
    with Path(path).open('rb') as stream:
        header = stream.read(32)
        if len(header) != 32:
            raise RuntimeError('Truncated Mach-O header')
        _, _, _, _, count, size, _, _ = struct.unpack('<8I', header)
        if size > 16 * 1024**2 or count > 65536:
            raise RuntimeError('Mach-O load commands exceed bounds')
        commands = stream.read(size)
    offset, versions = 0, []
    for _ in range(count):
        if offset + 8 > len(commands):
            raise RuntimeError('Truncated Mach-O load command')
        command, length = struct.unpack_from('<2I', commands, offset)
        if length < 8 or offset + length > len(commands):
            raise RuntimeError('Invalid Mach-O load command size')
        if command == 0x32 and length >= 24:  # LC_BUILD_VERSION
            platform_id, version = struct.unpack_from('<2I', commands, offset + 8)
            if platform_id != 1:
                raise RuntimeError('Bundled code targets another Apple platform')
            versions.append(version)
        elif command == 0x24 and length >= 16:  # LC_VERSION_MIN_MACOSX
            versions.append(struct.unpack_from('<I', commands, offset + 8)[0])
        offset += length
    if not versions or offset != size or len(commands) != size:
        raise RuntimeError('Mach-O has no valid macOS deployment target')
    value = max(versions)
    return value >> 16, (value >> 8) & 255, value & 255


def validate_library_paths(binary, app):
    with binary.open('rb') as stream:
        header = stream.read(16)
    if len(header) != 16:
        raise RuntimeError('Truncated Mach-O header')
    # Nested helper executables resolve @executable_path from their own folder.
    kind = struct.unpack('<4I', header)[3]
    executable_base = binary.parent if kind == 2 else app / 'Contents/MacOS'
    dependencies = subprocess.run(['/usr/bin/otool', '-L', str(binary)], check=True,
                                  text=True, capture_output=True).stdout.splitlines()[1:]
    if any(line.strip().startswith('/') and not line.strip().startswith(('/System/Library/', '/usr/lib/'))
           for line in dependencies):
        raise RuntimeError(f'App depends on a build-machine library: {binary.name}')
    commands = subprocess.run(['/usr/bin/otool', '-l', str(binary)], check=True,
                              text=True, capture_output=True).stdout.splitlines()
    in_rpath = False
    for line in commands:
        line = line.strip()
        if line.startswith('cmd '):
            in_rpath = line == 'cmd LC_RPATH'
        elif in_rpath and line.startswith('path '):
            value = line[5:].rsplit(' (offset ', 1)[0]
            resolved = None
            for prefix, base in (('@loader_path', binary.parent), ('@executable_path', executable_base)):
                if value == prefix or value.startswith(prefix + '/'):
                    resolved = (base / value[len(prefix):].lstrip('/')).resolve()
                    break
            if resolved is None or not resolved.is_relative_to(app.resolve()):
                raise RuntimeError(f'App has a non-portable library search path: {binary.name}')


def validate_bundle(app, pin):
    validate_links(app)
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    if info.get('CFBundleIdentifier') != pin['bundleId'] or info.get('CFBundleName') != pin['name']:
        raise RuntimeError('Staged Firefox is not the Beside-branded build')
    executable = info.get('CFBundleExecutable', '')
    if not executable or Path(executable).name != executable:
        raise RuntimeError('Invalid app executable name')
    if not (app / 'Contents/MacOS' / executable).is_file():
        raise RuntimeError('App executable is absent')
    require_arm64(app / 'Contents/MacOS' / executable, executable=True)
    return info


def sign_bundle(app):
    """Sign code inside-out, then seal resources. Runs on the unsandboxed Mac host."""
    for path in macho_files(app):
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', str(path)], check=True)
    nested = [p for p in app.rglob('*') if p.is_dir() and not p.is_symlink()
              and p.suffix in ('.app', '.framework', '.xpc')]
    for path in sorted(nested, key=lambda p: len(p.parts), reverse=True):
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', str(path)], check=True)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', str(app)], check=True)
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(app)], check=True)


class ProductPipeline:
    def __init__(self, beside):
        # A globals mapping also works for importlib-loaded test modules.
        self._namespace = beside

    @property
    def b(self):
        if isinstance(self._namespace, dict):
            from types import SimpleNamespace
            return SimpleNamespace(**self._namespace)
        return self._namespace

    @property
    def pin(self):
        pin = json.loads((self.b.ROOT / 'build/product-lock.json').read_text())
        if pin.get('signing') != 'ad-hoc-local-development' or pin.get('name') != 'Beside':
            raise RuntimeError('Unsupported product/signing policy')
        return pin

    @property
    def work(self):
        return self.b.LOCAL / 'beside-build'

    @property
    def source(self):
        return self.work / 'source'

    @property
    def obj(self):
        return self.work / 'obj'

    @property
    def app(self):
        return self.b.LOCAL / 'dist/Beside.app'

    def overlay_inputs(self):
        b = self.b
        # Hash the same browser payload that patch_source copies and packages.
        names = ('build/product-lock.json', 'build/product_overlay.py',
                 *('browser/' + name for name in product_overlay.BROWSER_FILES), 'src/panel/theme.css')
        return {'files': {name: sha(b.ROOT / name) for name in names},
                'sourceReceipt': sha(b.SOURCE.with_name(b.SOURCE.name + '.verify.json')),
                'sourceRevision': b.FIREFOX['hgRevision'], 'icon': sha(b.ROOT / self.pin['icon'])}

    def check_overlay(self, verify=False):
        started = time.monotonic()
        print(f'[overlay check begin] utc={datetime.now(timezone.utc).isoformat()} monotonic={started:.6f}', flush=True)
        try:
            record = self.b.read_json(self.work / 'overlay.json')
            if not record or record.get('inputs') != self.overlay_inputs():
                return False, '현재 Firefox 원본·Beside 모듈·브랜딩으로 overlay 준비 필요'
            if not check_tree(self.source, record.get('entries'), verify):
                return False, 'Beside 수정본 소스가 overlay 완료 기록과 다름'
            return True, '원본과 분리된 Beside 수정본·브랜딩 파일 일치'
        finally:
            ended = time.monotonic()
            print(f'[overlay check end] utc={datetime.now(timezone.utc).isoformat()} monotonic={ended:.6f} elapsed={ended-started:.6f}', flush=True)

    def build_inputs(self):
        return {'firefox': self.b.firefox_build_inputs(), 'overlay': sha(self.work / 'overlay.json'),
                'overlayInputs': self.overlay_inputs(),
                'config': {name: sha(self.b.CONFIG / name) for name in ('mozconfig.beside', 'run-product.sh')},
                'orchestrator': sha(self.b.ROOT / 'build/product_pipeline.py')}

    def staged_app(self):
        # dist/bin also contains the GPU/media/content helper apps. Only the
        # stage-package destination is distributable, not those build outputs.
        app = self.obj / 'dist/beside/Beside.app'
        return app if app.is_dir() else None

    def validate_configure(self):
        """Check product/checker configuration only, without executing config.status."""
        import ast
        # Pinned clang_plugin.configure uses the Linux HOST library name in
        # /work/obj, not the macOS target suffix. configure.py sanitizes True to
        # '1' and flag sequences to a list; accept only that generated form.
        plugin = '/work/obj/build/clang-plugin/libclang-plugin.so'
        expected = {'MOZ_APP_BASENAME': 'Beside', 'MOZ_APP_DISPLAYNAME': 'Beside',
                    'MOZ_MACBUNDLE_ID': self.pin['bundleId'], 'MOZ_APP_ID': self.pin['applicationId'],
                    'ENABLE_CLANG_PLUGIN': '1', 'CLANG_PLUGIN': plugin,
                    'CLANG_PLUGIN_FLAGS': ['-Xclang', '-load', '-Xclang', plugin,
                                           '-Xclang', '-add-plugin', '-Xclang', 'moz-check'],
                    'LLVM_CONFIG': '/work/toolchains/clang/bin/llvm-config',
                    'HOST_DLL_PREFIX': 'lib', 'HOST_DLL_SUFFIX': '.so'}
        try:
            tree = ast.parse((self.obj / 'config.status').read_text())
            assignments = [node for node in tree.body if isinstance(node, ast.Assign)
                           and any(isinstance(t, ast.Name) and t.id == 'substs' for t in node.targets)]
            if (len(assignments) != 1 or len(assignments[0].targets) != 1
                    or not isinstance(assignments[0].value, ast.Dict)):
                raise ValueError('Expected one substs dictionary')
            values, keys = {}, set()
            for key, value in zip(assignments[0].value.keys, assignments[0].value.values):
                if not isinstance(key, ast.Constant) or not isinstance(key.value, str) or key.value in keys:
                    raise ValueError('Expected distinct literal substitution keys')
                keys.add(key.value)
                if key.value in expected:
                    values[key.value] = ast.literal_eval(value)
            # Unrelated enum constructor expressions (e.g. Kernel('Linux')) are
            # deliberately not evaluated. This is not a config.status evaluator.
        except (OSError, SyntaxError, ValueError, TypeError) as error:
            raise RuntimeError('Beside product/checker config.status literals are invalid') from error
        if values != expected:
            raise RuntimeError('Configured Beside product/moz-check settings do not match the pinned build')

    def check_preflight(self, verify=False):
        record = self.b.read_json(self.work / 'beside-check.json')
        if not record or record.get('inputs') != self.build_inputs():
            return False, 'Beside 수정본 configure·ARM 교차 링크 검사 필요'
        outputs = record.get('outputs', {})
        if set(outputs) != {'c-macos', 'cpp-macos', 'rust-macos', 'report.json', 'config.status'}:
            return False, 'Beside 사전 검사 결과 목록 불일치'
        for name, digest in outputs.items():
            path = self.obj / ('config.status' if name == 'config.status' else 'arm64-check/' + name)
            if not path.is_file() or sha(path) != digest:
                return False, 'Beside 사전 검사 결과 변경됨'
        try:
            self.validate_configure()
        except RuntimeError:
            return False, 'Beside 제품·moz-check checker 구성 불일치'
        return True, 'Beside configure·checker 구성·ARM 도구·Mac 링크 확인 (수정 C++ checker 판정은 빌드에서 확인)'

    def check_build(self, verify=False):
        record, app = self.b.read_json(self.work / 'beside-build.json'), self.staged_app()
        if not record or record.get('inputs') != self.build_inputs() or not app:
            return False, 'Beside 수정본 컴파일·stage-package 완료 기록 없음'
        validate_bundle(app, self.pin)
        if record.get('app') != str(app.relative_to(self.obj)) or not check_tree(app, record.get('entries'), verify):
            return False, 'Beside 컴파일 결과가 완료 기록과 다름'
        return True, '현재 Beside 수정본으로 만든 .app 묶음 일치'

    def build_commands(self, jobs, recheck=False, preflight=False):
        b = self.b
        command = ['docker', 'run', *b.HARDENED, '--name', 'beside-product-check' if preflight else 'beside-product-build',
                   *b.PLATFORM, *b.OFFLINE, *b.tmpfs('1g'), '--env', f'BESIDE_JOBS={jobs}',
                   '--env', 'BESIDE_SOURCE=/work/source',
                   '--env', f'SDKROOT=/sdk/{b.SDK["name"]}',
                   *b.mount(b.CONFIG, '/config', True), *b.mount(self.source, '/work/source', True),
                   *b.mount(b.WORK / 'toolchains-arm64', '/work/toolchains', True),
                   *b.mount(self.obj, '/work/obj'), *b.mount(self.work / 'build-home', '/work/build-home'),
                   *b.mount(self.work / 'mozbuild-state', '/work/mozbuild-state'),
                   *b.mount(self.work / 'logs', '/work/logs'),
                   *b.mount(b.WORK / 'sdk' / b.SDK['name'], '/sdk/' + b.SDK['name'], True),
                   b.builder_reference(), 'bash', '/config/run-product.sh']
        if preflight:
            command.append('--check')
        return [command]

    def host_commands(self, stage):
        return [[sys.executable, str(self.b.ROOT / 'build/product_pipeline.py'), stage]]

    def run_build(self, jobs, preflight=False):
        import shlex
        for directory in ('obj', 'build-home', 'mozbuild-state', 'logs'):
            (self.work / directory).mkdir(parents=True, exist_ok=True)
        stage = 'beside-check' if preflight else 'beside-build'
        logs = [stage + '.log'] if preflight else ['beside-build.log', 'beside-stage.log']
        inputs = self.build_inputs()
        while True:
            for name in logs:
                preserve(self.work / 'logs' / name)
            command = self.build_commands(jobs, preflight=preflight)[0]
            print('$ ' + shlex.join(command), flush=True)
            result = subprocess.run(command, cwd=self.b.ROOT)
            if result.returncode == 0:
                break
            if preflight or jobs == 1 or not self.b.killed_for_memory(self.work / 'logs/beside-build.log'):
                raise subprocess.CalledProcessError(result.returncode, command)
            jobs = max(1, jobs // 2)
            print(f'! 컴파일러 SIGKILL 감지: 병렬 {jobs}로 Beside 빌드 재시도', flush=True)
        if self.build_inputs() != inputs:
            raise RuntimeError('Beside build inputs changed during execution')
        if preflight:
            self.validate_configure()
            outputs = {name: sha(self.obj / 'arm64-check' / name)
                       for name in ('c-macos', 'cpp-macos', 'rust-macos', 'report.json')}
            outputs['config.status'] = sha(self.obj / 'config.status')
            write_json(self.work / (stage + '.json'), {'inputs': inputs, 'outputs': outputs})
        else:
            app = self.staged_app()
            if not app:
                raise RuntimeError('Beside stage-package must produce exactly one app')
            validate_bundle(app, self.pin)
            write_json(self.work / (stage + '.json'), {'inputs': inputs, 'app': str(app.relative_to(self.obj)),
                                                     'entries': tree_entries(app)})

    def app_inputs(self):
        b = self.b
        return {'build': sha(self.work / 'beside-build.json'), 'buildInputs': self.build_inputs(),
                'files': {name: sha(b.ROOT / name) for name in (
                    'build/product-lock.json', 'build/product_pipeline.py', 'runtime-lock.json',
                    'build/distribution.py', 'build/distribution-lock.json', 'reviewed-packages.json',
                    'package.json', 'pnpm-lock.yaml', 'DEPENDENCY_ADAPTATIONS.md')},
                'service': fingerprint(tree_entries(b.ROOT / 'src')),
                'cli': fingerprint(tree_entries(b.ROOT / 'cli')),
                'dependencyReceipt': sha(b.LOCAL / 'dependency-preparation.json'),
                'node': sha(b.LOCAL / 'runtime/node/bin/node'),
                'runtimeReceipt': sha(b.LOCAL / 'runtime-preparation.json'),
                'runtimeInputs': b.runtime_inputs(b.ROOT, b.RUNTIME),
                'helperReceipt': sha(b.LOCAL / 'runtime/beside-credential-vault.build.json'),
                'helperInputs': b.vault_inputs(b.ROOT),
                'helper': sha(b.LOCAL / 'runtime/beside-credential-vault')}

    def check_app(self, verify=False):
        record = self.b.read_json(self.work / 'app.json')
        if not record or record.get('inputs') != self.app_inputs() or not self.app.is_dir():
            return False, '현재 수정본·서비스·Node·helper로 Beside.app 조립 필요'
        validate_bundle(self.app, self.pin)
        if record.get('signing') != self.pin['signing'] or not check_tree(self.app, record.get('entries'), verify):
            return False, '서명된 Beside.app 파일이 완료 기록과 다름'
        return True, 'Beside.app 조립·로컬 ad-hoc 서명 완료 (공증/배포 서명 아님)'

    def assemble(self):
        b = self.b
        for name in ('overlay', 'beside-build', 'deps', 'runtime', 'vault-helper'):
            # The copied executable payload gets a content check. The unchanged
            # source tree is not re-hashed just to assemble a new service version.
            if not b.evaluate(name, name != 'overlay')[0]:
                raise RuntimeError(f'App assembly requires a verified {name} stage')
        inputs = self.app_inputs()
        origin = self.staged_app()
        validate_bundle(origin, self.pin)
        destination = self.app.parent
        destination.mkdir(parents=True, exist_ok=True)
        staging = destination / ('.staging-app-' + uuid4().hex)
        staging.mkdir()
        app = staging / 'Beside.app'
        shutil.copytree(origin, app, symlinks=True, copy_function=copy_file)
        resources = app / 'Contents/Resources'
        payload = resources / 'beside'
        payload.mkdir()
        rules = policy(b.ROOT)
        copy_service(b.ROOT, payload / 'src', rules)
        copy_cli(b.ROOT, payload / 'cli', rules)
        copy_dependencies(b.ROOT / 'node_modules', payload / 'node_modules', rules)
        for name in ('package.json', 'pnpm-lock.yaml', 'DEPENDENCY_ADAPTATIONS.md'):
            copy_file(b.ROOT / name, payload / name)
        write_json(payload / 'runtime-lock.json', packaged_runtime_lock(b.RUNTIME))
        write_build_info(payload, inputs, b.RUNTIME, dependency_inventory(b.ROOT), rules['releaseVersion'])
        runtime = payload / 'runtime'
        (runtime / 'node/bin').mkdir(parents=True)
        copy_file(b.LOCAL / 'runtime/node/bin/node', runtime / 'node/bin/node')
        if sha(runtime / 'node/bin/node') != b.RUNTIME['node']['executableSha256']:
            raise RuntimeError('Copied Node differs from the reviewed runtime before signing')
        copy_file(b.LOCAL / 'runtime/beside-credential-vault', runtime / 'beside-credential-vault')
        (runtime / 'beside-credential-vault').chmod(0o755)
        archive = b.LOCAL / 'inputs/runtime' / b.RUNTIME['node']['archiveUrl'].rsplit('/', 1)[1]
        if sha(archive) != b.RUNTIME['node']['archiveSha256']:
            raise RuntimeError('Node distribution license input differs from its pin')
        with tarfile.open(archive, 'r:gz') as tar:
            name = archive.name.removesuffix('.tar.gz') + '/LICENSE'
            info = tar.getmember(name)
            if not info.isfile() or info.size > 4 * 1024**2:
                raise RuntimeError('Unexpected Node license member')
            (runtime / 'node/LICENSE').write_bytes(tar.extractfile(info).read())
        # Do not let the upstream asset catalog override the approved .icns on macOS.
        info = validate_bundle(app, self.pin)
        info.pop('CFBundleIconName', None)
        info.pop('MozillaDeveloperRepoPath', None)
        info.pop('MozillaDeveloperObjPath', None)
        info['CFBundleDisplayName'] = 'Beside'
        # Keep Firefox's build number and engine version independent of the Beside release.
        info['CFBundleShortVersionString'] = rules['releaseVersion']
        copy_file(self.source / 'browser/branding/beside/firefox.icns', resources / info['CFBundleIconFile'])
        validate_links(app)
        minimum = (11, 0, 0)
        for binary in macho_files(app):
            require_arm64(binary)
            minimum = max(minimum, minimum_macos(binary))
            validate_library_paths(binary, app)
        info['LSMinimumSystemVersion'] = '.'.join(map(str, minimum))
        (app / 'Contents/Info.plist').write_bytes(plistlib.dumps(info))
        audit_bundle(app, rules, (Path.home(), b.ROOT))
        sign_bundle(app)
        if self.app_inputs() != inputs:
            raise RuntimeError('App inputs changed during assembly')
        entries = tree_entries(app)
        preserve(self.work / 'app.json')
        preserve(self.app)
        app.rename(self.app)
        write_json(self.work / 'app.json', {'inputs': inputs, 'entries': entries,
                                           'signing': self.pin['signing'], 'hostTrustCheck': 'unsandboxed-macOS'})

    def distribution_inputs(self):
        return {'appReceipt': sha(self.work / 'app.json'),
                'audit': sha(self.b.ROOT / 'build/distribution.py'),
                'policy': sha(self.b.ROOT / 'build/distribution-lock.json')}

    def check_distribution(self, verify=False):
        if not self.check_app(verify)[0]:
            return False, '배포 검사의 앱이 현재 입력·파일 기록과 다름'
        record = self.b.read_json(self.work / 'verify-distribution.json')
        required = ('privatePathsAbsent', 'credentialPatternsAbsent', 'portableLinks', 'metadataExcluded',
                    'extendedAttributesChecked', 'nodeRuntime', 'signatureVerified', 'cliLauncher')
        if not record or record.get('inputs') != self.distribution_inputs():
            return False, '완성 앱의 경로·자격증명·메타데이터·내장 Node 검사 필요'
        if not all(record.get('checks', {}).get(key) is True for key in required):
            return False, '배포 검사 항목 미완료'
        return True, '완성 앱의 개인 경로·자격증명 패턴·메타데이터·내장 Node 검사 통과'

    def verification_inputs(self):
        b = self.b
        return {'appReceipt': sha(self.work / 'app.json'), 'appInputs': self.app_inputs(),
                'distributionReceipt': sha(self.work / 'verify-distribution.json'),
                'verifier': sha(b.ROOT / 'build/verify_app.py'),
                'cliVerifier': sha(b.ROOT / 'build/verify_cli.py'),
                'client': sha(b.ROOT / 'browser/marionette_client.py'),
                'panelProbe': sha(b.ROOT / 'browser/check-app-panel.js')}

    def check_verification(self, verify=False):
        if not self.check_distribution(verify)[0]:
            return False, '실행 검증의 대상 Beside.app이 현재 입력·파일 기록과 다름'
        record = self.b.read_json(self.work / 'verify-app.json')
        required = ('launchServices', 'serviceReady', 'panelReady', 'tokenRemovedFromURL',
                    'unprivilegedPanel', 'pageRead', 'pageReadExclusions', 'gracefulQuit', 'noRemainingProcesses', 'noRemainingListeners',
                    *CLI_CHECKS, *CLI_APP_CHECKS)
        if not record or record.get('inputs') != self.verification_inputs():
            return False, '현재 Beside.app의 실행·패널·CLI·종료 검증 필요'
        if not all(record.get('checks', {}).get(key) is True for key in required):
            return False, '앱 실행 검증 항목 미완료'
        return True, 'LaunchServices 실행·실제 패널 연결·내장 CLI·정상 종료 확인 (계정/추론·시각 검수 별도)'


def main():
    import beside
    pipeline = ProductPipeline(beside)
    action = sys.argv[1] if len(sys.argv) == 2 else ''
    if action == 'overlay':
        if not beside.evaluate('firefox-source', True)[0]:
            raise SystemExit('Verified Firefox source is required')
        from product_overlay import prepare
        prepare(pipeline)
    elif action == 'app':
        pipeline.assemble()
    elif action == 'verify-app':
        from verify_app import verify
        verify(pipeline)
    elif action == 'verify-distribution':
        from distribution import verify
        verify(pipeline)
    elif action == 'install':
        from install_app import install
        install(pipeline)
    else:
        raise SystemExit('Use beside.py run overlay/app/verify-distribution/verify-app/install')


if __name__ == '__main__':
    main()
