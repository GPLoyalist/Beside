"""Fetch only the existing builder's pinned Debian bytes; never unpack or execute."""
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen


def main():
    if sys.platform != 'linux':
        raise SystemExit('Use the preparation container')
    lock = json.loads(Path('/config/builder-packages.lock.json').read_text())
    root = Path('/output')
    for package in lock['packages']:
        target = root / package['filename']
        if target.exists():
            with target.open('rb') as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != package['sha256']:
                    raise RuntimeError('Preserve and inspect changed package: ' + target.name)
            continue
        partial = target.with_suffix('.deb.partial')
        if partial.exists():
            raise RuntimeError('Inspect interrupted download before retrying: ' + str(partial))
        digest, size = hashlib.sha256(), 0
        with urlopen(package['url'], timeout=90) as response, partial.open('xb') as output:
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > package['size']:
                    raise RuntimeError('Package exceeds pinned size: ' + target.name)
                digest.update(chunk)
                output.write(chunk)
        if size != package['size'] or digest.hexdigest() != package['sha256']:
            raise RuntimeError('Package differs from pin: ' + target.name)
        partial.rename(target)
        print(target.name, flush=True)


if __name__ == '__main__':
    main()
