"""Portable app payload and bounded privacy audit. Never reads credential stores.

Scan actual packaged bytes, including native binaries and nested ZIP resources.
Report finding types and artifact names only, never matched secret values.
"""
import io
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import shutil
import stat
import subprocess
from urllib.parse import quote
import zipfile

from artifacts import fingerprint, sha, write_json
from product_overlay import validate_links

ZIP_SUFFIXES = ('.ja', '.zip', '.jar', '.xpi')
SECRET_PATTERNS = {
    'private-key': re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=\r\n]{48,}'),
    'openai-key': re.compile(rb'\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b'),
    'github-token': re.compile(rb'\bgh[pousr]_[A-Za-z0-9]{36,}\b'),
    'aws-access-key': re.compile(rb'\bAKIA(?![A-Z0-9]*EXAMPLE)[A-Z0-9]{16}\b'),
}


def policy(root):
    result = json.loads((Path(root) / 'build/distribution-lock.json').read_text())
    if result.get('schemaVersion') != 1:
        raise RuntimeError('Unsupported distribution policy')
    version = result.get('releaseVersion')
    if not isinstance(version, str) or len(version) > 64 or not re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}', version):
        raise RuntimeError('Invalid Beside release version')
    return result


def copy_file(source, target):
    # Copy data and executable mode only; no Finder comments, origin URLs or ACLs.
    # macOS fcopyfile (used by shutil.copyfile) propagates quarantine even with
    # COPYFILE_DATA. Read/write bytes so source metadata cannot enter the payload.
    with Path(source).open('rb') as incoming, Path(target).open('wb') as outgoing:
        shutil.copyfileobj(incoming, outgoing, length=1024 * 1024)
    Path(target).chmod(Path(source).stat().st_mode & 0o777)
    return str(target)


def copy_service(root, destination, rules):
    source = Path(root) / 'src'
    actual = {p.relative_to(source).as_posix() for p in source.rglob('*') if p.is_file() or p.is_symlink()}
    allowed = set(rules['serviceFiles'])
    if actual != allowed:
        raise RuntimeError('Service payload differs from distribution file allowlist')
    for name in sorted(allowed):
        relative = PurePosixPath(name)
        if relative.is_absolute() or '..' in relative.parts or (source / name).is_symlink():
            raise RuntimeError('Service payload must contain regular files at relative paths')
        target = Path(destination) / name
        target.parent.mkdir(parents=True, exist_ok=True)
        copy_file(source / name, target)


def copy_cli(root, destination, rules):
    # The CLI launcher and its entry module; the launcher stays executable.
    source = Path(root) / 'cli'
    actual = {p.relative_to(source).as_posix() for p in source.rglob('*') if p.is_file() or p.is_symlink()}
    allowed = set(rules['cliFiles'])
    if actual != allowed:
        raise RuntimeError('CLI payload differs from distribution file allowlist')
    for name in sorted(allowed):
        if '/' in name or (source / name).is_symlink():
            raise RuntimeError('CLI payload must contain regular top-level files')
        Path(destination).mkdir(parents=True, exist_ok=True)
        copy_file(source / name, Path(destination) / name)
    if not os.access(Path(destination) / 'beside', os.X_OK):
        raise RuntimeError('CLI launcher must be executable')


