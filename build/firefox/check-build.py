"""Small offline checks before the expensive Firefox build; no package bootstrap.

Runs only in the ARM builder via run-build.sh --check. Target executables are
inspected as Mach-O, never executed in Linux. The host records input/output hashes.
"""
import ast
import ctypes
import json
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import sys

TOOLS = Path('/work/toolchains')
OUT = Path('/work/obj/arm64-check')


def require_elf_arm64(path):
    with Path(path).open('rb') as stream:
        header = stream.read(20)
    if (header[:6] != b'\x7fELF\x02\x01'
            or int.from_bytes(header[18:20], 'little') != 183):
        raise RuntimeError(f'Host tool/library is not an ARM64 ELF: {path}')


def require_macho_arm64(path):
    with Path(path).open('rb') as stream:
        header = stream.read(16)
    if len(header) != 16:
        raise RuntimeError(f'Truncated Mach-O: {path}')
    magic, cpu, subtype, kind = struct.unpack('<4I', header)
    if magic != 0xfeedfacf or cpu != 0x100000c or kind != 2:
        raise RuntimeError(f'Target is not a macOS ARM64 executable: {path}')


def run(args, timeout=180):
    args = [str(arg) for arg in args]
    print('+ ' + ' '.join(args), flush=True)
    result = subprocess.run(args, check=False, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, timeout=timeout)
    print(result.stdout, end='', flush=True)
    result.check_returncode()
    return result.stdout.strip()


def check_configure(path):
    # Inspect only literal substitutions; do not execute generated Python to read them.
    tree = ast.parse(path.read_text())
    values = {}
    for node in tree.body:
        if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict)
                and any(isinstance(t, ast.Name) and t.id == 'substs' for t in node.targets)):
            values = {key.value: value.value for key, value in zip(node.value.keys, node.value.values)
                      if isinstance(key, ast.Constant) and isinstance(value, ast.Constant)}
    expected = {'RUST_HOST_TARGET': 'aarch64-unknown-linux-gnu',
                'RUST_TARGET': 'aarch64-apple-darwin', 'OS_TARGET': 'Darwin',
                'DEVELOPER_OPTIONS': '1'}
    if any(values.get(key) != value for key, value in expected.items()):
        raise RuntimeError('Firefox host/target/developer settings differ: '
                           + repr({key: values.get(key) for key in expected}))


def main():
    if sys.platform != 'linux' or platform.machine() not in ('aarch64', 'arm64'):
        raise SystemExit('Use the offline linux/arm64 builder')
    OUT.mkdir(parents=True, exist_ok=True)
    lock = json.loads(Path('/config/build-lock.json').read_text())
    sdk = Path('/sdk') / lock['macosSdk']['name']
    tools = {name: TOOLS / relative for name, relative in {
        'clang': 'clang/bin/clang', 'clang++': 'clang/bin/clang++',
        'lld': 'clang/bin/ld64.lld', 'rustc': 'rustc/bin/rustc',
        'cargo': 'rustc/bin/cargo', 'cbindgen': 'cbindgen/cbindgen',
        'node': 'node/bin/node'}.items()}
    for path in [Path(sys.executable), *tools.values(), TOOLS / 'clang/lib/libclang.so']:
        require_elf_arm64(path)
    # Loading libclang proves its host shared-library dependencies resolve too.
    ctypes.CDLL(str(TOOLS / 'clang/lib/libclang.so'))
    versions = {name: run([path, '--version']) for name, path in tools.items()}
    if run([tools['node'], '-p', 'process.arch']) != 'arm64':
        raise RuntimeError('Node is not executing as ARM64')
    rust_info = run([tools['rustc'], '-vV'])
    if ('host: aarch64-unknown-linux-gnu' not in rust_info
            or f"release: {lock['rust']['version']}" not in rust_info):
        raise RuntimeError('Rust host/version differs from the locked release')
    flags = ['--target=aarch64-apple-darwin', '-isysroot', str(sdk),
             '-mmacosx-version-min=11.0', '-fuse-ld=lld']
    os.environ['MACOSX_DEPLOYMENT_TARGET'] = '11.0'
    c = OUT / 'probe.c'
    c.write_text('#include <stdio.h>\nint main(void) { puts("arm64"); return 0; }\n')
    cpp = OUT / 'probe.cpp'
    cpp.write_text('#include <vector>\nint main() { std::vector<int> v{1,2}; return v.size() != 2; }\n')
    rust = OUT / 'probe.rs'
    rust.write_text('fn main() { println!("arm64"); }\n')
    run([tools['clang'], *flags, c, '-o', OUT / 'c-macos'])
    run([tools['clang++'], *flags, '-stdlib=libc++', cpp, '-o', OUT / 'cpp-macos'])
    # Explicit linker/SDK; no rustup, network resolution or ambient host settings.
    rust_args = [tools['rustc'], '--target', 'aarch64-apple-darwin', rust,
                 '-C', f"linker={tools['clang']}", '-o', OUT / 'rust-macos']
    for flag in flags:
        rust_args.extend(['-C', 'link-arg=' + flag])
    run(rust_args)
    for name in ('c-macos', 'cpp-macos', 'rust-macos'):
        require_macho_arm64(OUT / name)
    check_packaging()
    # This configures the actual Firefox object directory but does not compile Firefox.
    run([sys.executable, 'mach', 'configure'], timeout=600)
    check_configure(Path('/work/obj/config.status'))
    (OUT / 'report.json').write_text(json.dumps({
        'host': platform.machine(), 'target': 'aarch64-apple-darwin',
        'versions': versions, 'rust': rust_info, 'configure': True,
        'outputs': ['c-macos', 'cpp-macos', 'rust-macos']}, indent=2) + '\n')
    print('ARM tools, macOS ARM C/C++/Rust links and Firefox configure passed.', flush=True)


