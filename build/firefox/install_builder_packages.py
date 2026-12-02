"""Validate pinned packages, install offline, and compare the complete inventory."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import shutil


def main():
    if sys.platform != 'linux':
        raise SystemExit('Use the offline image build')
    root = Path('/opt/beside-build')
    lock = json.loads((root / 'builder-packages.lock.json').read_text())
    archives = root / 'packages'
    if {p.name for p in archives.iterdir()} != {p['filename'] for p in lock['packages']}:
        raise RuntimeError('Package archive set differs from lock')
    paths = []
    for package in lock['packages']:
        path = archives / package['filename']
        digest = hashlib.sha256()
        with path.open('rb') as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != package['sha256']:
            raise RuntimeError('Package hash mismatch: ' + path.name)
        fields = subprocess.check_output(['dpkg-deb', '-f', str(path), 'Package', 'Version', 'Architecture'], text=True)
        actual = dict(line.split(': ', 1) for line in fields.splitlines())
        if actual != {'Package': package['name'].split(':')[0], 'Version': package['version'],
                      'Architecture': package['architecture']}:
            raise RuntimeError('Package identity mismatch: ' + path.name)
        paths.append(str(path))
        # --no-download also disables APT's local-file acquisition. Populate its
        # cache using APT's epoch-escaped filename before asking it to order installs.
        cache = Path('/var/cache/apt/archives')
        cache.mkdir(parents=True, exist_ok=True)
        cache_name = (package['name'].split(':')[0] + '_' + package['version'].replace(':', '%3a')
                      + '_' + package['architecture'] + '.deb')
        shutil.copy2(path, cache / cache_name)
    # Docker build --network=none is the boundary. --no-download also fails closed.
    subprocess.run(['apt-get', '--no-download', '--no-install-recommends', '-y', 'install', *paths], check=True)
    raw = subprocess.check_output(['dpkg-query', '-W', '-f=${binary:Package}\t${Version}\t${Architecture}\n'], text=True)
    actual = {name: {'version': version, 'architecture': arch}
              for name, version, arch in (line.split('\t') for line in raw.splitlines())}
    if actual != lock['installedPackages']:
        raise RuntimeError('Installed Debian inventory differs from the existing builder baseline')
    audit = subprocess.check_output(['dpkg', '--audit'], text=True)
    if audit.strip():
        raise RuntimeError('Debian package configuration is incomplete: ' + audit)
    (root / 'debian-packages.tsv').write_text(raw)


if __name__ == '__main__':
    main()
