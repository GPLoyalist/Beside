"""Profile lifetime and network-policy regressions; stdlib only."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from firefox_config import preferences
from firefox_profile import FirefoxProfile


class ProfileTests(unittest.TestCase):
    def test_normal_network_defaults_and_session_restore(self):
        prefs = preferences(12345)
        self.assertFalse(any(k.startswith('network.') for k in prefs))
        self.assertNotIn('services.settings.server', prefs)
        self.assertNotIn('browser.safebrowsing.phishing.enabled', prefs)
        self.assertEqual(prefs['browser.startup.page'], 3)
        self.assertFalse(prefs['toolkit.telemetry.enabled'])

    def test_check_remains_disposable_and_restricted(self):
        prefs = preferences(12345, check=True)
        self.assertEqual(prefs['network.proxy.http_port'], 12345)
        self.assertEqual(prefs['browser.startup.page'], 0)

    def test_persistent_profile_survives_restart_and_rejects_concurrent_launcher(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp)
            first = FirefoxProfile(local)
            path = first.acquire()
            (path / 'state').write_text('retained')
            second = FirefoxProfile(local)
            with self.assertRaisesRegex(RuntimeError, 'already running'):
                second.acquire()
            first.release(stopped=True)
            self.assertEqual(second.acquire(), path)
            self.assertEqual((path / 'state').read_text(), 'retained')
            second.release(stopped=True)
            self.assertFalse((local / 'profiles').exists())

    def test_only_stopped_check_profiles_enter_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp)
            live = FirefoxProfile(local, check=True)
            live.acquire()
            live.release(stopped=False)
            self.assertTrue(live.path.exists())
            self.assertFalse((local / 'profiles').exists())
            stopped = FirefoxProfile(local, check=True)
            stopped.acquire()
            stopped.release(stopped=True)
            self.assertFalse(stopped.path.exists())
            self.assertTrue((local / 'profiles' / stopped.path.name).is_dir())


if __name__ == '__main__':
    unittest.main()