def check_packaging():
    """Exercise the actual bundle assembler and Mach-O stripping before compiling."""
    import tempfile
    for name in ('rsync', 'make', 'unzip', 'zstd'):
        if not shutil.which(name):
            raise RuntimeError(f'Missing packaging tool: {name}')
    run(['rsync', '--version'])
    for name in ('llvm-strip', 'llvm-objcopy', 'llvm-ar'):
        run([TOOLS / 'clang/bin' / name, '--version'])
    run([TOOLS / 'rustc/lib/rustlib/aarch64-unknown-linux-gnu/bin/rust-objcopy', '--version'])
    with tempfile.TemporaryDirectory(prefix='package-check-', dir=OUT) as directory:
        root = Path(directory)
        stage = root / 'stage'
        stage.mkdir()
        shutil.copy2(OUT / 'c-macos', stage / 'probe')
        run([TOOLS / 'clang/bin/llvm-strip', '-x', '-S', stage / 'probe'])
        require_macho_arm64(stage / 'probe')
        (stage / 'probe-link').symlink_to('probe')
        (stage / 'resource.txt').write_text('packaging probe\n')
        skeleton = root / 'skeleton'
        (skeleton / 'Resources/English.lproj').mkdir(parents=True)
        (skeleton / 'excluded.in').write_text('exclude this')
        (root / 'Info.plist').write_text('<?xml version="1.0"?><plist version="1.0"><dict/></plist>')
        (root / 'macos-files').write_text('probe\nprobe-link\n')
        (root / 'macos-copy-files').write_text('probe-link\n')
        bundle = root / 'Probe.app'
        spec = {'bundle': str(bundle), 'stage': str(stage), 'skeleton': str(skeleton),
                'lproj': 'English.lproj', 'info_plist': str(root / 'Info.plist'),
                'macos_files': str(root / 'macos-files'),
                'macos_copy_files': str(root / 'macos-copy-files'), 'pkginfo': 'APPL????',
                'copies': [str(root / 'Copy.app')]}
        (root / 'spec.json').write_text(json.dumps(spec))
        run([sys.executable, Path.cwd() / 'python/mozbuild/mozbuild/action/assemble_macos_bundle.py', root / 'spec.json'])
        for app in (bundle, root / 'Copy.app'):
            require_macho_arm64(app / 'Contents/MacOS/probe')
            assert not (app / 'Contents/MacOS/probe-link').is_symlink()
            assert (app / 'Contents/MacOS/probe-link').read_bytes() == (stage / 'probe').read_bytes()
            assert (app / 'Contents/Resources/resource.txt').read_text() == 'packaging probe\n'
            assert not (app / 'Contents/excluded.in').exists()
    print('Actual macOS bundle assembly, link dereference and Mach-O strip passed.', flush=True)


if __name__ == '__main__':
    main()
