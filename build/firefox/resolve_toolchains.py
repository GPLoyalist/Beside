"""Resolve the arm64-hosted CI toolchains of the approved Firefox release, without executing them.

The release's decision task lists every toolchain task by label. Records match toolchains.lock.json;
Rust has no arm64-Linux Mozilla build and is pinned from the official release in build-lock.json.
"""
import json
import concurrent.futures
from pathlib import Path
from urllib.request import urlopen

ROOT = 'https://firefox-ci-tc.services.mozilla.com/api'
REVISION = '0c469c2352451630bc69fc328c9f0c589c6c534d'
TOOLCHAINS = {
    'toolchain-linux64-aarch64-clang-22': 'clang',
    'toolchain-linux64-aarch64-cbindgen': 'cbindgen',
    'toolchain-linux64-aarch64-node-22': 'node',
    'toolchain-sysroot-aarch64-linux-gnu': 'sysroot-aarch64-linux-gnu',
    'toolchain-sysroot-wasm32-wasi-clang-22': 'sysroot-wasm32-wasi',
    'toolchain-onnxruntime-aarch64-apple-darwin': 'onnxruntime-aarch64-apple-darwin',
}


def get(path):
    with urlopen(ROOT + path, timeout=45) as response:
        return json.load(response)


def resolve(label, tree, labels):
    task_id = labels[label]
    detail = get('/queue/v1/task/' + task_id)
    status = get('/queue/v1/task/' + task_id + '/status')['status']
    run = max(item['runId'] for item in status['runs'] if item['state'] == 'completed')
    artifact = f'public/build/{tree}.tar.zst'
    if artifact not in {a['name'] for a in get(f'/queue/v1/task/{task_id}/runs/{run}/artifacts')['artifacts']}:
        raise RuntimeError(f'{label} has no {artifact}')
    base = f'/queue/v1/task/{task_id}/runs/{run}/artifacts/'
    cot = get(base + 'public/chain-of-trust.json')
    hashes = cot['artifacts'][artifact]
    if cot.get('taskId') != task_id or not hashes.get('sha256'):
        raise RuntimeError('Missing matching artifact digest')
    Path('/output/' + task_id + '-task.json').write_text(json.dumps(detail, indent=2) + '\n')
    Path('/output/' + task_id + '-cot.json').write_text(json.dumps(cot, indent=2) + '\n')
    return {'tree': tree, 'artifact': artifact, 'extract': True, 'task': task_id, 'run': run,
            'name': detail['metadata']['name'], 'source': detail['metadata']['source'],
            'created': detail['created'], 'url': ROOT + base + artifact, 'sha256': hashes['sha256']}


index = get(f'/index/v1/tasks/gecko.v2.mozilla-release.revision.{REVISION}.firefox')
build = next(task for task in index.get('tasks', []) if task['namespace'].endswith('.macosx64-aarch64-add-on-devel'))
decision = get('/queue/v1/task/' + build['taskId'])['taskGroupId']
labels = get(f'/queue/v1/task/{decision}/artifacts/public/label-to-taskid.json')
with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
    inputs = list(pool.map(lambda item: resolve(item[0], item[1], labels), TOOLCHAINS.items()))
Path('/output/toolchain-inputs.json').write_text(json.dumps(inputs, indent=2) + '\n')
print(json.dumps({'decisionTask': decision, 'toolchains': inputs}, indent=2))
