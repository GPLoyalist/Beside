"""Compare every extracted SDK file and link with Apple's pinned package, offline."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

if sys.platform != 'linux':
    raise SystemExit('Use the offline preparation container')
lock = json.loads(Path('/config/build-lock.json').read_text())
pin = lock['macosSdk']
source = Path('/source') / ('firefox-' + lock['firefox']['version'])
sys.path.insert(0, str(source / 'python/mozbuild'))
from mozpack.macpkg import Pbzx, uncpio, unxar

root = Path('/sdk-out') / pin['name']
package = Path('/input/sdk') / pin['package']
with package.open('rb') as stream:
    if hashlib.file_digest(stream, 'sha512').hexdigest() != pin['sha512']:
        raise RuntimeError('SDK package hash differs from the pin')

entries, hardlinks = {}, {}
prefix = pin['extractPrefix'] + '/'
with package.open('rb') as stream:
    for name, payload in unxar(stream):
        if name not in ('Payload', 'Content'):
            continue
        for raw_path, info, content in uncpio(Pbzx(payload)):
            path = raw_path.decode()
            if stat.S_ISREG(info.mode):
                digest = hashlib.sha256()
                while chunk := content.read(1024 * 1024):
                    digest.update(chunk)
                value = digest.hexdigest()
                if info.nlink > 1:
                    key = (info.dev, info.ino)
                    value = hardlinks.setdefault(key, value)
                expected = {'sha256': value}
            elif stat.S_ISLNK(info.mode):
                expected = {'link': content.read().decode()}
            elif stat.S_ISDIR(info.mode):
                expected = {'directory': True}
            else:
                if path.startswith(prefix):
                    raise RuntimeError('Unexpected SDK entry type: ' + path)
                continue
            if not path.startswith(prefix):
                continue
            relative = path[len(prefix):]
            actual = root / relative
            if 'link' in expected:
                matches = actual.is_symlink() and os.readlink(actual) == expected['link']
            elif 'directory' in expected:
                matches = not actual.is_symlink() and actual.is_dir()
            else:
                matches = not actual.is_symlink() and actual.is_file()
                if matches:
                    with actual.open('rb') as file:
                        matches = hashlib.file_digest(file, 'sha256').hexdigest() == expected['sha256']
            if not matches:
                raise RuntimeError('SDK differs from Apple package: ' + relative)
            entries[relative] = expected
actual_paths = {str(p.relative_to(root)) for p in root.rglob('*')}
if actual_paths != set(entries):
    raise RuntimeError('SDK file list differs from Apple package')
record_path = root.with_name(root.name + '.json')
record = json.loads(record_path.read_text())
record['packageContentsVerified'] = True
record['entries'] = entries
record_path.write_text(json.dumps(record, indent=2) + '\n')
print(json.dumps({'packageContentsVerified': True, 'entries': len(entries),
                  'files': sum('sha256' in v for v in entries.values()),
                  'links': sum('link' in v for v in entries.values())}), flush=True)
