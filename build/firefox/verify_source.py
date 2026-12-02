"""Verify the downloaded Firefox source signature and hash, then extract it.

Runs in the network-disabled preparation container. Extraction uses a staging
directory and a final rename; an existing tree is checked, never replaced.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile

if sys.platform != 'linux':
    raise SystemExit('Use the preparation container')
pins = json.loads(Path('/config/build-lock.json').read_text())['firefox']
inputs, root = Path('/input'), Path('/source')
target = root / f"firefox-{pins['version']}"
staging = root / f".staging-firefox-{pins['version']}"

result = subprocess.run(['sqv', '--keyring', str(inputs / 'KEY'), str(inputs / 'SHA512SUMS.asc'),
                         str(inputs / 'SHA512SUMS')], capture_output=True, text=True)
fingerprints = {line.strip().replace(' ', '').upper() for line in result.stdout.splitlines() if line.strip()}
if result.returncode != 0 or pins['signingFingerprint'] not in fingerprints:
    raise RuntimeError(f'SHA512SUMS signature not made by the pinned key: {result.stdout!r} {result.stderr!r}')
line = pins['sourceSha512'] + '  source/' + pins['sourceArchive']
if line not in (inputs / 'SHA512SUMS').read_text().splitlines():
    raise RuntimeError('Signed checksum list does not contain the pinned source hash')
archive = inputs / pins['sourceArchive']
with archive.open('rb') as stream:
    if hashlib.file_digest(stream, 'sha512').hexdigest() != pins['sourceSha512']:
        raise RuntimeError('Source archive differs from the pinned hash')

if not target.exists():
    if staging.exists():
        raise RuntimeError(f'Interrupted extraction left {staging}; inspect it before retrying')
    staging.mkdir()
    with tarfile.open(archive) as tar:
        # The data filter rejects absolute paths, parent links and device files.
        tar.extractall(staging, filter='data')
    (staging / target.name).rename(target)
    staging.rmdir()
stamp = (target / 'sourcestamp.txt').read_text()
if pins['hgRevision'] not in stamp:
    raise RuntimeError('Extracted source stamp does not match the pinned revision')
record = {'version': pins['version'], 'signatureVerified': True, 'signingFingerprint': pins['signingFingerprint'],
          'sourceSha512': pins['sourceSha512'], 'hgRevision': pins['hgRevision'],
          'scope': 'Release signature, archive hash and source stamp; not a byte comparison with the Git tree'}
(root / f'{target.name}.verify.json').write_text(json.dumps(record, indent=2) + '\n')
print(json.dumps(record), flush=True)