def copy_dependencies(source, destination, rules):
    # Read from the verified installation. Only the separate app copy is adapted.
    source = Path(source).resolve()
    validate_links(source)
    excluded = set(rules['dependencyExcludedPaths'])
    directories = set(rules['dependencyExcludedDirectoryNames'])
    omitted = {source / '.pnpm' / (name.replace('/', '+') + '@' + version)
               for name, version in rules['dependencyOmissions'].items()}
    patches = rules['dependencyPatches']
    applied = set()

    def ignore(directory, names):
        relative = Path(directory).relative_to(source)
        ignored = []
        for name in names:
            path = Path(directory) / name
            if ((relative / name).as_posix() in excluded or path in omitted
                    or (name in directories and path.is_dir())
                    or (path.is_symlink() and not omitted.isdisjoint(path.resolve().parents))):
                ignored.append(name)
        return ignored

    def copy_runtime_file(original, target):
        name = Path(original).relative_to(source).as_posix()
        result = copy_file(original, target)
        if name in patches:
            patch = patches[name]
            if sha(target) != patch['upstreamSha256']:
                raise RuntimeError(f'Unexpected dependency patch input: {name}')
            data = Path(target).read_bytes()
            for old, new in patch['edits']:
                if not old or data.count(old.encode()) != 1:
                    raise RuntimeError(f'Unexpected dependency patch context: {name}')
                data = data.replace(old.encode(), new.encode())
            Path(target).write_bytes(data)
            if sha(target) != patch['packagedSha256']:
                raise RuntimeError(f'Unexpected dependency patch result: {name}')
            applied.add(name)
        return result

    shutil.copytree(source, destination, symlinks=True, ignore=ignore, copy_function=copy_runtime_file)
    if applied != set(patches):
        raise RuntimeError('Missing dependency patch target')
    validate_links(destination)


def packaged_runtime_lock(pins):
    return {'schemaVersion': 1, 'scope': 'Packaged Beside runtime',
            'node': {key: pins['node'][key] for key in ('version', 'platform', 'archiveUrl', 'archiveSha256',
                                                      'executableSha256', 'teamIdentifier', 'runtimePayload')},
            'javascript': {key: pins['javascript'][key] for key in ('lockfile', 'sha256')}}


def package_identities(root):
    found = set()
    for store in (root / 'node_modules/.pnpm').iterdir():
        modules = store / 'node_modules'
        if store.is_symlink() or not modules.is_dir():
            continue
        for entry in modules.iterdir():
            packages = list(entry.iterdir()) if entry.name.startswith('@') and entry.is_dir() else [entry]
            for package in packages:
                if package.is_symlink() or not (package / 'package.json').is_file():
                    continue
                metadata = json.loads((package / 'package.json').read_text())
                found.add((metadata['name'], metadata['version']))
    return found


def dependency_inventory(root):
    root = Path(root)
    rules = policy(root)
    reviewed = {(item['name'], item['version']): item for item in json.loads((root / 'reviewed-packages.json').read_text())
                if not item['optional']}
    omitted = set(rules['dependencyOmissions'].items())
    if package_identities(root) != set(reviewed) or not omitted.issubset(reviewed):
        raise RuntimeError('Dependency identities differ from reviewed non-optional packages')
    packages = []
    for name, version in sorted(set(reviewed) - omitted):
        row = {key: reviewed[name, version][key] for key in ('name', 'version', 'integrity', 'url')}
        prefix = f".pnpm/{name.replace('/', '+')}@{version}/node_modules/{name}/"
        changes = {path[len(prefix):]: patch['packagedSha256'] for path, patch in rules['dependencyPatches'].items()
                   if path.startswith(prefix)}
        if changes:
            row['modifiedFiles'] = changes
        packages.append(row)
    return packages


def write_build_info(payload, inputs, pins, packages, version):
    write_json(Path(payload) / 'build-info.json', {
        'schemaVersion': 1, 'product': 'Beside', 'version': version, 'inputSha256': fingerprint(inputs),
        'signing': 'ad-hoc-local-development',
        'node': {'version': pins['node']['version'], 'upstreamExecutableSha256': pins['node']['executableSha256']},
        'packages': packages,
    })


def path_markers(private_roots):
    result = set()
    for root in private_roots:
        value = str(Path(root).absolute()).rstrip('/')
        if not value:
            raise RuntimeError('Privacy marker cannot be filesystem root')
        for text in (value, value.replace('/', '\\/'), quote(value, safe='')):
            for encoding in ('utf-8', 'utf-16le', 'utf-16be'):
                result.add(text.encode(encoding))
    return sorted(result)


