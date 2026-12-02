"""Verify and stage CI tools offline; publish only fully extracted, hashed trees."""
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from artifacts import check_tree, preserve, sha, tree_entries, write_json

ELF_MACHINES = {'arm64': 183, 'amd64': 62}


def archive_name(record):
    # Same artifact names exist for every host CPU; the hash keeps old and new archives apart.
    return f"{record['tree']}-{record['sha256'][:16]}.tar.zst"


def foreign_executables(root, machine):
    """Executables the builder would have to emulate. Shared objects of other targets are allowed."""
    found = []
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in files:
            path = Path(directory) / name
            if path.is_symlink() or not path.lstat().st_mode & 0o111 or '.so' in name:
                continue
            with path.open('rb') as stream:
                header = stream.read(20)
            if (header[:4] == b'\x7fELF' and int.from_bytes(header[16:18], 'little') in (2, 3)
                    and int.from_bytes(header[18:20], 'little') != machine):
                found.append(path.relative_to(root).as_posix())
    return found


def unpack(record, archive, root, machine=ELF_MACHINES['arm64']):
    name = record['artifact'].split('/')[-1]
    tree_name = record['tree']
    if sha(archive) != record['sha256']:
        raise RuntimeError('Artifact checksum mismatch: ' + name)
    root.mkdir(parents=True, exist_ok=True)
    target = root / tree_name
    receipt = root / (tree_name + '.verify.json')
    inputs = {'archiveSha256': record['sha256'], 'extractorSha256': sha(Path(__file__)),
              'integrityCodeSha256': sha(Path(__file__).resolve().parents[1] / 'artifacts.py')}
    if receipt.is_file():
        previous = json.loads(receipt.read_text())
        if previous.get('inputs') == inputs and target.is_dir() and check_tree(target, previous.get('entries'), True):
            return {'name': name, 'reused': True}
    staging = root / ('.staging-' + tree_name + '-' + uuid4().hex)
    staging.mkdir()
    confined_root = staging / tree_name

    def confined(path):
        if not path.resolve().is_relative_to(confined_root.resolve()):
            raise RuntimeError('Archive path leaves its toolchain tree: ' + str(path))

    with archive.open('rb') as stream:
        header = stream.read(512)
    if header[:4] == b'\x28\xb5\x2f\xfd':
        command = ['/usr/bin/zstd', '-dc', str(archive)]
    elif header[257:262] == b'ustar':
        command = ['/bin/cat', str(archive)]
    else:
        raise RuntimeError('Unrecognized archive format: ' + name)
    count = size = 0
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        try:
            with tarfile.open(fileobj=process.stdout, mode='r|') as tar:
                for member in tar:
                    count += 1
                    size += member.size
                    if count > 300_000 or size > 20 * 1024**3:
                        raise RuntimeError('Archive exceeds extraction bounds')
                    path = PurePosixPath(member.name)
                    if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] != tree_name:
                        raise RuntimeError('Unexpected archive path: ' + member.name)
                    if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                        raise RuntimeError('Unexpected archive member: ' + member.name)
                    destination = staging.joinpath(*path.parts)
                    confined(destination)
                    if member.issym() or member.islnk():
                        link = PurePosixPath(member.linkname)
                        if link.is_absolute():
                            raise RuntimeError('Absolute archive link: ' + member.name)
                        confined((destination.parent if member.issym() else staging).joinpath(*link.parts))
                    # Explicit member/link confinement above is the boundary; tarfile's own
                    # filter is turned off so it neither adds to nor replaces those checks.
                    options = {'filter': 'fully_trusted'} if hasattr(tarfile, 'data_filter') else {}
                    tar.extract(member, staging, set_attrs=False, **options)
                    if member.isfile() or member.isdir():
                        os.chmod(destination, member.mode & 0o777)
            if process.wait() != 0:
                raise RuntimeError('Decompression failed: ' + name)
        except BaseException:
            process.kill()
            process.wait()
            raise
    entries = tree_entries(confined_root)
    if not entries:
        raise RuntimeError('Empty toolchain archive: ' + name)
    foreign = foreign_executables(confined_root, machine)
    if foreign:
        raise RuntimeError(f'{name} has executables for another CPU: ' + ', '.join(foreign[:5]))
    # Old trees remain recoverable. A crash before the receipt cannot mark success.
    preserve(receipt)
    preserve(target)
    confined_root.rename(target)
    write_json(receipt, {'inputs': inputs, 'entries': entries})
    return {'name': name, 'members': count, 'expandedBytes': size}


def main():
    if sys.platform != 'linux':
        raise SystemExit('Use the offline builder container')
    records = json.loads(Path('/config/toolchains.lock.json').read_text())
    machine = ELF_MACHINES[json.loads(Path('/config/build-lock.json').read_text())['images']['architecture']]
    for record in records:
        if sys.argv[1:] and record['tree'] not in sys.argv[1:]:
            continue
        result = unpack(record, Path('/input') / archive_name(record), Path('/toolchains'), machine)
        print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
