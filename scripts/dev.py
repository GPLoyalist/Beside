#!/usr/bin/env python3
"""Start the pinned Mac service and isolated Firefox. Never installs packages."""
import argparse
import json
import os
import signal
import socket
import subprocess
import sys
import time
from uuid import uuid4
from runtime_config import ROOT, LOCAL, NODE, clean_environment, verify_runtime


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='headless panel smoke check, then stop')
    parser.add_argument('--test', action='store_true', help='run Node tests without opening Firefox')
    args = parser.parse_args()
    verify_runtime(browser=not args.test)
    env = clean_environment()
    if args.test:
        tests = sorted(str(p) for p in (ROOT / 'tests').glob('*.test.mjs'))
        return subprocess.call([str(NODE), '--test', *tests], cwd=ROOT, env=env)
    data = LOCAL / 'sessions'
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    run = LOCAL / 'runs' / uuid4().hex
    run.mkdir(parents=True, mode=0o700)
    connection = run / 'connection.json'
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    env.update(BESIDE_DATA_DIR=str(data), BESIDE_CONNECTION_FILE=str(connection), BESIDE_PORT=str(port))
    if args.check:
        # Panel smoke uses no personal credentials or real Keychain record.
        env['BESIDE_AUTH_MODE'] = 'disabled'
    process = None
    try:
        with (run / 'service.log').open('wb') as output:
            process = subprocess.Popen([str(NODE), str(ROOT / 'scripts/dev-server.mjs')], cwd=ROOT, env=env,
                                       stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        deadline = time.monotonic() + 20
        while not connection.exists():
            if process.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError(f'Service did not start; see {run / "service.log"}')
            time.sleep(.05)
        command = [sys.executable, str(ROOT / 'scripts/launch_firefox.py'), '--connection', str(connection)]
        if args.check:
            command.append('--check')
        return subprocess.call(command, cwd=ROOT, env=clean_environment('launcher'))
    except KeyboardInterrupt:
        return 130
    finally:
        if process and process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()


if __name__ == '__main__':
    sys.exit(main())
