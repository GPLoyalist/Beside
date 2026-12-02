"""Extract the pinned macOS SDK with Mozilla's own unpack script, offline.

The package pin must appear verbatim in the verified Firefox source, so the
SDK is the one Mozilla pairs with this release and its toolchain.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys

if sys.platform != 'linux':
    raise SystemExit('Use the preparation container')
lock = json.loads(Path('/config/build-lock.json').read_text())
pin, version = lock['macosSdk'], lock['firefox']['version']
source = Path('/source') / f'firefox-{version}'
if not json.loads((Path('/source') / f'firefox-{version}.verify.json').read_text()).get('signatureVerified'):
    raise RuntimeError('Firefox source is not verified')
definitions = (source / 'taskcluster/kinds/toolchain/macos-sdk.yml').read_text()
for value in (pin['url'], pin['sha512'], pin['extractPrefix']):
    if value not in definitions:
        raise RuntimeError('SDK pin differs from the verified Firefox source definition')

out = Path('/sdk-out')
target, staging = out / pin['name'], out / ('.staging-' + pin['name'])


def settings_version(path):
    return json.loads((path / 'SDKSettings.json').read_text())['Version']


if not target.exists():
    if staging.exists():
        raise RuntimeError(f'Interrupted extraction left {staging}; inspect it before retrying')
    os.environ.pop('MOZ_AUTOMATION', None)  # would redirect the download to Mozilla's internal mirror
    sys.path.insert(0, str(source / 'python/mozbuild'))
    spec = importlib.util.spec_from_file_location('unpack_sdk', source / 'taskcluster/scripts/misc/unpack-sdk.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # file:// keeps this run offline; the script still checks the pinned SHA-512.
    module.unpack_sdk('file:///input/sdk/' + pin['package'], pin['sha512'], pin['extractPrefix'], str(staging))
    if settings_version(staging) != pin['version']:
        raise RuntimeError('Extracted SDK reports an unexpected version')
    staging.rename(target)
if settings_version(target) != pin['version']:
    raise RuntimeError('Existing SDK reports an unexpected version')
record = {'name': pin['name'], 'version': pin['version'], 'sha512': pin['sha512'], 'pinnedBy': pin['pinnedBy']}
(out / (pin['name'] + '.json')).write_text(json.dumps(record, indent=2) + '\n')
print(json.dumps(record), flush=True)
