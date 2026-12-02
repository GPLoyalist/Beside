#!/usr/bin/env python3
"""Prepare reviewed pure-JS dependencies in Docker; verify before Mac use.

Fetch locked archives in a download-only container, then install offline.
Never runs a host package manager; package lifecycle scripts remain disabled.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'build'))
sys.path.insert(0, str(ROOT / 'scripts'))
from portable_inputs import prepare, verify
from artifacts import dependency_inputs, tree_entries, tree_sha, write_json


def verify_pnpm_tool(path, pins):
    path = path.resolve()
    expected_version = pins['javascript']['packageManager'].split('@')[-1]
    if json.loads((path / 'package.json').read_text())['version'] != expected_version:
        raise RuntimeError('Existing pnpm version differs from the reviewed pin')
    if tree_sha(path) != pins['javascript']['packageManagerTreeSha256']:
        raise RuntimeError('Existing pnpm tool files differ from the reviewed hash')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inspect_tree(tree, artifacts, inventory):
    expected = {(p['name'], p['version']): p for p in inventory if not p['optional']}
    found = set()
    files = 0
    for slot in (tree / '.pnpm').iterdir():
        nm = slot / 'node_modules'
        if not nm.is_dir():
            continue
        roots = []
        for entry in nm.iterdir():
            roots.extend(entry.iterdir() if entry.name.startswith('@') and entry.is_dir() else [entry])
        for package in roots:
            if package.is_symlink() or not (package / 'package.json').is_file():
                continue
            data = json.loads((package / 'package.json').read_text())
            key = (data['name'], data['version'])
            if key not in expected:
                raise RuntimeError(f'Unexpected installed package: {key}')
            found.add(key)
            originals = {}
            original_archive = artifacts / expected[key]['archive']
            algorithm, integrity = expected[key]['integrity'].split('-', 1)
            if base64.b64encode(hashlib.new(algorithm, original_archive.read_bytes()).digest()).decode() != integrity:
                raise RuntimeError(f'Reviewed archive integrity mismatch: {key}')
            with tarfile.open(original_archive) as archive:
                for member in archive:
                    if member.isfile():
                        relative = str(Path('/'.join(member.name.split('/')[1:])))
                        if not relative or '..' in Path(relative).parts:
                            raise RuntimeError('Unsafe original archive path')
                        originals[relative] = hashlib.sha256(archive.extractfile(member).read()).hexdigest()
            actual = {str(f.relative_to(package)): sha(f) for f in package.rglob('*')
                      if f.is_file() and not f.is_symlink()
                      and not str(f.relative_to(package)).startswith('node_modules/.bin/')}
            if actual != originals:
                raise RuntimeError(f'Installed files differ from reviewed archive: {key}')
            files += len(actual)
    if found != set(expected):
        raise RuntimeError(f'Installed package set differs: {set(expected) ^ found}')
    links = 0
    for path in tree.rglob('*'):
        if path.is_symlink():
            links += 1
            if os.path.isabs(os.readlink(path)) or not path.resolve().is_relative_to(tree.resolve()) or not path.exists():
                raise RuntimeError(f'Nonportable or broken link: {path}')
        elif path.is_file():
            with path.open('rb') as f:
                magic = f.read(4)
            if magic[:2] in (b'MZ', b'\x01\xdf', b'\x01\xf7') or magic in (
                    b'\x7fELF', b'\x00asm', b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe',
                    b'\xfe\xed\xfa\xcf', b'\xfe\xed\xfa\xce', b'\xca\xfe\xba\xbe'):
                raise RuntimeError(f'Platform executable requires separate review: {path}')
            if path.parent.name == '.bin' and any(x in path.read_bytes() for x in (b'/work/', b'/pnpm/', b'/usr/local/bin/node')):
                raise RuntimeError(f'Container path in executable shim: {path}')
    return {'packages': len(found), 'originalFilesVerified': files, 'relativeInternalLinks': links,
            'nativePayloads': 0, 'changedPackageFiles': 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--artifacts', type=Path, help='optional previously reviewed package tar; default is the locked public cache')
    parser.add_argument('--pnpm-tool', type=Path, help='optional existing tool tree; must match the exact reviewed tree hash')
    parser.add_argument('--adopt-existing', type=Path, help='verify a previously completed container staging directory')
    args = parser.parse_args()
    pins = json.loads((ROOT / 'runtime-lock.json').read_text())
    if sha(ROOT / 'pnpm-lock.yaml') != pins['javascript']['sha256']:
        raise RuntimeError('Lock hash changed; review and update pins first')
    inputs = dependency_inputs(ROOT, pins)
    inventory = json.loads((ROOT / 'reviewed-packages.json').read_text())
    stage = args.adopt_existing.resolve() if args.adopt_existing else ROOT / '.local/dependency-runs' / uuid4().hex
    if not args.adopt_existing:
        cache = prepare('deps') if not (args.artifacts and args.pnpm_tool) else None
        tool_source = args.pnpm_tool or cache / 'pnpm-unpacked/package'
        verify_pnpm_tool(tool_source, pins)
        stage.mkdir(parents=True, mode=0o700)
        artifacts = stage / 'artifacts'
        artifacts.mkdir()
        if args.artifacts:
            with tarfile.open(args.artifacts) as source:
                for pkg in inventory:
                    member = source.getmember('artifacts/' + pkg['archive'])
                    if not member.isfile():
                        raise RuntimeError('Expected a regular archive file')
                    raw = source.extractfile(member).read()
                    algorithm, expected = pkg['integrity'].split('-', 1)
                    if base64.b64encode(hashlib.new(algorithm, raw).digest()).decode() != expected:
                        raise RuntimeError(f'Archive hash mismatch: {pkg["name"]}')
                    (artifacts / pkg['archive']).write_bytes(raw)
        else:
            for pkg in inventory:
                original = cache / 'artifacts' / pkg['archive']
                verify(original, pkg['integrity'])
                shutil.copy2(original, artifacts / pkg['archive'])
        tool = stage / 'pnpm-tool'
        shutil.copytree(tool_source, tool, symlinks=True)
        verify_pnpm_tool(tool, pins)
        for name in ('package.json', 'pnpm-workspace.yaml', 'reviewed-packages.json'):
            shutil.copy2(ROOT / name, stage / name)
        # Registry host is the only temporary lock difference; all content is
        # still checked against original SRI by both this runner and pnpm.
        (stage / 'pnpm-lock.yaml').write_text((ROOT / 'pnpm-lock.yaml').read_text().replace(
            'https://registry.npmjs.org/', 'http://127.0.0.1:4873/'))
        image = pins['checksOnly']['dockerImage']
        subprocess.run(['docker', 'image', 'inspect', image], check=True, stdout=subprocess.DEVNULL)
        command = ['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
                   '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev',
                   '--mount', f'type=bind,source={tool},target=/pnpm,readonly',
                   '--mount', f'type=bind,source={ROOT / "scripts"},target=/scripts,readonly',
                   '--mount', f'type=bind,source={stage},target=/work', '--workdir', '/work',
                   image, 'node', '/scripts/container-install.cjs']
        subprocess.run(command, check=True)
    else:
        verify_pnpm_tool(stage / 'pnpm-tool', pins)
        for name in ('package.json', 'pnpm-workspace.yaml', 'reviewed-packages.json'):
            if (stage / name).read_bytes() != (ROOT / name).read_bytes():
                raise RuntimeError('Existing staging inputs changed: ' + name)
        if (stage / 'pnpm-lock.yaml').read_text() != (ROOT / 'pnpm-lock.yaml').read_text().replace(
                'https://registry.npmjs.org/', 'http://127.0.0.1:4873/'):
            raise RuntimeError('Existing staging lock differs from the current lock')
    result = inspect_tree(stage / 'node_modules', stage / 'artifacts', inventory)
    if dependency_inputs(ROOT, pins) != inputs:
        raise RuntimeError('Dependency preparation inputs changed during execution')
    destination = ROOT / 'node_modules'
    # Preserve previous results; never remove an existing tree permanently.
    if destination.exists():
        backup = ROOT / '.local/previous-dependencies' / uuid4().hex
        backup.parent.mkdir(parents=True, exist_ok=True)
        destination.rename(backup)
    shutil.copytree(stage / 'node_modules', destination, symlinks=True)
    shutil.copy2(ROOT / 'pnpm-lock.yaml', destination / '.pnpm/lock.yaml')
    metadata = destination / '.modules.yaml'
    content = json.loads(metadata.read_text())
    content['storeDir'] = str(stage / '.local/pnpm-store/v10')
    metadata.write_text(json.dumps(content, indent=2) + '\n')
    result.update(containerNetwork='none', installScripts=False, hostPackageManagerExecuted=False,
                  macRuntimeTested=False, stage=str(stage), lockSha256=pins['javascript']['sha256'],
                  inputs=inputs, entries=tree_entries(destination))
    write_json(ROOT / '.local/dependency-preparation.json', result)
    print(json.dumps({k: v for k, v in result.items() if k != 'entries'}, indent=2))


if __name__ == '__main__':
    main()
