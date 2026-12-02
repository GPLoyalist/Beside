#!/usr/bin/env python3
"""Run the headless Mac check and record scoped host metadata. Stdlib only."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from runtime_config import ROOT, LOCAL, FIREFOX


def snapshot():
    home = Path.home()
    targets = [home / p for p in (
        'Library/Application Support/Firefox', 'Library/Application Support/Mozilla',
        'Library/Caches/Firefox', 'Library/Caches/Mozilla', 'Library/Caches/org.mozilla.firefox',
        'Library/Preferences/org.mozilla.firefox.plist',
        'Library/Saved Application State/org.mozilla.firefox.savedState')]
    temp = Path(tempfile.gettempdir())
    targets.extend(p for p in temp.iterdir() if any(n in p.name.lower() for n in ('firefox', 'mozilla')))
    state = {}
    for target in targets:
        paths = [target, *target.rglob('*')] if target.is_dir() else [target]
        for path in paths:
            if path.exists():
                info = path.stat()
                state[str(path)] = {'mtimeNs': info.st_mtime_ns, 'size': info.st_size, 'directory': path.is_dir()}
    processes = subprocess.check_output(['/bin/ps', '-axo', 'pid,ppid,comm'], text=True)
    matches = [line for line in processes.splitlines() if str(ROOT) in line or str(FIREFOX.resolve()) in line]
    return {'paths': state, 'projectProcesses': matches}


def main():
    before = snapshot()
    run = LOCAL / 'validation' / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    run.mkdir(parents=True, exist_ok=True)
    with (run / 'mac-panel.log').open('w') as output:
        result = subprocess.run([sys.executable, str(ROOT / 'scripts/dev.py'), '--check'],
                                stdout=output, stderr=subprocess.STDOUT)
    after = snapshot()
    data = {'at': datetime.now(timezone.utc).isoformat(), 'run': str(run), 'returncode': result.returncode,
            'scope': 'Known Firefox support/cache/preferences/saved-state and named temp paths; metadata only, not whole-host monitoring',
            'changedHostPaths': [p for p, value in after['paths'].items() if before['paths'].get(p) != value],
            'newProjectProcessesRemaining': [p for p in after['projectProcesses'] if p not in before['projectProcesses']],
            'before': before, 'after': after}
    (run / 'host-footprint.json').write_text(json.dumps(data, indent=2) + '\n')
    print(json.dumps({k: data[k] for k in ('run', 'returncode', 'changedHostPaths', 'newProjectProcessesRemaining')}, indent=2))
    return result.returncode


if __name__ == '__main__':
    sys.exit(main())
