import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from runtime_config import clean_environment, LOCAL


class EnvironmentTests(unittest.TestCase):
    def test_shell_injection_auth_proxy_and_debug_settings_are_not_inherited(self):
        poison = {name: 'FAKE_UNTRUSTED_VALUE' for name in (
            'NODE_OPTIONS', 'NODE_PATH', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
            'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_PROFILE', 'HTTPS_PROXY',
            'NODE_TLS_REJECT_UNAUTHORIZED', 'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES')}
        with patch.dict(os.environ, poison):
            env = clean_environment('test')
        self.assertTrue(all(name not in env for name in poison))
        self.assertEqual(env['OPENAI_LOG'], 'off')
        self.assertEqual(env['ANTHROPIC_LOG'], 'off')
        self.assertEqual(env['WS_NO_BUFFER_UTIL'], '1')
        self.assertTrue(Path(env['HOME']).is_relative_to(LOCAL))


if __name__ == '__main__':
    unittest.main()
