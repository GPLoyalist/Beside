"""Development profiles live outside the build's disposable-profile cleanup."""
import fcntl
from uuid import uuid4


class FirefoxProfile:
    def __init__(self, local, *, check=False):
        self.local = local
        self.check = check
        self.path = local / 'browser-data' / ('check-' + uuid4().hex if check else 'development')
        self.lock = None

    def acquire(self):
        self.path.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = (self.path / 'beside-launcher.lock').open('a')
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lock.close()
            self.lock = None
            raise RuntimeError('Beside development Firefox is already running; close it before restarting.') from None
        return self.path

    def release(self, *, stopped):
        try:
            # A failed/aborted shutdown must never expose a live profile to pruning.
            if self.check and stopped:
                archive = self.local / 'profiles'
                archive.mkdir(parents=True, exist_ok=True, mode=0o700)
                self.path.rename(archive / self.path.name)
        finally:
            if self.lock:
                self.lock.close()
                self.lock = None
