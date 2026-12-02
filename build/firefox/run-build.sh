#!/bin/bash
set -euo pipefail
export HOME=/work/build-home
export MOZBUILD_STATE_PATH=/work/mozbuild-state
export MOZCONFIG=/config/mozconfig
export MOZ_FETCHES_DIR=/work/toolchains
export MACH_BUILD_PYTHON_NATIVE_PACKAGE_SOURCE=none
export CARGO_NET_OFFLINE=true
export PIP_NO_INDEX=1
export PYTHONPYCACHEPREFIX=/work/build-home/python-pycache
export PATH=/work/toolchains/clang/bin:/work/toolchains/rustc/bin:/work/toolchains/node/bin:/usr/local/bin:/usr/bin:/bin
export LD_LIBRARY_PATH=/work/toolchains/clang/lib:/work/toolchains/rustc/lib
mkdir -p "$HOME" "$MOZBUILD_STATE_PATH" /work/logs
cd "${BESIDE_SOURCE:?BESIDE_SOURCE must name the read-only verified source}"
if [[ "${1:-}" == "--check" ]]; then
  python3 /config/check-build.py 2>&1 | tee /work/logs/firefox-check.log
  exit 0
fi
python3 mach build -j"${BESIDE_JOBS:?beside.py sets BESIDE_JOBS from Docker CPU and memory}" 2>&1 | tee /work/logs/firefox-build.log
# Real files under obj/dist/firefox/*.app. DMG and signing are Mac-side steps of the app stage.
MACH=1 make -C /work/obj stage-package 2>&1 | tee /work/logs/firefox-stage.log
