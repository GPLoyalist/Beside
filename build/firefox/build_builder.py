"""Build from an allowlisted local context, offline; record exact inputs and image."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4

CONFIG = Path(__file__).resolve().parent
sys.path.insert(0, str(CONFIG.parent))
from artifacts import builder_inputs, fingerprint, sha, write_json


def main():
    work = CONFIG.parents[1] / '.local/firefox-build'
    lock = json.loads((CONFIG / 'build-lock.json').read_text())
    packages = json.loads((CONFIG / 'builder-packages.lock.json').read_text())
    if packages['baseImage'] != lock['images']['builderBase']:
        raise RuntimeError('Builder package lock belongs to a different base image')
    bases = [line.split()[1] for line in (CONFIG / 'Dockerfile').read_text().splitlines()
             if line.startswith('FROM ')]
    if bases != [lock['images']['builderBase']]:
        raise RuntimeError('Dockerfile base differs from the locked builder base')
    inputs = builder_inputs(CONFIG)
    context = work / 'builder-contexts' / uuid4().hex
    (context / 'packages').mkdir(parents=True)
    for name in ('Dockerfile', 'builder-packages.lock.json', 'install_builder_packages.py'):
        shutil.copy2(CONFIG / name, context / name)
    for package in packages['packages']:
        source = work / 'input/builder' / package['filename']
        if sha(source) != package['sha256']:
            raise RuntimeError('Builder package hash mismatch: ' + source.name)
        shutil.copy2(source, context / 'packages' / source.name)
    # A missing base must not silently fetch a new image.
    subprocess.run(['docker', 'image', 'inspect', lock['images']['builderBase']],
                   check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['docker', 'build', '--platform', lock['images']['platform'], '--network=none',
                    '--pull=false', '--progress=plain', '--label',
                    'dev.beside.builder-inputs=' + fingerprint(inputs),
                    '-t', lock['images']['builder'], str(context)], check=True)
    if builder_inputs(CONFIG) != inputs:
        raise RuntimeError('Builder inputs changed during build; no completion receipt written')
    info = json.loads(subprocess.check_output(['docker', 'image', 'inspect', lock['images']['builder']], text=True))[0]
    if (info['Architecture'] != lock['images']['architecture']
            or info['Config']['Labels'].get('dev.beside.builder-inputs') != fingerprint(inputs)):
        raise RuntimeError('Built image does not match requested inputs')
    write_json(work / 'builder-image.json', {'inputs': inputs, 'imageId': info['Id']})


if __name__ == '__main__':
    main()
