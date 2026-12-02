"""Verify the pinned official Rust release offline and place its components.

Runs in the network-disabled builder. The release manifest signature is checked
with the Rust signing key embedded in the verified Firefox source (Mozilla's
repack_rust.py). Files are placed from each component's manifest.in; the bundled
install.sh is never run. Only a fully placed, hashed tree is published.
"""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tomllib
from uuid import uuid4

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
from artifacts import check_tree, preserve, sha, tree_entries, write_json
from unpack_toolchains import ELF_MACHINES, foreign_executables

TREE = 'rustc'


def rust_inputs(pin, config):
    """config is build/firefox; beside.py computes the same record to judge completion."""
    return {'components': {c['url'].rsplit('/', 1)[1]: c['sha256'] for c in pin['components']},
            'release': pin,
            'manifestSha256': pin['manifestSha256'],
            'installerSha256': sha(config / 'install_rust.py'),
            'extractorSha256': sha(config / 'unpack_toolchains.py'),
            'integrityCodeSha256': sha(config.parent / 'artifacts.py')}


def verify_manifest(pin, inputs, source):
    if pin['version'] != '1.95.0' or not pin.get('historicalVerification'):
        raise RuntimeError('Rust release requires a reviewed historical verification policy')
    historical = pin['historicalVerification']
    if not json.loads(source.with_name(source.name + '.verify.json').read_text()).get('signatureVerified'):
        raise RuntimeError('Firefox source is not verified')
    key = re.search(r'-----BEGIN PGP PUBLIC KEY BLOCK-----.*?-----END PGP PUBLIC KEY BLOCK-----',
                    (source / pin['keySource']).read_text(), re.S)
    if not key:
        raise RuntimeError('Rust signing key not found in the verified Firefox source')
    armor = (key.group(0) + '\n').encode('ascii')
    if hashlib.sha256(armor).hexdigest() != historical['certificateSha256']:
        raise RuntimeError('Rust signing certificate differs from the reviewed pin')
    body = armor.split(b'\n\n', 1)[1].split(b'-----END', 1)[0]
    packets = base64.b64decode(b''.join(line for line in body.splitlines() if not line.startswith(b'=')), validate=True)
    if hashlib.sha256(packets).hexdigest() != historical['certificatePacketsSha256']:
        raise RuntimeError('Rust signing certificate packets differ from the reviewed pin')
    manifest = inputs / pin['manifestUrl'].rsplit('/', 1)[1]
    signature = manifest.with_name(manifest.name + '.asc')
    if sha(manifest) != pin['manifestSha256'] or sha(signature) != pin['signatureSha256']:
        raise RuntimeError('Rust manifest or signature differs from the pin')
    for component in pin['components']:
        if sha(inputs / component['url'].rsplit('/', 1)[1]) != component['sha256']:
            raise RuntimeError('Rust component checksum mismatch before signature verification')
    keyring = Path('/tmp/rust-release-key.asc')
    keyring.write_bytes(armor)
    # The cutoff controls policy evaluation time, not signature creation time.
    # Only these hash-pinned historical bytes use the reviewed fixed policy time;
    # signature creation is bounded separately. SHA1 data signatures stay rejected.
    policy = Path('/tmp/rust-sqv-policy.toml')
    policy.write_text('[hash_algorithms]\nsha1.collision_resistance = "never"\n'
                      f"sha1.second_preimage_resistance = {pin['sha1SelfSignatureCutoff']}\n")
    result = subprocess.run(['sqv', '--policy-as-of', historical['policyAsOf'],
                            '--not-before', historical['signatureNotBefore'],
                            '--not-after', historical['signatureNotAfter'],
                            '--keyring', str(keyring), '--signature-file', str(signature), str(manifest)],
                            capture_output=True, text=True,
                            env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'SEQUOIA_CRYPTO_POLICY': str(policy)})
    fingerprints = {line.strip().replace(' ', '').upper() for line in result.stdout.splitlines() if line.strip()}
    if result.returncode != 0 or pin['signingFingerprint'] not in fingerprints:
        raise RuntimeError('Rust manifest verification failed; the toolchain was not installed. '
                           f'{result.stdout!r} {result.stderr!r}')
    packages = tomllib.loads(manifest.read_text())['pkg']
    for component in pin['components']:
        info = packages[component['package']]['target'][component['target']]
        if not info.get('available') or (info.get('xz_url'), info.get('xz_hash')) != (component['url'], component['sha256']):
            raise RuntimeError(f"Pinned {component['package']} {component['target']} is not in the signed manifest")


