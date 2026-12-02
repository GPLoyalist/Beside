"""Download fixed public CI artifacts; never execute or extract downloaded code."""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import urlopen

if sys.platform != 'linux':
    raise SystemExit('Use the preparation container')
records = json.loads(Path('/config/toolchains.lock.json').read_text())
root = Path('/output/toolchains')
root.mkdir(exist_ok=True)
def download(record):
    # Same name as unpack_toolchains.archive_name: artifact names repeat across host CPUs.
    name = f"{record['tree']}-{record['sha256'][:16]}.tar.zst"
    path = root / name
    if path.exists():
        with path.open('rb') as stream:
            actual = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual != record['sha256']:
            raise RuntimeError('Existing artifact mismatch: ' + name)
        return {'name': name, 'bytes': path.stat().st_size, 'sha256': actual, 'reused': True}
    partial = root / (name + '.partial')
    if partial.exists():
        raise RuntimeError('Inspect partial file before retry: ' + name)
    digest = hashlib.sha256()
    size = 0
    with urlopen(record['url'], timeout=90) as response, partial.open('xb') as output:
        while chunk := response.read(1024 * 1024):
            size += len(chunk)
            if size > 2 * 1024**3:
                raise RuntimeError('Artifact exceeds size limit')
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != record['sha256']:
        raise RuntimeError('Artifact checksum mismatch: ' + name)
    partial.rename(path)
    result = {'name': name, 'bytes': size, 'sha256': digest.hexdigest()}
    print(json.dumps(result), flush=True)
    return result
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
    results = list(pool.map(download, records))
(root / 'download-results.json').write_text(json.dumps(results, indent=2) + '\n')
