# Contributing

Start with [BUILDING](docs/BUILDING.md) and [ARCHITECTURE](docs/ARCHITECTURE.md). This is a developer preview; keep changes focused on a concrete user flow and preserve native Firefox policy and human confirmations.

For a pull request, describe the trigger, resulting behavior and relevant tests. Separate source/mock checks from disposable-app checks and live-provider results. Do not claim a build or GUI outcome you did not run. Reuse valid build inputs and run checks appropriate to the changed area rather than rebuilding every native component for a documentation change.

Do not commit `.local/`, profiles, conversation history, tokens, API keys, Keychain material, private screenshots, downloaded SDKs or dependency archives. Use synthetic fixtures and redact sensitive values from logs. Dependency changes require updated pins, provenance and review of install/runtime behavior; avoid host installer shortcuts.

Keep first-party and upstream license notices intact. Explain changes to Firefox overlays and verify them against the pinned source. Avoid introducing a new storage or control subsystem when the existing browser/service path already provides the behavior.

For ordinary bugs, include OS/CPU, source revision, the command or GUI steps, expected/actual results and bounded sanitized logs. For security-sensitive reports, follow [SECURITY](SECURITY.md) instead of posting credentials or exploit details publicly.