def extract(archive, destination):
    prefix = archive.name.removesuffix('.tar.xz')
    count = size = 0
    with tarfile.open(archive, 'r:xz') as tar:
        for member in tar:
            count += 1
            size += member.size
            if count > 100_000 or size > 8 * 1024**3:
                raise RuntimeError('Archive exceeds extraction bounds: ' + archive.name)
            path = PurePosixPath(member.name)
            if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] != prefix:
                raise RuntimeError('Unexpected archive path: ' + member.name)
            if not (member.isfile() or member.isdir()):
                raise RuntimeError('Unexpected archive member: ' + member.name)
            tar.extract(member, destination, set_attrs=False, filter='data')
            os.chmod(destination.joinpath(*path.parts), member.mode & 0o755)
    return destination / prefix


def install(archives, root, machine):
    """Move each manifest.in entry into staging/rustc. Leftover installer files stay in the staging folder."""
    staging = root / ('.staging-' + TREE + '-' + uuid4().hex)
    tree = staging / TREE
    tree.mkdir(parents=True)
    for archive in archives:
        package = extract(archive, staging / 'archives')
        for component in (package / 'components').read_text().split():
            if not re.fullmatch(r'[A-Za-z0-9._-]+', component):
                raise RuntimeError('Unexpected component name: ' + component)
            for line in (package / component / 'manifest.in').read_text().splitlines():
                kind, _, relative = line.partition(':')
                path = PurePosixPath(relative)
                if kind not in ('file', 'dir') or not path.parts or path.is_absolute() or '..' in path.parts:
                    raise RuntimeError('Unexpected manifest entry: ' + line)
                source = (package / component).joinpath(*path.parts)
                destination = tree.joinpath(*path.parts)
                if source.is_symlink() or not (source.is_file() if kind == 'file' else source.is_dir()):
                    raise RuntimeError('Manifest entry missing from archive: ' + line)
                if destination.exists() or destination.is_symlink():
                    raise RuntimeError('Components overlap: ' + relative)
                destination.parent.mkdir(parents=True, exist_ok=True)
                source.rename(destination)
    foreign = foreign_executables(tree, machine)
    if foreign:
        raise RuntimeError('Rust has executables for another CPU: ' + ', '.join(foreign[:5]))
    entries = tree_entries(tree)
    if not entries:
        raise RuntimeError('Rust components placed no files')
    return staging, tree, entries


def main():
    if sys.platform != 'linux':
        raise SystemExit('Use the offline builder container')
    lock = json.loads(Path('/config/build-lock.json').read_text())
    pin = lock['rust']
    inputs, root = Path('/input'), Path('/toolchains')
    target, receipt = root / TREE, root / (TREE + '.verify.json')
    expected = rust_inputs(pin, HERE)
    if receipt.is_file():
        previous = json.loads(receipt.read_text())
        if previous.get('inputs') == expected and target.is_dir() and check_tree(target, previous.get('entries'), True):
            print(json.dumps({'name': TREE, 'reused': True}), flush=True)
            return
    verify_manifest(pin, inputs, Path('/source') / f"firefox-{lock['firefox']['version']}")
    archives = [inputs / c['url'].rsplit('/', 1)[1] for c in pin['components']]
    staging, tree, entries = install(archives, root, ELF_MACHINES[lock['images']['architecture']])
    # Old trees remain recoverable. A crash before the receipt cannot mark success.
    preserve(receipt)
    preserve(target)
    tree.rename(target)
    write_json(receipt, {'inputs': expected, 'entries': entries})
    print(json.dumps({'name': TREE, 'version': pin['version'], 'entries': len(entries),
                      'installerLeftovers': staging.name}), flush=True)


if __name__ == '__main__':
    main()
