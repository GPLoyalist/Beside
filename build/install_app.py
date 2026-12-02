"""Install only the tested app. Normal quit, recoverable backups, no profile copy."""
from datetime import datetime, timezone
import json
from pathlib import Path
import stat
import subprocess
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler
from uuid import uuid4

from artifacts import check_tree, sha, write_json
from distribution import audit_bundle, policy
from verify_app import check_headless

INSTALLED = Path('/Applications/Beside.app')
REQUIRED = ('stagedManifestMatched', 'oldProcessesExited', 'installedSignatureVerified',
            'serviceListening', 'unauthenticatedRequestRejected', 'installedManifestMatchedAfterLaunch')


def inputs(pipeline):
    return {name: sha(pipeline.work / (name + '.json'))
            for name in ('app', 'verify-distribution', 'verify-headless', 'verify-app')} | {
                'installer': sha(pipeline.b.ROOT / 'build/install_app.py')}


def check_installation(pipeline, verify=False):
    if not pipeline.check_distribution(verify)[0]:
        return False, '설치 대상 앱의 배포 검사 갱신 필요'
    if not pipeline.check_verification(verify)[0] or not check_headless(pipeline, verify)[0]:
        return False, '설치 대상 앱의 실행 검사 갱신 필요'
    record = pipeline.b.read_json(pipeline.work / 'install.json')
    if not record or record.get('phase') != 'running' or record.get('inputs') != inputs(pipeline):
        return False, '현재 검증 앱의 설치·재실행 필요'
    if not all(record.get(key) is True for key in REQUIRED):
        return False, '설치·재실행 검사 항목 미완료'
    manifest = pipeline.b.read_json(pipeline.work / 'app.json')
    if INSTALLED.is_symlink() or not INSTALLED.is_dir() or not check_tree(INSTALLED, manifest['entries'], verify):
        return False, '설치된 앱이 검증한 배포물과 다름'
    return True, '설치 파일 일치·정상 재실행·내장 서비스 검증 기록 확인'


def app_processes():
    rows = []
    for line in subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,command='], text=True).splitlines():
        fields = line.strip().split(None, 2)
        if len(fields) == 3 and fields[2].startswith(str(INSTALLED) + '/Contents/'):
            rows.append((int(fields[0]), int(fields[1]), fields[2]))
    return rows


def quit_installed():
    code = '''ObjC.import("AppKit"); JSON.stringify(ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier("dev.beside.browser")).filter(a => ObjC.unwrap(a.bundleURL.path) === "/Applications/Beside.app").map(a => ({pid:Number(a.processIdentifier),terminated:Boolean(a.terminate)})))'''
    requests = json.loads(subprocess.check_output(['/usr/bin/osascript', '-l', 'JavaScript', '-e', code], text=True))
    if not all(item['terminated'] for item in requests):
        raise RuntimeError('Beside normal quit was declined; installation unchanged')
    deadline = time.monotonic() + 30
    while app_processes() and time.monotonic() < deadline:
        time.sleep(.25)
    if app_processes():
        raise RuntimeError('Beside processes remain after normal quit')


def launch_and_observe():
    subprocess.run(['/usr/bin/open', '-g', '-a', str(INSTALLED)], check=True)
    node = INSTALLED / 'Contents/Resources/beside/runtime/node/bin/node'
    entry = INSTALLED / 'Contents/Resources/beside/src/app-entry.mjs'
    deadline = time.monotonic() + 45
    opener = build_opener(ProxyHandler({}))
    while time.monotonic() < deadline:
        rows = app_processes()
        mains = [row for row in rows if row[2] == str(INSTALLED / 'Contents/MacOS/beside')]
        services = [row for row in rows if mains and row[1] == mains[0][0] and row[2] == f'{node} {entry}']
        if services:
            output = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(services[0][0]),
                                     '-iTCP', '-sTCP:LISTEN', '-Fn'], capture_output=True, text=True).stdout
            addresses = [line[1:] for line in output.splitlines() if line.startswith('n127.0.0.1:')]
            if addresses:
                try:
                    with opener.open('http://' + addresses[0] + '/api/models', timeout=3) as response:
                        response.read(1)
                except HTTPError as error:
                    if error.code != 401:
                        raise RuntimeError('Installed service returned unexpected unauthenticated response') from None
                else:
                    raise RuntimeError('Installed model API did not enforce authentication')
                return {'mainPid': mains[0][0], 'servicePid': services[0][0],
                        'serviceListening': True, 'unauthenticatedRequestRejected': True}
        time.sleep(.25)
    raise RuntimeError('Installed Beside service did not become ready')


