# Developer-preview limitations

- The public source build and app checks passed on macOS 27.2.1 arm64. That bundle declares macOS 27.2.0 as its minimum; older macOS versions and other OS/CPU targets have not been tested. See the [validated build](BUILDING.md#validated-source-build). A Firefox deployment target or Node requirement alone does not establish app compatibility.
- Builds are locally ad-hoc signed. There is no Developer ID/notarized release or configured automatic-update channel. Source-build verification and binary distribution are separate work.
- The CLI exposes both implemented and explicitly unimplemented commands. [CLI](CLI.md) lists the unsupported surfaces; availability is not a claim of complete browser parity.
- `page key` is not implemented. `page upload` is not implemented; no working native-picker command is provided, and privileged path injection is not supported. There is no OS keyboard automation.
- Standalone attachment management and arbitrary-tab password enumeration/fill are not public commands. Explicit task attachments and scoped task login capabilities have narrower ownership boundaries.
- Runtime request replay is finite and in memory. Timeout, interruption or a lost response can leave a write's result unknown. Native work can continue; do not automatically resubmit with a new identity.
- Print/dialog/open requests, model-run acceptance and translation acceptance are not proof of completed user-visible work. Translation may fetch native models and reload. Scanned PDF recognition and PDF layout understanding are not supplied by text extraction.
- Model catalogs can be memory snapshots. A stored key or configured connection is not an authenticated network health check. Provider behavior, live authentication/refresh and actual paid inference require separate validation.
- Native confirmations, Keychain access and OS/browser policies can require human action. Tests using synthetic credentials do not establish personal-account success.

Use a disposable profile for development and retain your own backups before testing data-changing code. See [BUILDING](BUILDING.md) for cache recovery and [SECURITY](../SECURITY.md) for reporting sensitive issues.
