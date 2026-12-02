#!/usr/bin/env python3
"""Download the approved Firefox source inside the preparation container.

Only downloads bytes; never extracts or executes the downloaded source.
Pins come from build-lock.json; signature checks run later in verify_source.py.
"""
import hashlib
import json
from pathlib import Path
import sys
from urllib.request import Request, urlopen

PINS = json.loads(Path('/config/build-lock.json').read_text())['firefox']
VERSION = PINS['version']
COMMIT = PINS['gitCommit']
SOURCE = PINS['sourceArchive']
BASE = PINS['baseUrl']
EXPECTED = PINS['sourceSha512']


def download(url, target, limit):
    digest = hashlib.sha512()
    total = 0
    with urlopen(Request(url, headers={'User-Agent': 'Beside-source-preparation'}), timeout=60) as response, target.open('wb') as output:
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > limit:
                raise RuntimeError('Download exceeds reviewed size bound')
            digest.update(chunk)
            output.write(chunk)
            if total % (64 * 1024 * 1024) == 0:
                print(f'{target.name}: {total // (1024 * 1024)} MiB', flush=True)
    return {'url': url, 'bytes': total, 'sha512': digest.hexdigest()}


def main():
    if sys.platform != 'linux':
        raise SystemExit('Run inside the reviewed Linux preparation container only')
    root = Path('/output')
    root.mkdir(exist_ok=True)
    records = {}
    for name in ('SHA512SUMS', 'SHA512SUMS.asc', 'KEY'):
        records[name] = download(BASE + name, root / name, 8 * 1024 * 1024)
    expected_line = EXPECTED + '  source/' + SOURCE
    if expected_line not in (root / 'SHA512SUMS').read_text().splitlines():
        raise RuntimeError('Official checksum differs from reviewed source pin')
    archive = root / SOURCE
    if archive.exists():
        with archive.open('rb') as input_file:
            digest = hashlib.file_digest(input_file, 'sha512').hexdigest()
        if digest != EXPECTED:
            raise RuntimeError('Existing source archive differs; preserve it for inspection')
        records[SOURCE] = {'url': BASE + 'source/' + SOURCE, 'bytes': archive.stat().st_size, 'sha512': digest, 'reused': True}
    else:
        partial = root / (SOURCE + '.partial')
        if partial.exists():
            raise RuntimeError('Incomplete source download exists; inspect before retrying')
        records[SOURCE] = download(BASE + 'source/' + SOURCE, partial, 5 * 1024**3)
        if records[SOURCE]['sha512'] != EXPECTED:
            raise RuntimeError('Source archive checksum mismatch; preserve the partial file')
        partial.rename(archive)
    manifest = {'version': VERSION, 'approvedGitCommit': COMMIT, 'files': records,
                'checksumMatch': True, 'signatureVerified': False,
                'scope': 'Official HTTPS bytes and pinned SHA-512 only; signature and source identity still require verification before execution'}
    (root / 'source-download.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'source': SOURCE, 'bytes': records[SOURCE]['bytes'], 'checksumMatch': True, 'signatureVerified': False}), flush=True)


if __name__ == '__main__':
    main()
