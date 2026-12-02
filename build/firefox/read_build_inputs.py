"""Read the pinned upstream build metadata in the preparation container."""
import concurrent.futures
import sys
from urllib.request import urlopen

ROOT = 'https://raw.githubusercontent.com/mozilla-firefox/firefox/0c469c2352451630bc69fc328c9f0c589c6c534d/'
URLS = sys.argv[1:] or [
    'https://archive.mozilla.org/pub/firefox/releases/157.0.1/mac/en-US/',
    ROOT + 'taskcluster/kinds/build/macosx.yml',
    ROOT + 'browser/config/mozconfigs/macosx64/cross',
    ROOT + 'browser/config/mozconfigs/macosx64-aarch64/common-opt',
    ROOT + 'taskcluster/gecko_taskgraph/util/cached_tasks.py',
]
def read(url):
    try:
        with urlopen(url, timeout=30) as response:
            return url, response.read(100_000).decode()
    except Exception as error:
        return url, str(error)
with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
    for url, body in pool.map(read, URLS):
        print(url, '\n', body, '\n')