def audit_bundle(app, rules, private_roots, check_xattrs=True):
    app = Path(app)
    validate_links(app)
    markers = path_markers(private_roots)
    forbidden = set(rules['forbiddenNames'])
    retired = [value.encode('utf-8') for value in rules['forbiddenProductMarkers']]
    findings = set()
    counts = {'files': 0, 'bytes': 0, 'archives': 0, 'archiveMembers': 0, 'archiveExpandedBytes': 0, 'links': 0}

    def names(label):
        for part in PurePosixPath(label).parts:
            if part in forbidden or part.startswith(('.env.', '._')):
                findings.add((label, 'forbidden-file-or-directory'))
        dependency_prefix = 'Contents/Resources/beside/node_modules/'
        if label.startswith(dependency_prefix) and label[len(dependency_prefix):] in rules['dependencyExcludedPaths']:
            findings.add((label, 'package-manager-metadata'))
        if '.bin' in PurePosixPath(label).parts:
            findings.add((label, 'package-manager-shim'))

    def scan(stream, label, maximum):
        tail = b''
        length = 0
        overlap = max([16384, *(len(value) for value in markers + retired)])
        while chunk := stream.read(1024 * 1024):
            length += len(chunk)
            if length > maximum:
                raise RuntimeError('Distribution audit byte limit exceeded: ' + label)
            data = tail + chunk
            if any(value in data for value in markers):
                findings.add((label, 'private-build-path'))
            if any(value in data for value in retired):
                findings.add((label, 'test-only-code'))
            for kind, expression in SECRET_PATTERNS.items():
                if expression.search(data):
                    findings.add((label, kind))
            tail = data[-overlap:]
        return length

    def archive(stream, label, depth):
        if depth > rules['maximumArchiveDepth']:
            raise RuntimeError('Distribution archive nesting limit exceeded: ' + label)
        counts['archives'] += 1
        with zipfile.ZipFile(stream) as zipped:
            seen = set()
            for info in zipped.infolist():
                member = PurePosixPath(info.filename)
                child = label + '::' + info.filename
                if member.is_absolute() or '..' in member.parts or info.filename in seen:
                    raise RuntimeError('Unsafe/duplicate distribution archive member: ' + child)
                seen.add(info.filename)
                names(info.filename)
                scan(io.BytesIO(info.filename.encode()), child, rules['maximumArchiveMemberBytes'])
                if info.is_dir():
                    continue
                if info.flag_bits & 1 or info.file_size > rules['maximumArchiveMemberBytes']:
                    raise RuntimeError('Encrypted/oversized distribution archive member: ' + child)
                if stat.S_ISLNK(info.external_attr >> 16):
                    raise RuntimeError('Distribution ZIP links are unsupported: ' + child)
                counts['archiveMembers'] += 1
                counts['archiveExpandedBytes'] += info.file_size
                if counts['archiveExpandedBytes'] > rules['maximumArchiveExpandedBytes']:
                    raise RuntimeError('Distribution archive expansion limit exceeded')
                with zipped.open(info) as contents:
                    length = scan(contents, child, rules['maximumArchiveMemberBytes'])
                if length != info.file_size:
                    raise RuntimeError('Distribution archive member length mismatch: ' + child)
                if info.filename.lower().endswith(ZIP_SUFFIXES):
                    archive(io.BytesIO(zipped.read(info)), child, depth + 1)

    for directory, dirs, files in os.walk(app, followlinks=False):
        for name in sorted(dirs + files):
            path = Path(directory) / name
            relative = path.relative_to(app).as_posix()
            names(relative)
            scan(io.BytesIO(relative.encode()), relative, rules['maximumFileBytes'])
            if path.is_symlink():
                counts['links'] += 1
                target = os.readlink(path)
                if Path(target).is_absolute():
                    findings.add((relative, 'absolute-link'))
                scan(io.BytesIO(target.encode()), relative, rules['maximumFileBytes'])
            elif path.is_file():
                counts['files'] += 1
                with path.open('rb') as stream:
                    counts['bytes'] += scan(stream, relative, rules['maximumFileBytes'])
                if name.lower().endswith(ZIP_SUFFIXES):
                    archive(path, relative, 1)
            elif not path.is_dir():
                raise RuntimeError('Distribution contains a special file: ' + relative)

    if check_xattrs:
        # Attribute values can contain private URLs/comments, so never print them.
        output = subprocess.run(['/usr/bin/xattr', '-rs', str(app)], capture_output=True, text=True, check=True).stdout
        for line in output.splitlines():
            path, separator, name = line.rpartition(': ')
            if not separator or name not in rules['allowedExtendedAttributes']:
                relative = str(Path(path).relative_to(app)) if separator else 'unknown'
                findings.add((relative, 'unexpected-extended-attribute'))
    if findings:
        raise RuntimeError('Distribution audit rejected: ' + json.dumps(
            [{'file': name, 'kind': kind} for name, kind in sorted(findings)], ensure_ascii=False))
    return {**counts, 'privatePathsAbsent': True, 'credentialPatternsAbsent': True,
            'portableLinks': True, 'metadataExcluded': True, 'extendedAttributesChecked': check_xattrs}


