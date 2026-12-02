"""Runtime pins and a clean environment, not an OS sandbox. Stdlib only."""
import hashlib
import json
from pathlib import Path
import platform
import sys

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / '.local'
NODE = LOCAL / 'runtime/node/bin/node'
FIREFOX = LOCAL / 'runtime/Firefox.app/Contents/MacOS/firefox'


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def verify_runtime(browser=True):
    pins = json.loads((ROOT / 'runtime-lock.json').read_text())
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise RuntimeError('This runtime baseline requires macOS arm64')
    if sys.version_info[:2] != (3, 12):
        raise RuntimeError('Python version differs from runtime-lock.json')
    if NODE.is_symlink():
        raise RuntimeError('Runtime Node must be checkout-local; run runtime stage')
    for path, expected in [(NODE, pins['node']['executableSha256']),
                           (ROOT / pins['javascript']['lockfile'], pins['javascript']['sha256'])]:
        if digest(path) != expected:
            raise RuntimeError(f'Runtime pin mismatch: {path}')
    if browser and (not FIREFOX.is_file() or digest(FIREFOX) != pins['firefox']['executableSha256']):
        raise RuntimeError('Optional upstream Firefox smoke fixture missing or mismatched; product build does not require it')
    return pins


def clean_environment(kind='node'):
    home = LOCAL / 'home' / kind
    temp = LOCAL / 'tmp' / kind
    for path in (home, temp):
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return {
        'HOME': str(home), 'TMPDIR': str(temp), 'LANG': 'en_US.UTF-8',
        'PATH': f'{NODE.parent}:/usr/bin:/bin',
        'WS_NO_BUFFER_UTIL': '1', 'WS_NO_UTF_8_VALIDATE': '1',
        'OPENAI_LOG': 'off', 'ANTHROPIC_LOG': 'off',
        'AWS_EC2_METADATA_DISABLED': 'true',
        'MOZ_CRASHREPORTER_DISABLE': '1', 'MOZ_NO_REMOTE': '1',
    }
