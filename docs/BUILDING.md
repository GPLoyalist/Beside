# Building Beside

Run commands from the repository root. To install the DMG, see [Using Beside](USAGE.md#install-the-preview).

## Validated source build

### v0.2.0 developer preview

The [v0.2.0 source](https://github.com/GPLoyalist/Beside/tree/v0.2.0) pins the Beside version in [the distribution lock](../build/distribution-lock.json). macOS and the bundled CLI display `0.2.0`. The browser engine version remains Firefox 157.0.1. The engine build number and the Beside release number are independent.

The preview uses the public checkout and existing verified inputs. App assembly [omits four packages and adjusts their importers](../DEPENDENCY_ADAPTATIONS.md). The shipped JavaScript inventory and modified file hashes are in `Beside.app/Contents/Resources/beside/build-info.json`.

The [v0.2.0 DMG](https://github.com/GPLoyalist/Beside/releases/tag/v0.2.0) contains build `e5858770d50a`. On an Apple Silicon Mac running macOS 27.2.1 (`26B131`), the app passed 8 distribution checks, 37 LaunchServices checks and 280 headless checks. The mounted app matched the verified bundle and passed strict signature verification on the macOS host. These checks used disposable profiles. We did not use a personal account or a live model.

The app declares macOS 13.5.0 as its minimum. Node and the Keychain helper target 13.5, and the other 21 native binaries target 11.0. Execution on macOS 13.5 remains unverified. The app is ad-hoc signed and has no Apple notarization.

To create the disk image from a verified app in the public checkout, run the following commands. This step is separate from installation and publication.

```sh
python3.12 build/beside.py run dmg
cd .local/dist/v0.2.0
shasum -a 256 -c SHA256SUMS
```

The `dmg` stage checks the reviewed `LICENSES/` tree and the app verification records. It uses `hdiutil makehybrid` and `convert`, removes creator IDs and Finder information from the temporary HFS+ catalog, and mounts the resulting image read-only. It compares the app and notices against the source files and checks the signature before writing the checksum. The image contains Beside.app, an Applications shortcut and the Notices folder.

### v0.1.0 developer preview

The [v0.1.0 DMG](https://github.com/GPLoyalist/Beside/releases/tag/v0.1.0) uses the source tree at [`e7703ed`](https://github.com/GPLoyalist/Beside/tree/v0.1.0). The build reused the existing Firefox build, rebuilt the Keychain helper and reassembled the app. The helper now explicitly targets macOS 13.5.

The app takes the highest minimum macOS version across its native binaries. Of the 23 arm64 binaries in this DMG, 21 target 11.0 and two (Node and the Keychain helper) target 13.5. The resulting `LSMinimumSystemVersion` is **13.5.0**. Check your own build with this command.

```sh
plutil -extract LSMinimumSystemVersion raw .local/dist/Beside.app/Contents/Info.plist
```

The app passed `verify-distribution`. The mounted DMG passed checksum, filesystem, file comparison and ad-hoc signature checks. We did not repeat the full launch or headless suites for this DMG or run it on macOS 13.5.

### Earlier full build and runtime checks

Revision `7eb2ac2693c88e401d0189f21b3d742f3e1e7fd8` completed `python3.12 build/beside.py run product --jobs 2` on 2026-12-02 UTC, on macOS 27.2.1 (`26B131`), Apple Silicon. Preparation used fresh generated paths in the public checkout and existing pinned Docker images; no private development dependency tree, runtime, object files or app output was copied in. This was not a newly provisioned Mac.

The resulting app passed the distribution checks, all 37 LaunchServices checks and all 280 headless checks. These cover app launch, the compiled panel, browser operations, the bundled CLI and clean shutdown using disposable synthetic profiles. Code-signing checks ran on the macOS host outside a sandbox. Actual account authentication, live model inference and human visual review were outside this run; the installed app was not replaced.

That earlier helper inherited its deployment target from the build environment, which raised the minimum OS for that build to 27.2.0. The v0.1.0 build pins the helper target explicitly.

Build and verification receipts remain local under `.local/beside-build/`; `python3.12 build/beside.py status` checks whether they still match the current inputs.

## Prerequisites

- An Apple Silicon Mac running macOS. The validated environment and resulting app requirement are listed above. The locally compiled helper can affect the combined app's minimum OS version; the SDK version is not a runtime requirement.
- Python 3.12.x available as `python3.12`, Docker Desktop with a working Linux arm64 engine, and Xcode command-line tools for the macOS credential helper and signing tools.
- Network access during input preparation, and substantial space for source archives, extracted Firefox sources, toolchains, SDK, dependency trees and object files. A reliable minimum free-disk figure has not been measured.
- Enough Docker memory for native compilation. An earlier non-LTO two-job build used about 5.3 GB; this is an observation, not a total host RAM requirement. Leave headroom for macOS and Docker. `--jobs N` limits compilation concurrency.

No system Node is required to run the assembled app. Build tools and the embedded Node version are pinned by repository lock files. An upstream Firefox.app is an optional development smoke-test input, not a product-build prerequisite. Do not substitute an arbitrary SDK, Node, pnpm or toolchain when a pin check fails.

## Build and inspect

```sh
python3.12 build/beside.py status
python3.12 build/beside.py run product --dry-run
python3.12 build/beside.py run product
```

Preparation obtains fixed inputs and verifies their hashes and applicable signatures. Download containers are distinct from offline extraction, dependency installation and compilation containers. The latter use network-none. The product path does not require running a host npm/pnpm/pip installer. Do not replace a failed verified-input step with an unpinned installer.

The exact pinned Rust 1.95.0 release uses historical signature verification: certificate, manifest, detached signature and component hashes are checked before `sqv` evaluates policy at `2026-04-16T12:26:52Z`, with signatures restricted to that UTC release day. Its old certificate bindings do not pass current default policy. The existing SHA1 second-preimage cutoff is unchanged, SHA1 collision resistance remains rejected, and the manifest signature uses SHA512. This exception does not apply to other releases or changed pins, which require fresh review; it does not change host/global crypto policy.

`product` expands preparation, compilation, assembly and verification stages, including disposable headless and LaunchServices app execution; it excludes installation. Running it can therefore launch a synthetic app instance. Completion records bind inputs to outputs; valid completed stages are reused. Standalone stage commands require their predecessors to be ready. `status --verify` checks content more deeply; it is useful for suspected corruption, not required before every build.

The assembled output is `.local/dist/Beside.app`. The Firefox object tree is separate under `.local/beside-build/obj/`. Local signing is ad-hoc; this does not produce a notarized distribution or establish third-party redistribution readiness.

## Run without installing

```sh
open .local/dist/Beside.app
.local/dist/Beside.app/Contents/Resources/beside/cli/beside status --json
```

Opening the app is an explicit GUI action and creates/uses its normal browser profile. Keep personal browsing separate when testing changes. The packaged CLI can inspect an existing instance without launching it; `app start` is the explicit launch command.

## Verify and optionally install

`verify-app` launches a byte-identical copy of the signed app with credential access blocked in a fresh profile. `verify-headless` replaces the service entry in a separate copy, signs that copy locally and checks that only the entry and its signing data changed. Its synthetic account and loopback model exercise the panel and CLI without using personal credentials.

`verify-distribution` checks the assembled bundle, including nested archives, for known test-only identifiers and retired Firefox experiment markers. A match fails the check.

The build pipeline provides distribution, headless and LaunchServices verification stages using disposable synthetic profiles. These checks are separate from a successful compile and may launch an app. Read their implementation before using them on a machine where GUI interaction is inappropriate.

```sh
python3.12 build/beside.py run verify-distribution verify-headless verify-app
# Optional: installs or replaces /Applications/Beside.app after the required checks.
python3.12 build/beside.py run install
```

Installation is not part of the default source-build command. It supports a first installation or replacement of an existing app, verifies the app, preserves any previous installation for recovery and checks the installed copy. It does not install a shell PATH entry. Human UX, actual account authentication and live provider inference remain separate verification boundaries.

## Rebuild and recover

Use `status` to identify the stale or failed stage and inspect its recorded logs. Preserve archives and object files; a failed compile is not a reason to discard all caches. Retry the affected stage after fixing its cause. `--force` deliberately reruns completed work; use it only when needed. Do not edit receipts to manufacture completion.

Service or UI changes usually need app assembly and relevant app verification; Firefox patches or mozconfig changes require the native overlay/check/build path. Only one build should run in a workspace. If a process is killed, inspect the cause and reduce jobs when appropriate rather than claiming all kills prove insufficient memory. A missing pinned input, unsupported tool or signature mismatch is a failure to investigate, not permission to install a substitute.