def verify(pipeline):
    if not pipeline.check_app(True)[0]:
        raise RuntimeError('Distribution verification requires the current signed app')
    inputs = pipeline.distribution_inputs()
    rules = policy(pipeline.b.ROOT)
    info = plistlib.loads((pipeline.app / 'Contents/Info.plist').read_bytes())
    build = json.loads((pipeline.app / 'Contents/Resources/beside/build-info.json').read_text())
    if info.get('CFBundleShortVersionString') != rules['releaseVersion'] or build.get('version') != rules['releaseVersion']:
        raise RuntimeError('Packaged Beside version differs from the distribution lock')
    payload = pipeline.app / 'Contents/Resources/beside'
    packages = dependency_inventory(pipeline.b.ROOT)
    if build['packages'] != packages or package_identities(payload) != {(p['name'], p['version']) for p in packages}:
        raise RuntimeError('Packaged dependency inventory mismatch')
    for path, patch in rules['dependencyPatches'].items():
        if sha(payload / 'node_modules' / path) != patch['packagedSha256']:
            raise RuntimeError('Packaged dependency patch mismatch')
    result = audit_bundle(pipeline.app, rules, (Path.home(), pipeline.b.ROOT))
    node = pipeline.app / 'Contents/Resources/beside/runtime/node/bin/node'
    if node.is_symlink():
        raise RuntimeError('Packaged Node must be a regular executable')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--verbose=2', str(pipeline.app)], check=True)
    probe = json.loads(subprocess.check_output([str(node), '-p',
        'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,patch:require("node:zlib").constants.BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH})'],
        env={'HOME': '/var/empty', 'PATH': '/usr/bin:/bin'}, text=True))
    if probe != {'version': 'v' + pipeline.b.RUNTIME['node']['version'], 'platform': 'darwin', 'arch': 'arm64', 'patch': -17}:
        raise RuntimeError('Packaged Node runtime/version/security marker mismatch')
    # The packaged CLI runs with the bundled Node only: no system Node on PATH.
    launcher = pipeline.app / 'Contents/Resources/beside/cli/beside'
    cli = json.loads(subprocess.check_output([str(launcher), 'version', '--json'],
        env={'HOME': '/var/empty', 'PATH': '/usr/bin:/bin'}, text=True))
    if not cli.get('ok') or cli['result']['cli'].get('protocolVersion') != 1 or cli['result'].get('node') != 'v' + pipeline.b.RUNTIME['node']['version']:
        raise RuntimeError('Packaged CLI launcher did not run on the bundled Node')
    if cli['result'].get('version') != rules['releaseVersion']:
        raise RuntimeError('Packaged CLI reported a different Beside version')
    result.update(nodeRuntime=True, signatureVerified=True, cliLauncher=True)
    if pipeline.distribution_inputs() != inputs:
        raise RuntimeError('Distribution inputs changed during verification')
    write_json(pipeline.work / 'verify-distribution.json', {'inputs': inputs, 'checks': result,
               'node': probe, 'hostTrustCheck': 'unsandboxed-macOS'})
    print('Signed app privacy, portable payload and bundled Node checks passed.')
