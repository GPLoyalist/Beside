"""Download the pinned official Rust release files; never extract or execute them here.

The signature is checked offline by install_rust.py with the key from the verified Firefox source.
"""
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen

if sys.platform != 'linux':
    raise SystemExit('Use the preparation container')
pin = json.loads(Path('/config/build-lock.json').read_text())['rust']
root = Path('/output/rust')
root.mkdir(exist_ok=True)


def fetch(url, expected, limit):
    path = root / url.rsplit('/', 1)[1]
    if path.exists():
        with path.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
                raise RuntimeError('Existing file differs from the pin; preserve it for inspection: ' + path.name)
        return {'name': path.name, 'reused': True}
    partial = path.with_name(path.name + '.partial')
    if partial.exists():
        raise RuntimeError('Inspect the partial download before retrying: ' + partial.name)
    digest, size = hashlib.sha256(), 0
    with urlopen(url, timeout=90) as response, partial.open('xb') as output:
        while chunk := response.read(1024 * 1024):
            size += len(chunk)
            if size > limit:
                raise RuntimeError('Download exceeds size limit: ' + path.name)
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != expected:
        raise RuntimeError('Checksum mismatch; preserve the partial file: ' + path.name)
    partial.rename(path)
    return {'name': path.name, 'bytes': size, 'sha256': expected}


results = [fetch(pin['manifestUrl'], pin['manifestSha256'], 8 * 1024**2),
           fetch(pin['manifestUrl'] + '.asc', pin['signatureSha256'], 64 * 1024)]
results += [fetch(component['url'], component['sha256'], 1024**3) for component in pin['components']]
for result in results:
    print(json.dumps(result), flush=True)
