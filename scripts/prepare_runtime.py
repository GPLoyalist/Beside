#!/usr/bin/env python3
"""Prepare the pinned Node archive in a checkout-local cache; no host package manager."""
import json
import shutil
import sys
from uuid import uuid4
from runtime_config import ROOT, NODE, digest
from portable_inputs import prepare
sys.path.insert(0, str(ROOT / 'build'))
from artifacts import runtime_inputs, write_json


def stage_node(cache, pins):
    archive = cache / pins["node"]["archiveUrl"].rsplit("/", 1)[1]
    source = cache / "unpacked" / archive.name.removesuffix(".tar.gz") / "bin/node"
    if digest(archive) != pins["node"]["archiveSha256"] or digest(source) != pins["node"]["executableSha256"]:
        raise RuntimeError("Reviewed Node artifact does not match pins")
    if NODE.is_file() and not NODE.is_symlink() and digest(NODE) == pins["node"]["executableSha256"]:
        return
    NODE.parent.mkdir(parents=True, exist_ok=True)
    if NODE.exists() or NODE.is_symlink():
        NODE.rename(NODE.with_name(".previous-node-" + uuid4().hex))
    shutil.copy2(source, NODE)
    NODE.chmod(0o755)
    if digest(NODE) != pins["node"]["executableSha256"]:
        raise RuntimeError("Staged Node differs from pins")


def main():
    pins = json.loads((ROOT / "runtime-lock.json").read_text())
    inputs = runtime_inputs(ROOT, pins)
    stage_node(prepare("runtime"), pins)
    if runtime_inputs(ROOT, pins) != inputs:
        raise RuntimeError('Runtime preparation inputs changed during execution')
    write_json(ROOT / '.local/runtime-preparation.json', {'inputs': inputs})
    print(f"Pinned checkout-local Node: {NODE}. Execution is a separate check.")


if __name__ == "__main__":
    main()
