"""First-party, stdlib-only artifact receipts shared by host and offline containers."""
import hashlib
import json
import os
from pathlib import Path
import stat
from uuid import uuid4


def sha(path, algorithm='sha256'):
    digest = hashlib.new(algorithm)
    with Path(path).open('rb') as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def write_json(path, value):
    path = Path(path)
    stage = path.with_name('.' + path.name + '.' + uuid4().hex)
    stage.write_text(json.dumps(value, indent=2, sort_keys=True) + '\n')
    stage.replace(path)


def tree_entries(root, hashes=True):
    """Do not follow directory links; record all entries, including hidden files."""
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        raise ValueError(f'Expected a real directory: {root}')
    entries = {}
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in sorted(dirs + files):
            path = Path(directory) / name
            relative = path.relative_to(root).as_posix()
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                entry = {'link': os.readlink(path)}
            elif stat.S_ISDIR(info.st_mode):
                entry = {'directory': True}
            elif stat.S_ISREG(info.st_mode):
                entry = {'size': info.st_size, 'executable': info.st_mode & 0o111}
                if hashes:
                    entry['sha256'] = sha(path)
            else:
                raise ValueError(f'Unexpected artifact entry: {relative}')
            entries[relative] = entry
    return entries


def check_tree(root, expected, verify=False):
    if not expected:
        return False
    actual = tree_entries(root, hashes=verify)
    comparison = expected if verify else {
        name: {key: value for key, value in entry.items() if key != 'sha256'}
        for name, entry in expected.items()
    }
    return actual == comparison


def tree_sha(root):
    return fingerprint(tree_entries(root))


def preserve(path):
    """Move prior or interrupted results aside. Never permanently delete them."""
    path = Path(path)
    if path.exists() or path.is_symlink():
        backup = path.with_name('.previous-' + path.name + '-' + uuid4().hex)
        path.rename(backup)
        return backup


def builder_inputs(config):
    config = Path(config)
    lock = json.loads((config / 'build-lock.json').read_text())
    return {
        'baseImage': lock['images']['builderBase'],
        'files': {name: sha(config / name) for name in (
            'Dockerfile', 'builder-packages.lock.json', 'install_builder_packages.py',
            'fetch_builder_packages.py', 'build_builder.py')},
        'artifacts.py': sha(config.parent / 'artifacts.py'),
    }


def dependency_inputs(root, pins):
    root = Path(root)
    return {
        'pnpmToolSha256': pins['javascript']['packageManagerTreeSha256'],
        'pnpmArchive': pins['javascript']['packageManagerArchive'],
        'installImage': pins['checksOnly']['dockerImage'],
        'prepareImage': json.loads((root / 'build/firefox/build-lock.json').read_text())['images']['prepare'],
        'files': {name: sha(root / name) for name in (
            'runtime-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'reviewed-packages.json',
            'scripts/prepare_dependencies.py', 'scripts/portable_inputs.py', 'scripts/container-install.cjs', 'build/artifacts.py')},
    }


def runtime_inputs(root, pins):
    root = Path(root)
    return {'node': pins['node'],
            'prepareImage': json.loads((root / 'build/firefox/build-lock.json').read_text())['images']['prepare'],
            'files': {name: sha(root / name) for name in (
                'scripts/prepare_runtime.py', 'scripts/runtime_config.py',
                'scripts/portable_inputs.py', 'build/artifacts.py', 'runtime-lock.json')}}


def vault_inputs(root):
    root = Path(root)
    return {name: sha(root / name) for name in (
        'native/credential-vault.m', 'native/build-credential-vault.py', 'build/artifacts.py')}
