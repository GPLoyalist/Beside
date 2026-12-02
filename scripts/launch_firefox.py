#!/usr/bin/env python3
"""Attach the conversation UI to a dedicated development Firefox window; stdlib only.

Requires an already-running conversation service. Never installs dependencies,
modifies Firefox.app, reuses a personal profile, or prints the service token.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'browser'))
from marionette_client import MarionetteClient
from runtime_config import ROOT, LOCAL, FIREFOX, clean_environment, verify_runtime
from firefox_config import preferences, wait_port
from firefox_profile import FirefoxProfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--connection', type=Path, required=True)
    parser.add_argument('--headless', action='store_true')
    parser.add_argument('--check', action='store_true', help='verify panel load, then close the isolated Firefox')
    args = parser.parse_args()
    connection = json.loads(args.connection.read_text())
    parsed = urlparse(connection['origin'])
    if parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port or parsed.path:
        raise ValueError('Expected a loopback conversation service origin')
    token = connection['token']
    if not isinstance(token, str) or len(token) != 64 or any(ch not in '0123456789abcdef' for ch in token):
        raise ValueError('Invalid service token')
    verify_runtime()
    manager = FirefoxProfile(LOCAL, check=args.check)
    profile = manager.acquire()
    state = {'stopped': True}
    try:
        run_browser(args, connection, token, profile, state)
    finally:
        manager.release(stopped=state['stopped'])


def run_browser(args, connection, token, profile, state):
    prefs = preferences(urlparse(connection['origin']).port, check=args.check)
    (profile / 'user.js').write_text('\n'.join(f'user_pref({json.dumps(k)}, {json.dumps(v)});' for k, v in prefs.items()))
    command = [str(FIREFOX.resolve()), '--no-remote', '--marionette', '--remote-allow-system-access', '--profile', str(profile)]
    if args.check:
        command.append('about:blank')
    if args.headless or args.check:
        command.insert(1, '--headless')
    env = clean_environment('firefox')
    log = profile / 'firefox.log'
    client = process = None
    try:
        with log.open('wb') as output:
            process = subprocess.Popen(command, env=env, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        state['stopped'] = False
        client = MarionetteClient.connect(wait_port(process, log))
        client.request('WebDriver:NewSession', {})
        client.request('Marionette:SetContext', {'value': 'chrome'})
        result = client.execute((ROOT / 'browser/firefox-panel.js').read_text(), [connection['origin'] + '/#token=' + token])
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            loaded = client.execute("""
              const browser = Services.wm.getMostRecentWindow('navigator:browser').document.getElementById('beside-conversation-browser');
              return {uri: browser.currentURI?.spec.split('#')[0], remote: browser.isRemoteBrowser,
                content: browser.browsingContext?.isContent, width: browser.getBoundingClientRect().width};
            """)
            if loaded['uri'] == connection['origin'] + '/' and loaded['width'] >= 300:
                break
            time.sleep(.1)
        else:
            raise RuntimeError('Conversation content browser did not load')
        if not loaded['remote'] or not loaded['content']:
            raise RuntimeError('Panel must be unprivileged remote content')
        result.update(loaded)
        if args.check:
            result['panel'] = client.execute((ROOT / 'browser/check-panel.js').read_text(), [(ROOT / 'src/panel/message-format.mjs').read_text()], asynchronous=True)
            if not result['panel'].get('ready'):
                (profile / 'panel-check.json').write_text(json.dumps(result, indent=2))
                raise RuntimeError('Panel JavaScript bootstrap or authenticated WebSocket failed')
        (profile / 'panel-check.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result))
        if not args.check:
            print('Beside conversation panel open. Ctrl+C closes this isolated Firefox.')
            while process.poll() is None:
                time.sleep(.5)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            if process and process.poll() is None:
                if client:
                    try:
                        client.request('Marionette:Quit', {'flags': ['eAttemptQuit']})
                    except Exception:
                        pass  # Shutdown can close the socket before its response.
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=10)
        finally:
            if client:
                client.close()
            state['stopped'] = process is None or process.poll() is not None


if __name__ == '__main__':
    main()
