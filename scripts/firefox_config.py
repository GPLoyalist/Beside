"""Local development Firefox preferences; no personal profile reuse."""
import re
import time

def preferences(port, *, check=False):
    origin = "http://127.0.0.1:" + str(port)
    prefs = {
        "marionette.port": 0, "marionette.log.level": "Info",
        "browser.shell.checkDefaultBrowser": False, "browser.startup.page": 0,
        "browser.startup.homepage": "about:blank", "browser.newtabpage.enabled": False,
        "browser.aboutwelcome.enabled": False, "browser.sessionstore.resume_from_crash": False,
        "startup.homepage_welcome_url": "", "startup.homepage_welcome_url.additional": "",
        "browser.startup.homepage_override.mstone": "ignore",
        "app.update.auto": False, "app.update.enabled": False,
        "app.update.background.scheduling.enabled": False, "app.update.url": origin + "/blocked-update",
        "extensions.update.enabled": False, "extensions.getAddons.cache.enabled": False,
        "extensions.systemAddon.update.enabled": False,
        "datareporting.policy.dataSubmissionEnabled": False,
        "datareporting.healthreport.uploadEnabled": False,
        "toolkit.telemetry.enabled": False, "toolkit.telemetry.unified": False,
        "toolkit.telemetry.server": origin + "/blocked-telemetry",
        "toolkit.telemetry.reportingpolicy.firstRun": False,
        "browser.safebrowsing.phishing.enabled": False, "browser.safebrowsing.malware.enabled": False,
        "browser.safebrowsing.downloads.enabled": False,
        "network.captive-portal-service.enabled": False, "network.connectivity-service.enabled": False,
        "browser.region.update.enabled": False, "browser.region.network.url": "",
        "browser.search.update": False, "services.settings.server": origin + "/blocked-settings",
        "network.trr.mode": 5, "network.prefetch-next": False, "network.dns.disablePrefetch": True,
        "network.http.speculative-parallel-limit": 0, "browser.urlbar.speculativeConnect.enabled": False,
        "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": port,
        "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": port,
        "network.proxy.no_proxies_on": "127.0.0.1,localhost",
        "network.proxy.socks_remote_dns": True,
    }
    if not check:
        # Keep Firefox networking and security defaults, including system proxy
        # selection. These harness restrictions belong only to disposable checks.
        for name in list(prefs):
            if name.startswith(('network.', 'browser.safebrowsing.', 'browser.region.')) or name in (
                'services.settings.server', 'browser.search.update',
                'browser.urlbar.speculativeConnect.enabled',
                'browser.newtabpage.enabled', 'browser.sessionstore.resume_from_crash',
            ):
                prefs.pop(name)
        prefs['browser.startup.page'] = 3  # Restore the development browsing session.
    return prefs


def wait_port(process, log, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("Firefox exited before Marionette listener: " + str(process.returncode))
        text = log.read_text(errors="replace")
        match = re.search(r"Listening on port (\d+)", text)
        if match:
            return int(match.group(1))
        time.sleep(0.05)
    raise TimeoutError("No Marionette listening port in Firefox log")
