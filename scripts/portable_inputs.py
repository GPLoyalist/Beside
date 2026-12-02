"""Locked input cache: container-only fetch, separate offline extraction. Stdlib only."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
from urllib.parse import urlsplit
from urllib.request import urlopen
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]


def verify(path, integrity):
    algorithm, expected = integrity.split('-', 1)
    with Path(path).open('rb') as source:
        actual = base64.b64encode(hashlib.file_digest(source, algorithm).digest()).decode()
    if actual != expected:
        raise RuntimeError('Locked archive integrity mismatch: ' + Path(path).name)


def sha_integrity(value):
    return 'sha256-' + base64.b64encode(bytes.fromhex(value)).decode()


def fetch(url, target, integrity, limit=128 * 1024**2):
    if urlsplit(url).scheme != 'https':
        raise RuntimeError('Locked downloads require HTTPS')
    if target.exists():
        verify(target, integrity)
        return
    partial = target.with_name(target.name + '.partial-' + uuid4().hex)
    # Interrupted/unverified bytes are retained for inspection, never reused.
    total = 0
    with urlopen(url, timeout=90) as response, partial.open('xb') as output:
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > limit:
                raise RuntimeError('Download exceeds size bound: ' + target.name)
            output.write(chunk)
    verify(partial, integrity)
    partial.rename(target)


def extract(archive, target):
    """Extraction runs only offline; reject traversal, devices and escaping links."""
    with tarfile.open(archive) as source:
        members = source.getmembers()
        if len(members) > 100000 or sum(m.size for m in members) > 1024**3:
            raise RuntimeError('Archive exceeds extraction bound')
        source.extractall(target, members=members, filter='data')


def container_phase(kind, phase, cache):
    if sys.platform != 'linux':
        raise RuntimeError('Fetch/extract phases require the preparation container')
    pins = json.loads((ROOT / 'runtime-lock.json').read_text())
    cache.mkdir(parents=True, exist_ok=True)
    if kind == 'runtime':
        pin = pins['node']
        archive = cache / pin['archiveUrl'].rsplit('/', 1)[1]
        if phase == 'fetch':
            fetch(pin['archiveUrl'], archive, sha_integrity(pin['archiveSha256']))
        else:
            verify(archive, sha_integrity(pin['archiveSha256']))
            extract(archive, cache / 'unpacked')
    else:
        packages = json.loads((ROOT / 'reviewed-packages.json').read_text())
        pin = pins['javascript']['packageManagerArchive']
        archive = cache / 'pnpm.tgz'
        if phase == 'fetch':
            fetch(pin['url'], archive, sha_integrity(pin['sha256']))
            (cache / 'artifacts').mkdir(exist_ok=True)
            for package in packages:
                fetch(package['url'], cache / 'artifacts' / package['archive'], package['integrity'])
        else:
            verify(archive, sha_integrity(pin['sha256']))
            extract(archive, cache / 'pnpm-unpacked')


def prepare(kind):
    """No credentials/HOME mounts; downloaded code never runs with network."""
    cache = ROOT / '.local/inputs' / kind
    cache.mkdir(parents=True, exist_ok=True)
    lock = json.loads((ROOT / 'build/firefox/build-lock.json').read_text())
    image = lock['images']['prepare']
    base = ['docker', 'run', '--rm', '--pull=never', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges', '--mount', f'type=bind,src={cache},dst=/output']
    for name in ('runtime-lock.json', 'reviewed-packages.json', 'scripts/portable_inputs.py'):
        base.extend(['--mount', f'type=bind,src={ROOT / name},dst=/project/{name},readonly'])
    subprocess.run([*base, image, 'python', '/project/scripts/portable_inputs.py', kind, 'fetch'], check=True)
    subprocess.run([*base, '--network=none', image, 'python', '/project/scripts/portable_inputs.py', kind, 'unpack'], check=True)
    return cache


if __name__ == '__main__':
    container_phase(sys.argv[1], sys.argv[2], Path('/output'))
