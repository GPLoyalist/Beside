# Beside

Beside is a Firefox-based AI browser for macOS on Apple Silicon. It combines a conversation panel, browser-aware web tasks, and a local command-line interface. This is a developer preview, not a production binary release.

[한국어](README.ko.md) · [Build from source](docs/BUILDING.md) · [Use and configure models](docs/USAGE.md) · [CLI](docs/CLI.md)

## What you can do

- Chat using supported API providers, a ChatGPT subscription connection, or an explicitly configured OpenAI-compatible server.
- Run a web task, follow up in the same conversation and owned task tab, and inspect or stop the run.
- Attach explicitly selected tabs and local text, supported image, and PDF-text files to a question.
- Read and operate exact page elements through snapshots; save viewport PNGs, PDFs, or formatted text; inspect actual Firefox downloads.
- Manage tabs, windows, bookmarks and selected browser settings through the local CLI. Native confirmations and OS authentication remain in place.

Supported actions have different completion contracts: an accepted model run, a requested print dialog, and a completed file write are not interchangeable. See [CLI semantics](docs/CLI.md) and [known limitations](docs/KNOWN_ISSUES.md).

## Platform and build

The tested platform is macOS arm64. Intel macOS, Linux and Windows are not validated product targets. Firefox is compiled with a macOS 11.0 deployment target; that alone is **not** the minimum supported OS for the combined app, embedded runtime and credential helper. An end-to-end minimum macOS version has not been established.

Build prerequisites are an existing Python 3.12.x, Docker Desktop and Xcode command-line tools. The app bundles its Node runtime; users of a built app do not need a system Node installation.

```sh
python3.12 build/beside.py status
python3.12 build/beside.py run product
```

Read [BUILDING](docs/BUILDING.md) before running these commands. Preparation downloads pinned inputs; compilation runs offline. Source availability does not imply that every clean-machine build has been verified. Local builds use ad-hoc signing, not Developer ID signing or notarization. Installation is a separate opt-in step.

## CLI quick look

Use the launcher inside your built app; it uses the bundled runtime:

```sh
.local/dist/Beside.app/Contents/Resources/beside/cli/beside help
.local/dist/Beside.app/Contents/Resources/beside/cli/beside status --json
.local/dist/Beside.app/Contents/Resources/beside/cli/beside capabilities --json
```

After opening the app, the same launcher supports `windows list`, `tabs list`, `models list` and `accounts status`. Multiple running instances require an explicit target. See [examples](docs/CLI.md).

## Development and licensing

See [architecture](docs/ARCHITECTURE.md), [contributing](CONTRIBUTING.md), and [security reporting](SECURITY.md). Original Beside code is licensed under [GPL-3.0-or-later](LICENSE). Firefox-derived code and dependencies retain their applicable upstream licenses and notices. See [licensing boundaries](docs/LICENSING.md) and [third-party notices](THIRD_PARTY_NOTICES.md), including the two outstanding package-notice questions before runtime redistribution.
