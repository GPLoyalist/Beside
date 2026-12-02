"""Download Apple's pinned SDK package; never extract or execute it here."""
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen

if sys.platform != 'linux':
    raise SystemExit('Use the preparation container')
pin = json.loads(Path('/config/build-lock.json').read_text())['macosSdk']
root = Path('/output/sdk')
root.mkdir(exist_ok=True)
path = root / pin['package']
if path.exists():
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha512').hexdigest() != pin['sha512']:
            raise RuntimeError('Existing SDK package differs from the pin; preserve it for inspection')
    print(json.dumps({'package': path.name, 'reused': True}))
    raise SystemExit
partial = root / (pin['package'] + '.partial')
if partial.exists():
    raise RuntimeError('Inspect the partial SDK download before retrying')
digest = hashlib.sha512()
size = 0
with urlopen(pin['url'], timeout=90) as response, partial.open('xb') as output:
    while chunk := response.read(1024 * 1024):
        size += len(chunk)
        if size > 512 * 1024**2:
            raise RuntimeError('SDK package exceeds size limit')
        digest.update(chunk)
        output.write(chunk)
if digest.hexdigest() != pin['sha512']:
    raise RuntimeError('SDK package checksum mismatch; preserve the partial file')
partial.rename(path)
print(json.dumps({'package': path.name, 'bytes': size, 'sha512': digest.hexdigest()}))
