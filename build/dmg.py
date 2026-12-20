"""Build a read-only preview disk image from the tested app, without installing it."""
import mmap
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

from artifacts import check_tree, fingerprint, preserve, sha, tree_entries, write_json
from distribution import audit_bundle, copy_file, policy
from verify_app import check_headless


def normalize_hfs(raw, epoch):
    """Strip creator IDs and Finder metadata added by makehybrid to its HFS+ catalog.

    Operate only on our unpublished, single-extent scratch image. FinderInfo on
    sealed files would otherwise invalidate the mounted app's strict signature.
    """
    def require(condition):
        if not condition:
            raise RuntimeError('Unexpected makehybrid HFS+ layout')

    with raw.open('r+b') as stream, mmap.mmap(stream.fileno(), 0) as data:
        def u16(offset):
            return struct.unpack_from('>H', data, offset)[0]

        def u32(offset):
            return struct.unpack_from('>I', data, offset)[0]

        # Apple partition map produced by makehybrid -hfs.
        part = 1024
        require(data[512:514] == b'PM' and u32(516) == 2 and data[part:part+2] == b'PM')
        require(data[part+48:part+58] == b'Apple_HFS\0')
        base = 512 * u32(part + 8)
        end = base + 512 * u32(part + 12)
        header, alternate = base + 1024, end - 1024
        require(1536 <= base < header < alternate and end == len(data))
        require(data[header:header+4] == data[alternate:alternate+4] == b'H+\0\4')
        block = u32(header + 40)
        require(block >= 512 and base + block * u32(header + 44) == end)
        catalog = base + block * u32(header + 288)
        blocks = u32(header + 292)
        limit = catalog + block * blocks
        require(blocks == u32(header + 284) and header + 512 <= catalog < limit <= alternate)
        node_size = u16(catalog + 32)
        require(512 <= node_size <= 32768 and node_size & (node_size - 1) == 0)
        expected = u32(header + 32) + u32(header + 36) + 1  # Files, folders and volume root.
        stamp = struct.pack('>I', epoch + 2082844800)  # HFS+ dates start in 1904.
        number = u32(catalog + 24)
        seen, records, entries = set(), 0, 0
        while number:
            start = catalog + number * node_size
            stop = start + node_size
            require(number not in seen and stop <= limit and data[start + 8] == 255)
            seen.add(number)
            count = u16(start + 10)
            require(0 < count < node_size // 2)
            for i in range(count):
                offset = stop - 2 * (i + 1)
                key, following = start + u16(offset), start + u16(offset - 2)
                require(start + 14 <= key < following <= stop - 2 * (count + 1))
                record = key + 2 + u16(key)
                require(record + 2 <= following)
                kind = u16(record)
                require(kind in (1, 2, 3, 4))
                records += 1
                if kind in (1, 2):  # Folder or file, never a thread record.
                    require(record + 80 <= following)
                    data[record+12:record+32] = stamp * 4 + bytes(4)
                    data[record+32:record+40] = bytes(8)
                    data[record+48:record+80] = bytes(32)
                    entries += 1
            number = u32(start)
        require(entries == expected and records == u32(catalog + 20))
        for offset in (header, alternate):
            data[offset+16:offset+32] = stamp * 2 + bytes(4) + stamp
        data.flush()


def notices(root):
    # Only the public checkout carries the distribution notices.
    entries = tree_entries(root / 'LICENSES')
    if fingerprint(entries) != policy(root)['licenseTreeSha256']:
        raise RuntimeError('Distribution licenses differ from the reviewed files')
    files = ['LICENSE', 'THIRD_PARTY_NOTICES.md']
    files.extend('LICENSES/' + name for name, entry in entries.items() if not entry.get('directory'))
    if any((root / name).is_symlink() or not (root / name).is_file() for name in files):
        raise RuntimeError('Expected regular license files')
    return {name: sha(root / name) for name in sorted(files)}


def inputs(pipeline):
    return {'packager': sha(Path(__file__)), 'notices': notices(pipeline.b.ROOT),
            'receipts': {name: sha(pipeline.work / (name + '.json')) for name in
                         ('app', 'verify-distribution', 'verify-app', 'verify-headless')}}


def output(pipeline):
    tag = 'v' + policy(pipeline.b.ROOT)['releaseVersion']
    return pipeline.app.parent / tag / f'Beside-{tag}-macOS-arm64.dmg'


def check_dmg(pipeline, verify=False):
    receipt = pipeline.b.read_json(pipeline.work / 'dmg.json')
    if not receipt or not pipeline.check_verification(verify)[0] or not check_headless(pipeline, verify)[0]:
        return False, '검증된 공개 앱으로 DMG 생성 필요'
    image = output(pipeline)
    sums = image.with_name('SHA256SUMS')
    if (receipt.get('inputs') != inputs(pipeline) or image.parent.is_symlink()
            or image.is_symlink() or not image.is_file() or sums.is_symlink() or not sums.is_file()
            or receipt.get('sha256') != sha(image)
            or sums.read_bytes() != f"{receipt['sha256']}  {image.name}\n".encode()):
        return False, '현재 앱·고지·DMG·SHA256SUMS와 기록이 다름'
    return True, f'{image.name} 읽기 전용 마운트·내용·서명·해시 확인'


def verify_image(image, mount, pipeline, expected, manifest):
    run = subprocess.run
    run(['/usr/bin/hdiutil', 'verify', str(image)], check=True)
    run(['/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-owners', 'on',
         '-mountpoint', str(mount), str(image)], check=True)
    try:
        app = mount / 'Beside.app'
        if (not os.statvfs(mount).f_flag & os.ST_RDONLY
                or {p.name for p in mount.iterdir()} != {'Applications', 'Beside.app', 'Notices'}
                or (mount / 'Applications').readlink() != Path('/Applications')
                or not check_tree(app, manifest, True)
                or not check_tree(mount / 'Notices', expected, True)):
            raise RuntimeError('Mounted image differs from the verified app or notices')
        audit_bundle(app, policy(pipeline.b.ROOT), (Path.home(), pipeline.b.ROOT))
        run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(app)], check=True)
    finally:
        run(['/usr/bin/hdiutil', 'detach', str(mount)], check=True)


