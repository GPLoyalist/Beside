# Beside

Beside is a Firefox-based AI browser for Apple Silicon Macs. This developer preview combines a conversation panel, browser-aware web tasks and a local command-line interface.

[한국어](README.ko.md) · [Build from source](docs/BUILDING.md) · [Use and configure models](docs/USAGE.md) · [CLI](docs/CLI.md)

## What you can do

- Chat using supported API providers, a ChatGPT subscription connection, or an explicitly configured OpenAI-compatible server.
- Run a web task, follow up in the same conversation and owned task tab, and inspect or stop the run.
- Attach explicitly selected tabs and local text, supported image, and PDF-text files to a question.
- Read and operate exact page elements through snapshots; save viewport PNGs, PDFs, or formatted text; inspect actual Firefox downloads.
- Manage tabs, windows, bookmarks and selected browser settings through the local CLI. Native confirmations and OS authentication remain in place.

Supported actions have different completion contracts: an accepted model run, a requested print dialog, and a completed file write are not interchangeable. See [CLI semantics](docs/CLI.md) and [known limitations](docs/KNOWN_ISSUES.md).

In v0.2.0, you can set [limits, capabilities and prices](docs/USAGE.md#local-and-compatible-servers) for each OpenAI-compatible connection. Leave limits blank to use the server defaults.

## Download v0.2.0

Get the [developer preview and SHA-256 checksum](https://github.com/GPLoyalist/Beside/releases/tag/v0.2.0). The app requires Apple Silicon and declares macOS 13.5 as its minimum. We have not tested it on macOS 13.5. The app uses an ad-hoc signature and has no Apple notarization, so macOS may block it from opening.

Follow the [download and installation steps](docs/USAGE.md#install-the-preview). The DMG includes Node. You only need the build tools below if you compile Beside yourself.

## Build from source

Build prerequisites are an existing Python 3.12.x, Docker Desktop and Xcode command-line tools.

```sh
python3.12 build/beside.py status
python3.12 build/beside.py run product
```

Read [BUILDING](docs/BUILDING.md) before running these commands. Preparation downloads pinned inputs; compilation runs offline. Local builds use ad-hoc signing, not Developer ID signing or notarization. Installation is a separate opt-in step.

## CLI quick look

For an app installed in Applications, run the bundled launcher. For a source build, replace `/Applications` with `.local/dist`.

```sh
/Applications/Beside.app/Contents/Resources/beside/cli/beside version
/Applications/Beside.app/Contents/Resources/beside/cli/beside help
/Applications/Beside.app/Contents/Resources/beside/cli/beside status --json
/Applications/Beside.app/Contents/Resources/beside/cli/beside capabilities --json
```

After opening the app, the same launcher supports `windows list`, `tabs list`, `models list` and `accounts status`. Multiple running instances require an explicit target. See [examples](docs/CLI.md).

## Development and licensing

See [architecture](docs/ARCHITECTURE.md), [contributing](CONTRIBUTING.md), and [security reporting](SECURITY.md). Original Beside code is licensed under [GPL-3.0-or-later](LICENSE). Firefox-derived code and dependencies retain their applicable upstream licenses and notices. See [licensing boundaries](docs/LICENSING.md) and [third-party notices](THIRD_PARTY_NOTICES.md), including [two packages excluded pending notice verification](THIRD_PARTY_NOTICES.md#open-notices).
