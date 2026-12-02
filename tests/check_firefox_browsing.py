"""Opt-in real Firefox check; no accounts or paid model calls. Keeps local evidence."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import threading
import time
from uuid import uuid4
ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT / 'browser')]
from runtime_config import LOCAL, FIREFOX, clean_environment, verify_runtime
from firefox_config import preferences, wait_port
from firefox_profile import FirefoxProfile
from marionette_client import MarionetteClient

class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<title>Beside browsing check</title>Local browsing check')
    def log_message(self, *args):
        pass

def main():
    verify_runtime()
    evidence = LOCAL / 'validation' / ('firefox-browsing-' + uuid4().hex)
    evidence.mkdir(parents=True, mode=0o700)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Page)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}/'
    report = {}
    try:
        for attempt in (1, 2):
            profile = FirefoxProfile(evidence)
            path = profile.acquire()
            (path / 'user.js').write_text('\n'.join(f'user_pref({json.dumps(k)}, {json.dumps(v)});' for k, v in preferences(server.server_port).items()))
            log = evidence / f'firefox-{attempt}.log'
            process = client = None
            try:
                with log.open('wb') as output:
                    process = subprocess.Popen([str(FIREFOX.resolve()), '--headless', '--no-remote', '--marionette', '--remote-allow-system-access', '--profile', str(path)], env=clean_environment('firefox'), stdout=output, stderr=subprocess.STDOUT)
                client = MarionetteClient.connect(wait_port(process, log))
                client.request('WebDriver:NewSession', {})
                if attempt == 1:
                    client.request('WebDriver:Navigate', {'url': 'https://example.com/'})
                    title = client.value(client.request('WebDriver:GetTitle'))
                    assert title == 'Example Domain', title
                    report['externalHTTPS'] = True
                    client.request('WebDriver:Navigate', {'url': url})
                    assert client.value(client.request('WebDriver:GetTitle')) == 'Beside browsing check'
                    client.request('WebDriver:AddCookie', {'cookie': {'name': 'beside_check', 'value': 'retained', 'path': '/', 'expiry': int(time.time()) + 3600}})
                    client.execute("localStorage.setItem('beside_check', 'retained')")
                    report['ordinaryHTTP'] = True
                else:
                    deadline = time.monotonic() + 15
                    while time.monotonic() < deadline:
                        current = client.value(client.request('WebDriver:GetCurrentURL'))
                        if current == url:
                            break
                        time.sleep(.1)
                    assert current == url, f'Session not restored: {current}'
                    report['tabRestored'] = True
                    cookies = client.value(client.request('WebDriver:GetCookies'))
                    assert any(c['name'] == 'beside_check' and c['value'] == 'retained' for c in cookies)
                    assert client.execute("return localStorage.getItem('beside_check')") == 'retained'
                    report['cookieAndStorageRetained'] = True
                client.request('Marionette:Quit', {'flags': ['eAttemptQuit']})
                process.wait(timeout=15)
                assert process.returncode == 0, process.returncode
            finally:
                if client:
                    client.close()
                if process and process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                profile.release(stopped=process is None or process.poll() is not None)
        report['normalExitBothRuns'] = True
    finally:
        server.shutdown()
        server.server_close()
        (evidence / 'result.json').write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps({'evidence': str(evidence), **report}, indent=2))

if __name__ == '__main__':
    main()