def package(pipeline):
    if not pipeline.check_verification(True)[0] or not check_headless(pipeline, True)[0]:
        raise RuntimeError('Run both application verification stages before packaging')
    source = inputs(pipeline)
    image = output(pipeline)
    work = Path(tempfile.mkdtemp(prefix='.staging-dmg-', dir=image.parent.parent))
    stage, mount, release = work / 'stage', work / 'mount', work / 'release'
    for folder in (stage, mount, release):
        folder.mkdir()
    shutil.copytree(pipeline.app, stage / 'Beside.app', symlinks=True, copy_function=copy_file)
    (stage / 'Applications').symlink_to('/Applications')
    for name, digest in source['notices'].items():
        target = stage / 'Notices' / name
        target.parent.mkdir(exist_ok=True, parents=True)
        copy_file(pipeline.b.ROOT / name, target)
        if sha(target) != digest:
            raise RuntimeError('License input changed while packaging')
    audit_bundle(stage / 'Notices', policy(pipeline.b.ROOT), (Path.home(), pipeline.b.ROOT))
    manifest = pipeline.b.read_json(pipeline.work / 'app.json')['entries']
    raw, candidate = work / 'raw.dmg', release / image.name
    subprocess.run(['/usr/bin/hdiutil', 'makehybrid', '-hfs', '-hfs-volume-name', 'Beside',
                    '-o', str(raw), str(stage)], check=True)
    normalize_hfs(raw, int((pipeline.app / 'Contents/Info.plist').stat().st_mtime) // 86400 * 86400)
    subprocess.run(['/usr/bin/hdiutil', 'convert', str(raw), '-format', 'UDZO', '-o', str(candidate)], check=True)
    verify_image(candidate, mount, pipeline, tree_entries(stage / 'Notices'), manifest)
    if inputs(pipeline) != source:
        raise RuntimeError('Release inputs changed during packaging')
    digest = sha(candidate)
    (release / 'SHA256SUMS').write_text(f'{digest}  {candidate.name}\n')
    preserve(image.parent)
    release.rename(image.parent)
    write_json(pipeline.work / 'dmg.json', {'inputs': source, 'sha256': digest})


if __name__ == '__main__':
    import beside
    package(beside.PRODUCT)
