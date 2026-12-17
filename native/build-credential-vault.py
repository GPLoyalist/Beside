#!/usr/bin/env python3
"""Compile only Beside's first-party Keychain helper with existing Xcode tools."""
from pathlib import Path
import os
import subprocess
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / '.local/runtime/beside-credential-vault'
sys.path.insert(0, str(ROOT / 'build'))
from artifacts import preserve, sha, vault_inputs, write_json


def main():
    inputs = vault_inputs(ROOT)
    OUTPUT.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    build_tmp = OUTPUT.parent / 'vault-build-tmp'
    build_tmp.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(prefix='.beside-vault-build-', dir=OUTPUT.parent, delete=False) as stage:
        staged = Path(stage.name)
    command = ['/usr/bin/xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra',
               '-mmacosx-version-min=13.5', '-Werror=unguarded-availability',
               '-Wno-deprecated-declarations', '-framework', 'Foundation',
               '-framework', 'Security', '-framework', 'AppKit',
               str(ROOT / 'native/credential-vault.m'), '-o', str(staged)]
    subprocess.run(command, check=True, env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8', 'TMPDIR': str(build_tmp)})
    staged.chmod(0o700)
    if vault_inputs(ROOT) != inputs:
        raise RuntimeError('Vault source changed during compilation')
    preserve(OUTPUT.with_suffix('.build.json'))
    preserve(OUTPUT)
    os.replace(staged, OUTPUT)
    write_json(OUTPUT.with_suffix('.build.json'), {'inputs': inputs, 'outputSha256': sha(OUTPUT)})
    print(OUTPUT)


if __name__ == '__main__':
    main()