def install(pipeline):
    # Check all gates before staging, quitting or replacing any installed app.
    if not pipeline.check_distribution(True)[0] or not pipeline.check_verification(True)[0] or not check_headless(pipeline, True)[0]:
        raise RuntimeError('Installation requires current distribution, LaunchServices and headless verification')
    before = inputs(pipeline)
    record = pipeline.b.read_json(pipeline.work / 'app.json')
    previous = destination_identity()
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid4().hex[:8]
    stage = INSTALLED.parent / f'.Beside-install-{stamp}.app'
    recovery = pipeline.app.parent / f'.previous-installed-{stamp}'
    backup = recovery / 'Beside.app' if previous else None
    receipt = pipeline.work / 'install.json'
    state = {'phase': 'staging', 'inputs': before, 'installed': str(INSTALLED),
             'backup': str(backup) if backup else None, 'previousInstallation': previous is not None,
             'hostTrustCheck': 'unsandboxed-macOS'}
    subprocess.run(['/bin/cp', '-cR', str(pipeline.app), str(stage)], check=True)
    if not check_tree(stage, record['entries'], True):
        raise RuntimeError('Staged app differs from the tested app')
    audit_bundle(stage, policy(pipeline.b.ROOT), (Path.home(), pipeline.b.ROOT))
    state.update(phase='staged', stagedManifestMatched=True)
    write_json(receipt, state)
    if inputs(pipeline) != before:
        raise RuntimeError('Verification inputs changed before installation')
    if destination_identity() != previous:
        raise RuntimeError('Installation destination changed during staging')
    if previous:
        quit_installed()
    elif app_processes():
        raise RuntimeError('Beside processes remain without an installed app')
    if destination_identity() != previous:
        raise RuntimeError('Installation destination changed before replacement')
    state['oldProcessesExited'] = True
    if backup:
        recovery.mkdir(parents=True)
        INSTALLED.rename(backup)
    try:
        stage.rename(INSTALLED)
    except OSError:
        state['phase'] = 'failed'
        write_json(receipt, state)
        if backup:
            backup.rename(INSTALLED)
            subprocess.run(['/usr/bin/open', '-g', '-a', str(INSTALLED)], check=True)
            state['phase'] = 'rolled-back'
            write_json(receipt, state)
        raise
    try:
        state['phase'] = 'installed'
        write_json(receipt, state)
        subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(INSTALLED)], check=True)
        state['installedSignatureVerified'] = True
        state.update(launch_and_observe())
        if not check_tree(INSTALLED, record['entries'], True):
            raise RuntimeError('Installed app changed after launch')
        state.update(phase='running', installedManifestMatchedAfterLaunch=True)
        write_json(receipt, state)
    except Exception:
        # A failed new app stays recoverable, and the old app is restored only
        # after all processes belonging to the new installation have exited.
        state['phase'] = 'failed'
        write_json(receipt, state)
        quit_installed()
        recovery.mkdir(parents=True, exist_ok=True)
        failed = recovery / 'failed-new-Beside.app'
        INSTALLED.rename(failed)
        state['failedApp'] = str(failed)
        if backup:
            backup.rename(INSTALLED)
            subprocess.run(['/usr/bin/open', '-g', '-a', str(INSTALLED)], check=True)
        state['phase'] = 'rolled-back' if backup else 'first-install-failed'
        write_json(receipt, state)
        raise
    print('Installed verified Beside.app; bundled service started and enforces authentication.')


def destination_identity():
    """Accept an absent destination, never a symlink (including dangling ones)."""
    try:
        value = INSTALLED.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISDIR(value.st_mode):
        raise RuntimeError('Expected a regular Beside.app directory or an absent destination')
    return value.st_dev, value.st_ino
