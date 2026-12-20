#!/usr/bin/env python3
"""Beside 준비·빌드의 단일 진입점. 진행 상태는 문서가 아니라 실제 파일로 판단한다.

  python3.12 build/beside.py status [--verify]
  python3.12 build/beside.py run STAGE... [--dry-run] [--jobs N] [--verify] [--force]

Rules kept here: no host package manager, Docker downloads only fetch and hash,
everything that unpacks or runs third-party code is --network=none, no HOME or
credential mounts, no permanent deletion, never reads key files such as .env_api.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import platform
import shlex
import subprocess
import sys
import time
from artifacts import (builder_inputs, check_tree, dependency_inputs,
                       runtime_inputs, sha, tree_entries, vault_inputs, write_json)
from product_pipeline import ProductPipeline
from verify_app import check_headless
from install_app import check_installation
from dmg import check_dmg

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / '.local'
CONFIG = ROOT / 'build/firefox'
WORK = LOCAL / 'firefox-build'
LOCK = json.loads((CONFIG / 'build-lock.json').read_text())
RUNTIME = json.loads((ROOT / 'runtime-lock.json').read_text())
TOOLCHAINS = json.loads((CONFIG / 'toolchains.lock.json').read_text())
FIREFOX, IMAGES, SDK, RUST = LOCK['firefox'], LOCK['images'], LOCK['macosSdk'], LOCK['rust']
PLATFORM = ['--platform', IMAGES['platform']]
SOURCE = WORK / 'source' / f"firefox-{FIREFOX['version']}"
OBJ = WORK / 'obj'
HARDENED = ['--rm', '--pull=never', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges']
OFFLINE = ['--network=none']
KEEP_LIMIT = 5 * 1024**3
# Peak per compile job without LTO: an earlier -j2 build peaked near 5.3GiB. One GiB stays for the VM.
JOB_MEMORY = 5 * 1024**3 // 2
RESERVED_MEMORY = 1024**3
# A compiler killed for memory makes mach fail normally, so these log lines are the evidence.
MEMORY_KILL_MARKERS = ('SIGKILL', 'signal: 9', 'unable to execute command: Killed')


def mount(source, target, readonly=False):
    return ['--mount', f'type=bind,src={source},dst={target}' + (',readonly' if readonly else '')]


def tmpfs(size):
    return ['--tmpfs', f'/tmp:rw,nosuid,nodev,size={size}']


def read_json(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def docker_resources():
    try:
        info = subprocess.run(['docker', 'info', '--format', '{{.Architecture}} {{.NCPU}} {{.MemTotal}}'],
                              capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if info.returncode != 0:
        return None
    arch, cpus, memory = info.stdout.split()
    return arch, int(cpus), int(memory)


def default_jobs(resources=None):
    resources = resources or docker_resources()
    if not resources:
        return 2
    _, cpus, memory = resources
    return max(1, min(cpus, (memory - RESERVED_MEMORY) // JOB_MEMORY))


def docker_image(reference):
    try:
        result = subprocess.run(['docker', 'image', 'inspect', reference, '--format', '{{.Id}} {{.Architecture}}'],
                                capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout.strip() if result.returncode == 0 else None


def preparation_images():
    return tuple(dict.fromkeys((IMAGES['prepare'], RUNTIME['checksOnly']['dockerImage'])))


def check_images(verify=False):
    missing = [image for image in preparation_images() if not docker_image(image)]
    return (not missing, 'Pinned preparation images available' if not missing else 'Run images to fetch pinned Docker images')


def image_download_commands(jobs, recheck=False):
    return [['docker', 'pull', image] for image in preparation_images() if not docker_image(image)]


# Each check returns (done, detail). A check only reads files; --verify re-hashes large inputs.

def check_deps(verify):
    record = read_json(LOCAL / 'dependency-preparation.json')
    if not record or not (ROOT / 'node_modules/.pnpm').is_dir():
        return False, 'node_modules 준비 기록 없음'
    if (sha(ROOT / RUNTIME['javascript']['lockfile']) != RUNTIME['javascript']['sha256']
            or record.get('lockSha256') != RUNTIME['javascript']['sha256']):
        return False, '준비된 node_modules가 현재 pnpm-lock과 다름'
    if record.get('inputs') != dependency_inputs(ROOT, RUNTIME):
        return False, '의존성 준비 입력·도구 검증 기록 갱신 필요 (run deps)'
    if not check_tree(ROOT / 'node_modules', record.get('entries'), verify):
        return False, '설치 파일·링크가 준비 기록과 다름 (run deps)'
    return True, f"패키지 {record['packages']}개, 원본 파일 {record['originalFilesVerified']}개 일치 기록"


def check_runtime(verify):
    record = read_json(LOCAL / 'runtime-preparation.json')
    if not record or record.get('inputs') != runtime_inputs(ROOT, RUNTIME):
        return False, 'Runtime preparation recipe/pins changed or receipt missing (run runtime)'
    node = LOCAL / 'runtime/node/bin/node'
    if not node.is_file():
        return False, 'Mac Node 없음'
    if node.is_symlink():
        return False, 'Node must be checkout-local (run runtime)'
    if sha(node) != RUNTIME['node']['executableSha256']:
        return False, 'Mac Node hash differs from runtime-lock'
    archive = LOCAL / 'inputs/runtime' / RUNTIME['node']['archiveUrl'].rsplit('/', 1)[1]
    if not archive.is_file() or sha(archive) != RUNTIME['node']['archiveSha256']:
        return False, 'Pinned Node archive/license missing (run runtime)'
    return True, f"Node {RUNTIME['node']['version']}"


def check_vault(verify):
    helper = LOCAL / 'runtime/beside-credential-vault'
    record = read_json(helper.with_suffix('.build.json'))
    if not helper.is_file() or not record:
        return False, 'Keychain helper 소스·결과 해시 기록 없음 (run vault-helper)'
    if record.get('inputs') != vault_inputs(ROOT) or sha(helper) != record.get('outputSha256'):
        return False, 'Keychain helper 소스·빌드 절차 또는 실행 파일이 바뀜'
    return True, '현재 소스·빌드 절차와 helper 해시 일치'


def check_source(verify):
    record = read_json(WORK / 'source' / f'{SOURCE.name}.verify.json')
    if not record or not record.get('signatureVerified'):
        return False, '서명·해시 검증 기록 없음 (verify_source.py 미실행)'
    if any(record.get(key) != FIREFOX[key] for key in ('version', 'sourceSha512', 'signingFingerprint', 'hgRevision')):
        return False, 'Firefox 검증 기록이 현재 lock과 다름'
    if FIREFOX['hgRevision'] not in (SOURCE / 'sourcestamp.txt').read_text():
        return False, '압축 해제된 소스의 revision이 다름'
    if verify and sha(WORK / 'input' / FIREFOX['sourceArchive'], 'sha512') != FIREFOX['sourceSha512']:
        return False, '소스 압축 파일 해시 불일치'
    return True, f"Firefox {FIREFOX['version']} 서명·해시·revision 확인"


def check_image(verify):
    record = read_json(WORK / 'builder-image.json')
    if not record or record.get('inputs') != builder_inputs(CONFIG):
        return False, '빌더 Dockerfile·패키지 lock 검증 기록 갱신 필요 (run builder-image)'
    # A stale Docker tag must not invalidate the exact image already bound to
    # this recipe. Commands also use this immutable image ID, never a new tag.
    found = docker_image(record.get('imageId', ''))
    if not found or found != record.get('imageId', '') + ' ' + IMAGES['architecture']:
        return False, '빌더 이미지 ID·아키텍처가 완료 기록과 다름'
    return True, found


def builder_reference():
    record = read_json(WORK / 'builder-image.json')
    return record['imageId'] if record else IMAGES['builder']


def toolchain_names():
    return [record['tree'] for record in TOOLCHAINS]


def toolchain_archive(pin):
    # Same as unpack_toolchains.archive_name: artifact names repeat across host CPUs.
    return f"{pin['tree']}-{pin['sha256'][:16]}.tar.zst"


def toolchain_ready(pin, verify=False):
    archive = WORK / 'input/toolchains' / toolchain_archive(pin)
    target = WORK / 'toolchains-arm64' / pin['tree']
    record = read_json(target.with_name(target.name + '.verify.json'))
    expected = {'archiveSha256': pin['sha256'], 'extractorSha256': sha(CONFIG / 'unpack_toolchains.py'),
                'integrityCodeSha256': sha(CONFIG.parent / 'artifacts.py')}
    if not record or record.get('inputs') != expected or not archive.is_file() or not target.is_dir():
        return False
    if verify and sha(archive) != pin['sha256']:
        return False
    return check_tree(target, record.get('entries'), verify)


def rust_archives():
    return [WORK / 'input/rust' / component['url'].rsplit('/', 1)[1] for component in RUST['components']]


def rust_inputs():
    # Same record as install_rust.rust_inputs; a change in the pin or installer means reinstall.
    return {'components': {path.name: c['sha256'] for path, c in zip(rust_archives(), RUST['components'])},
            'release': RUST,
            'manifestSha256': RUST['manifestSha256'],
            'installerSha256': sha(CONFIG / 'install_rust.py'),
            'extractorSha256': sha(CONFIG / 'unpack_toolchains.py'),
            'integrityCodeSha256': sha(CONFIG.parent / 'artifacts.py')}


def rust_ready(verify=False):
    target = WORK / 'toolchains-arm64/rustc'
    record = read_json(WORK / 'toolchains-arm64/rustc.verify.json')
    if (not record or record.get('inputs') != rust_inputs() or not target.is_dir()
            or not all(path.is_file() for path in rust_archives())):
        return False
    if verify and any(sha(path) != c['sha256'] for path, c in zip(rust_archives(), RUST['components'])):
        return False
    return check_tree(target, record.get('entries'), verify)


def check_toolchains(verify):
    missing = [p['tree'] for p in TOOLCHAINS if not toolchain_ready(p, verify)]
    if not rust_ready(verify):
        missing.append('rustc')
    return ((False, '완료 기록·파일 재검증 필요: ' + ', '.join(missing)) if missing
            else (True, f"Mozilla CI 도구 {len(TOOLCHAINS)}개 + Rust {RUST['version']} 완료 기록·파일 일치"))


def check_sdk(verify):
    record = read_json(WORK / 'sdk' / (SDK['name'] + '.json'))
    settings = read_json(WORK / 'sdk' / SDK['name'] / 'SDKSettings.json')
    if not record or not settings or settings.get('Version') != SDK['version']:
        return False, f"{SDK['name']} 없음 (Apple 공식 pkg + SHA-512, Firefox 소스의 macos-sdk.yml 기준)"
    if record.get('sha512') != SDK['sha512'] or not record.get('packageContentsVerified') or not record.get('entries'):
        return False, 'SDK 원본 파일·링크 대조 필요 (run sdk)'
    if verify:
        if sha(WORK / 'input/sdk' / SDK['package'], 'sha512') != SDK['sha512']:
            return False, 'SDK 원본 pkg 해시 불일치'
        root = WORK / 'sdk' / SDK['name']
        if {str(p.relative_to(root)) for p in root.rglob('*')} != set(record['entries']):
            return False, 'SDK 파일 목록 불일치'
        for relative, expected in record['entries'].items():
            path = root / relative
            if 'link' in expected:
                matches = path.is_symlink() and os.readlink(path) == expected['link']
            elif 'directory' in expected:
                matches = not path.is_symlink() and path.is_dir()
            else:
                matches = not path.is_symlink() and path.is_file() and sha(path) == expected['sha256']
            if not matches:
                return False, 'SDK 원본 대조 불일치: ' + relative
    return True, f"{SDK['name']} 준비됨"


def staged_app():
    apps = sorted((OBJ / 'dist/firefox').glob('*.app'))
    return apps[0] if len(apps) == 1 else None


def check_firefox_check(verify):
    record = read_json(WORK / 'firefox-check.json')
    if not record or record.get('inputs') != firefox_build_inputs():
        return False, '현재 입력으로 ARM 도구·교차 링크·Firefox configure 검사 필요'
    outputs = record.get('outputs', {})
    if set(outputs) != {'c-macos', 'cpp-macos', 'rust-macos', 'report.json'}:
        return False, 'ARM 사전 검사 결과 목록 불일치'
    for name, digest in outputs.items():
        path = OBJ / 'arm64-check' / name
        if not path.is_file() or sha(path) != digest:
            return False, 'ARM 사전 검사 결과 파일 불일치'
    return True, 'ARM 도구 실행·macOS ARM C/C++/Rust 링크·Firefox configure 통과'


def check_firefox_build(verify):
    app = staged_app()
    record = read_json(WORK / 'firefox-build.json')
    if record and record.get('inputs') == firefox_build_inputs() and app and record.get('app') == app.name:
        if check_tree(app, record.get('entries'), verify):
            return True, f'현재 입력으로 만든 {app.relative_to(WORK)} 파일 목록 일치'
        return False, f'{app.name} 내용이 완료 기록과 다름'
    if app:
        return False, '앱 묶음은 있으나 현재 입력에 대응하는 빌드 완료 기록 없음'
    if (OBJ / 'dist/bin').is_dir():
        return False, '컴파일 결과는 있으나 앱 묶음(stage-package) 미완료'
    return False, f"성공한 빌드 없음. 마지막 로그: {WORK / 'logs/firefox-build.log'}"


# --- commands -----------------------------------------------------------------

def host_python(script):
    return [[sys.executable, str(ROOT / script)]]


def source_commands(jobs, recheck=False):
    download = ['docker', 'run', *HARDENED, *mount(CONFIG, '/config', True), *mount(WORK / 'input', '/output'),
                IMAGES['prepare'], 'python', '/config/fetch_source.py']
    verify = ['docker', 'run', *HARDENED, *OFFLINE, *tmpfs('64m'), *mount(CONFIG, '/config', True),
              *mount(WORK / 'input', '/input', True), *mount(WORK / 'source', '/source'),
              IMAGES['prepare'], 'python', '/config/verify_source.py']
    return [download, verify]


def image_commands(jobs, recheck=False):
    return [['docker', 'run', *HARDENED, *mount(CONFIG, '/config', True),
             *mount(WORK / 'input/builder', '/output'), IMAGES['prepare'],
             'python', '/config/fetch_builder_packages.py'],
            *host_python('build/firefox/build_builder.py')]


def toolchain_commands(jobs, recheck=False):
    download = ['docker', 'run', *HARDENED, *mount(CONFIG, '/config', True), *mount(WORK / 'input', '/output'),
                IMAGES['prepare'], 'python', '/config/fetch_toolchains.py']
    # The quick check picks missing or interrupted trees. On --force/--verify every tree goes to the
    # extractor, which re-hashes it, reuses an intact one and stages a replacement for the rest.
    rust_download = [*download[:-1], '/config/fetch_rust.py']
    missing = toolchain_names() if recheck else [p['tree'] for p in TOOLCHAINS if not toolchain_ready(p)]
    commands = [download, rust_download]
    if missing:
        commands.append(['docker', 'run', *HARDENED, *PLATFORM, *OFFLINE,
                         *mount(CONFIG, '/config', True), *mount(CONFIG.parent, '/build', True),
                         *mount(WORK / 'input/toolchains', '/input', True),
                         *mount(WORK / 'toolchains-arm64', '/toolchains'),
                         builder_reference(), 'python', '/build/firefox/unpack_toolchains.py', *missing])
    if recheck or not rust_ready():
        # The signing key comes from the verified source, hence the read-only source mount.
        commands.append(['docker', 'run', *HARDENED, *PLATFORM, *OFFLINE, *tmpfs('64m'),
                         *mount(CONFIG, '/config', True), *mount(CONFIG.parent, '/build', True),
                         *mount(WORK / 'input/rust', '/input', True), *mount(WORK / 'source', '/source', True),
                         *mount(WORK / 'toolchains-arm64', '/toolchains'),
                         builder_reference(), 'python', '/build/firefox/install_rust.py'])
    return commands


def sdk_commands(jobs, recheck=False):
    download = ['docker', 'run', *HARDENED, *mount(CONFIG, '/config', True), *mount(WORK / 'input', '/output'),
                IMAGES['prepare'], 'python', '/config/fetch_sdk.py']
    unpack = ['docker', 'run', *HARDENED, *OFFLINE, *tmpfs('1g'), *mount(CONFIG, '/config', True),
              *mount(WORK / 'input', '/input', True), *mount(WORK / 'source', '/source', True),
              *mount(WORK / 'sdk', '/sdk-out'), IMAGES['prepare'], 'python', '/config/unpack_sdk.py']
    verify = [*unpack[:-1], '/config/verify_sdk.py']
    return [download, unpack, verify]


def build_commands(jobs, recheck=False):
    return [['docker', 'run', *HARDENED, '--name', 'beside-firefox-build', *PLATFORM, *OFFLINE,
             *tmpfs('1g'), '--env', f'BESIDE_JOBS={jobs}',
             '--env', f'BESIDE_SOURCE=/work/source/{SOURCE.name}',
             '--env', f'SDKROOT=/sdk/{SDK["name"]}',
             *mount(CONFIG, '/config', True), *mount(WORK / 'source', '/work/source', True),
             *mount(WORK / 'toolchains-arm64', '/work/toolchains', True),
             *mount(OBJ, '/work/obj'),
             *mount(WORK / 'build-home-arm64', '/work/build-home'),
             *mount(WORK / 'mozbuild-state-arm64', '/work/mozbuild-state'),
             *mount(WORK / 'logs', '/work/logs'),
             *mount(WORK / 'sdk' / SDK['name'], '/sdk/' + SDK['name'], True),
             builder_reference(), 'bash', '/config/run-build.sh']]


def killed_for_memory(log):
    try:
        tail = log.read_text(errors='replace')[-200_000:]
    except OSError:
        return False
    return any(marker in tail for marker in MEMORY_KILL_MARKERS)


def build_with_memory_fallback(jobs):
    """Rerun with half the jobs after a compiler was killed for memory; the objdir keeps finished work."""
    while True:
        command = build_commands(jobs)[0]
        print('$ ' + shlex.join(command), flush=True)
        result = subprocess.run(command, cwd=ROOT)
        if result.returncode == 0:
            return
        if jobs == 1 or not killed_for_memory(WORK / 'logs/firefox-build.log'):
            raise subprocess.CalledProcessError(result.returncode, command)
        jobs = max(1, jobs // 2)
        print(f'! 메모리 부족으로 컴파일러가 강제 종료됨. 병렬 {jobs}로 이어서 빌드 (중간 결과 유지)', flush=True)
        preserve_build_logs()


def preflight_commands(jobs, recheck=False):
    command = build_commands(jobs, recheck)[0]
    command[command.index('--name') + 1] = 'beside-firefox-check'
    return [[*command, '--check']]


def firefox_build_inputs():
    return {
        'config': {name: sha(CONFIG / name) for name in (
            'build-lock.json', 'toolchains.lock.json', 'mozconfig', 'run-build.sh', 'check-build.py')},
        'receipts': {str(path.relative_to(WORK)): sha(path) for path in (
            WORK / 'builder-image.json', WORK / 'source' / f'{SOURCE.name}.verify.json',
            WORK / 'sdk' / (SDK['name'] + '.json'),
            *(WORK / 'toolchains-arm64' / (name + '.verify.json') for name in [*toolchain_names(), 'rustc']))},
    }


def preserve_build_logs(names=('firefox-build.log', 'firefox-stage.log')):
    # Keep earlier failure evidence; tee in run-build.sh would overwrite it.
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    for name in names:
        log = WORK / 'logs' / name
        if log.exists():
            log.rename(log.with_name(f'{log.stem}-{stamp}.log'))


def preserved_results():
    """Earlier or interrupted results kept instead of deleted, plus per-launch Firefox profiles. Downloaded inputs, current results and logs are not listed."""
    current = (read_json(LOCAL / 'dependency-preparation.json') or {}).get('stage')
    runs = [path for path in (LOCAL / 'dependency-runs').glob('*')
            if not current or path.resolve() != Path(current).resolve()]
    return [*(WORK / 'toolchains-arm64').glob('.previous-*'), *(WORK / 'toolchains-arm64').glob('.staging-*'),
            *(WORK / 'builder-contexts').glob('*'), *runs, *(LOCAL / 'previous-dependencies').glob('*'),
            *(LOCAL / 'runtime').glob('.previous-*'), *(LOCAL / 'test-build-integrity').glob('*'),
            *(LOCAL / 'profiles').glob('*'),
            *(LOCAL / 'beside-build').glob('.previous-*'), *(LOCAL / 'beside-build').glob('.staging-*'),
            *(LOCAL / 'dist').glob('.previous-*'), *(LOCAL / 'dist').glob('.staging-*'),
            *(LOCAL / 'test-product-pipeline').glob('*')]


def kept_size(path):
    if path.is_symlink() or not path.is_dir():
        return path.lstat().st_size
    return sum((Path(directory) / name).lstat().st_size
               for directory, dirs, files in os.walk(path) for name in dirs + files)


def prune_preserved(limit=KEEP_LIMIT):
    # Never deletes: once the kept copies pass the limit, the oldest move to the macOS Trash.
    kept = sorted((path.lstat().st_mtime, kept_size(path), path) for path in preserved_results())
    total = sum(size for _, size, _ in kept)
    for _, size, path in kept:
        if total <= limit:
            break
        try:
            moved = subprocess.run(['/usr/bin/trash', str(path)], capture_output=True, text=True).returncode == 0
        except OSError:
            moved = False
        if not moved:
            print(f'! 보존본을 휴지통으로 옮기지 못함: {path}. 직접 확인 필요')
            return
        total -= size
        print(f'보존본 {limit / 1024**3:.0f}GB 초과: 휴지통으로 옮김 {path.relative_to(ROOT)} ({size / 1024**3:.1f}GB)')


PRODUCT = ProductPipeline(globals())

# name, description, needs, check, commands
STAGES = [
    ('images', 'Pinned download/compatibility container images (no package execution)', [],
     check_images, image_download_commands),
    ('deps', 'JS 의존성: 고정 아카이브 다운로드 → 네트워크 없는 컨테이너 pnpm → 원본 대조 → node_modules', ['images'],
     check_deps, lambda jobs, recheck=False: host_python('scripts/prepare_dependencies.py')),
    ('runtime', f"Pinned Mac Node {RUNTIME['node']['version']} download/offline extraction", ['images'],
     check_runtime, lambda jobs, recheck=False: host_python('scripts/prepare_runtime.py')),
    ('vault-helper', 'Keychain helper를 기존 Xcode로 컴파일 (자체 코드만)', [],
     check_vault, lambda jobs, recheck=False: host_python('native/build-credential-vault.py')),
    ('firefox-source', 'Firefox 소스 다운로드 → 서명·해시 검증 → 압축 해제', ['images'], check_source, source_commands),
    ('builder-image', 'arm64 빌더: 준비 이미지 + Debian make·unzip·zstd·rsync 해시 확인 → 오프라인 설치', ['images'],
     check_image, image_commands),
    ('toolchains', 'Mozilla CI arm64 도구 6개 + 공식 Rust: 해시·서명 → 오프라인 압축 해제', ['builder-image', 'firefox-source'],
     check_toolchains, toolchain_commands),
    ('sdk', 'macOS SDK 26.5: Apple 공식 pkg → SHA-512 → Mozilla unpack-sdk.py', ['firefox-source'],
     check_sdk, sdk_commands),
    ('firefox-check', 'ARM 도구 실행·Mac ARM 교차 링크·Firefox configure (전체 컴파일 전 검사)',
     ['builder-image', 'firefox-source', 'toolchains', 'sdk'], check_firefox_check, preflight_commands),
    ('firefox-build', 'Firefox macOS arm64 빌드 (arm64 컨테이너, 에뮬레이션 없음) → .app 묶음',
     ['builder-image', 'firefox-source', 'toolchains', 'sdk', 'firefox-check'], check_firefox_build, build_commands),
    ('overlay', '검증 원본과 분리한 Beside 소스·시작 연결·브랜딩', ['firefox-source'],
     PRODUCT.check_overlay, lambda jobs, recheck=False: PRODUCT.host_commands('overlay')),
    ('beside-check', 'Beside 수정본 configure·ARM 도구·Mac 교차 링크 검사',
     ['builder-image', 'overlay', 'toolchains', 'sdk'], PRODUCT.check_preflight,
     lambda jobs, recheck=False: PRODUCT.build_commands(jobs, recheck, preflight=True)),
    ('beside-build', 'Beside 수정본 컴파일 → .app 묶음 (원본 진단 빌드와 별도)',
     ['builder-image', 'overlay', 'toolchains', 'sdk', 'beside-check'], PRODUCT.check_build, PRODUCT.build_commands),
    ('app', 'Beside.app 조립: 수정본 + Mac Node + 서비스 + helper + 로컬 서명',
     ['overlay', 'beside-build', 'deps', 'runtime', 'vault-helper'],
     PRODUCT.check_app, lambda jobs, recheck=False: PRODUCT.host_commands('app')),
    ('verify-distribution', '완성 앱: 개인 경로·자격증명 패턴·메타데이터·내장 Node 검증', ['app'],
     PRODUCT.check_distribution, lambda jobs, recheck=False: PRODUCT.host_commands('verify-distribution')),
    ('verify-app', 'LaunchServices 실행 → 실제 패널 ready → 정상 종료·잔여 listener 0', ['verify-distribution'],
     PRODUCT.check_verification, lambda jobs, recheck=False: PRODUCT.host_commands('verify-app')),
    ('verify-headless', '화면 없는 실제 앱 → 패널·브라우저 조작·캡처 → 정상 종료', ['verify-distribution'],
     lambda verify=False: check_headless(PRODUCT, verify),
     lambda jobs, recheck=False: [[sys.executable, str(ROOT / 'build/verify_app.py'), '--headless']]),
    ('dmg', '공개판 앱·라이선스 → macOS DMG와 SHA256SUMS (게시 제외)',
     ['verify-distribution', 'verify-app', 'verify-headless'],
     lambda verify=False: check_dmg(PRODUCT, verify),
     lambda jobs, recheck=False: [[sys.executable, str(ROOT / 'build/dmg.py')]]),
    ('install', '검증된 앱 보관·교체 → 재실행 → 내장 서비스·설치 파일 확인',
     ['verify-distribution', 'verify-app', 'verify-headless'],
     lambda verify=False: check_installation(PRODUCT, verify),
     lambda jobs, recheck=False: PRODUCT.host_commands('install')),
]
BY_NAME = {stage[0]: stage for stage in STAGES}
PRODUCT_STAGES = [stage[0] for stage in STAGES if stage[0] not in ('firefox-check', 'firefox-build', 'dmg', 'install')]


@contextmanager
def execution_lock():
    LOCAL.mkdir(parents=True, exist_ok=True)
    with (LOCAL / 'build.lock').open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit('Another beside.py run is active in this workspace')
        try:
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def environment_notes():
    resources = docker_resources()
    if not resources:
        return ['Docker 데몬 응답 없음']
    arch, cpus, memory = resources
    jobs = default_jobs(resources)
    notes = [f'Docker {arch}, CPU {cpus}, 메모리 {memory / 1024**3:.1f} GiB → Firefox 빌드 기본 병렬 {jobs}']
    if arch not in ('aarch64', 'arm64'):
        notes.append('Docker가 arm64가 아님: 빌더와 도구는 linux/arm64 전용')
    if jobs < cpus:
        # Docker reports slightly less than the Desktop setting, hence the extra GB.
        full = -(-(cpus * JOB_MEMORY + RESERVED_MEMORY) // 1024**3) + 1
        notes.append(f'병렬은 메모리 2.5GB당 1. Docker Desktop → Settings → Resources → Memory를 '
                     f'{full}GB 이상으로 하면 CPU {cpus}개를 모두 씀 (24GB면 병렬 {default_jobs((arch, cpus, 24 * 1024**3))})')
    for reference in {IMAGES['prepare'], IMAGES['builderBase']}:
        if not docker_image(reference):
            notes.append(f'로컬에 없는 고정 이미지: {reference} (--pull=never라 실패함)')
    return notes


def evaluate(name, verify=False):
    observed = name in ('overlay', 'beside-check', 'beside-build', 'app', 'verify-distribution', 'verify-headless', 'verify-app', 'install')
    started = time.monotonic()
    if observed:
        print(f'[check begin] {name} utc={datetime.now(timezone.utc).isoformat()} monotonic={started:.6f}', flush=True)
    try:
        return BY_NAME[name][3](verify)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        return False, f'확인 실패: {error}'
    finally:
        if observed:
            ended = time.monotonic()
            print(f'[check end] {name} utc={datetime.now(timezone.utc).isoformat()} monotonic={ended:.6f} elapsed={ended-started:.6f}', flush=True)


def status(verify):
    print(f"Beside 빌드 상태 — Firefox {FIREFOX['version']}, SDK {SDK['version']}")
    first_open = None
    for name, description, needs, check, commands in STAGES:
        done, detail = evaluate(name, verify)
        mark = '✓' if done else ('·' if commands is None else '✗')
        print(f'{mark} {name:<14} {description}\n  {"":<14} {detail}')
        if not done and first_open is None and name in PRODUCT_STAGES:
            first_open = name
    for note in environment_notes():
        print('! ' + note)
    kept = sum(kept_size(path) for path in preserved_results())
    print(f'보존본 {kept / 1024**3:.1f}GB / 최대 {KEEP_LIMIT / 1024**3:.0f}GB (넘으면 run이 끝날 때 오래된 것부터 휴지통)')
    if first_open and BY_NAME[first_open][4] is None:
        print(f'다음: {first_open} 단계 구현 필요')
    elif first_open:
        print(f'다음: python3.12 build/beside.py run {first_open} --dry-run')


def run(names, dry_run, jobs=None, verify=False, force=False):
    names = [stage for name in names for stage in (PRODUCT_STAGES if name == 'product' else [name])]
    jobs = default_jobs() if jobs is None else jobs
    if jobs < 1:
        raise SystemExit('--jobs must be positive')
    for name in names:
        if name not in BY_NAME:
            raise SystemExit(f'Unknown stage {name}; choose product or {", ".join(BY_NAME)}')
        _, description, needs, check, commands = BY_NAME[name]
        if commands is None:
            raise SystemExit(f'{name}: not implemented yet')
        # Receipts, file lists and sizes by default; --verify re-hashes file contents.
        blocked = [need for need in needs if not evaluate(need, verify)[0]]
        if blocked and not dry_run:
            raise SystemExit(f'{name}: finish {", ".join(blocked)} first')
        done, detail = evaluate(name, verify)
        if done and not force:
            print(f'== {name}: 이미 완료, 건너뜀 ({detail}). 다시 하려면 --force')
            continue
        print(f'== {name}: {description}' + (f' (병렬 {jobs})' if name == 'firefox-build' else ''))
        if not dry_run:
            for directory in ('input', 'input/builder', 'input/toolchains', 'input/rust', 'source', 'sdk', 'logs',
                              'toolchains-arm64', 'obj', 'build-home-arm64', 'mozbuild-state-arm64'):
                (WORK / directory).mkdir(parents=True, exist_ok=True)
            if name == 'firefox-build':
                preserve_build_logs()
            if name == 'firefox-check':
                preserve_build_logs(('firefox-check.log',))
            if name in ('firefox-build', 'firefox-check'):
                inputs = firefox_build_inputs()
        if name in ('beside-check', 'beside-build') and not dry_run:
            PRODUCT.run_build(jobs, preflight=name == 'beside-check')
        elif name == 'firefox-build' and not dry_run:
            build_with_memory_fallback(jobs)
        else:
            for command in commands(jobs, force or verify):
                print('$ ' + shlex.join(command), flush=True)
                if not dry_run:
                    subprocess.run(command, cwd=ROOT, check=True)
        if not dry_run:
            if name == 'firefox-check':
                if firefox_build_inputs() != inputs:
                    raise SystemExit('Firefox check inputs changed during execution')
                outputs = {name: sha(OBJ / 'arm64-check' / name)
                           for name in ('c-macos', 'cpp-macos', 'rust-macos', 'report.json')}
                write_json(WORK / 'firefox-check.json', {'inputs': inputs, 'outputs': outputs})
            if name == 'firefox-build':
                if firefox_build_inputs() != inputs:
                    raise SystemExit('Firefox build inputs changed during execution')
                app = staged_app()
                if not app:
                    raise SystemExit('stage-package did not produce exactly one .app under obj/dist/firefox')
                write_json(WORK / 'firefox-build.json', {'inputs': inputs, 'app': app.name, 'entries': tree_entries(app)})
            done, detail = evaluate(name, verify)
            print(('✓ ' if done else '✗ ') + detail)
            if not done:
                raise SystemExit(f'{name}: commands finished but the stage check still fails')
    if not dry_run:
        prune_preserved()


def main():
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise SystemExit('Run on the macOS arm64 host')
    if sys.version_info[:2] != (3, 12):
        raise SystemExit('Use Python 3.12.x on PATH (python3.12 build/beside.py ...)')
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    status_parser = sub.add_parser('status', help='단계별 상태')
    status_parser.add_argument('--verify', action='store_true', help='큰 입력 파일 해시까지 다시 계산')
    run_parser = sub.add_parser('run', help='단계 실행')
    run_parser.add_argument('stages', nargs='+')
    run_parser.add_argument('--dry-run', action='store_true', help='실행하지 않고 명령만 출력')
    run_parser.add_argument('--jobs', type=int, help='빌드 병렬 수. 기본값은 Docker 메모리와 CPU 수로 계산')
    run_parser.add_argument('--verify', action='store_true', help='앞 단계와 이 단계를 파일 내용 해시까지 확인')
    run_parser.add_argument('--force', action='store_true', help='이미 완료된 단계도 다시 실행')
    args = parser.parse_args()
    if args.command == 'status':
        status(args.verify)
    else:
        if args.dry_run:
            run(args.stages, True, args.jobs, args.verify, args.force)
        else:
            with execution_lock():
                run(args.stages, False, args.jobs, args.verify, args.force)


if __name__ == '__main__':
    main()
