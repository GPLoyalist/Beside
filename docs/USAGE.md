# Using Beside

The conversation panel and browser are part of the same app. Browser control works without a model account. To send a model request, configure a connection below.

## Install the preview

1. On an Apple Silicon Mac, download `Beside-v0.2.0-macOS-arm64.dmg` and `SHA256SUMS` from [v0.2.0](https://github.com/GPLoyalist/Beside/releases/tag/v0.2.0) into the same folder.
2. In Terminal, change to that folder and run `shasum -a 256 -c SHA256SUMS`. If the DMG does not report `OK`, stop before opening it.
3. Open the verified DMG, drag Beside to Applications and eject the disk image. Open Beside from Applications.

The app declares macOS 13.5 as its minimum. Runtime behavior on 13.5 remains unverified. The checksum checks download integrity. The app is ad-hoc signed and has no Apple notarization, so macOS may block it from opening.

To upgrade, quit the existing app before replacing it in Applications. The `Notices` folder on the disk image contains the project license and third-party notices.

Check [Releases](https://github.com/GPLoyalist/Beside/releases) for updates. For a local build, follow [Building Beside](BUILDING.md).

## Choose a model connection

Use the panel's settings to enter a supported provider API key, connect a ChatGPT subscription through its interactive sign-in flow, or register an OpenAI-compatible server's `/v1` address and model name. OpenGateway is available as a built-in OpenAI-compatible provider (`https://apis.opengateway.ai/v1`); enter its key under API 키 and choose one of its prefixed model names. Beside does not install a local model server. Registration and a stored key do not prove that a server is reachable or a key is valid.

A new profile starts with no model selected. Choose a model after you connect. Providers that require a separate sign-in flow, including Amazon Bedrock, Google Vertex and OpenAI Codex, cannot be configured with an ordinary API key. The ChatGPT account sign-in remains separate.

### Local and compatible servers

Open **설정 → 로컬 · 호환 API** and enter the server URL and model name. Leave the key blank for a server that accepts requests without authentication. Expand **모델 세부 설정 (선택)** to set a context window and maximum output in tokens. If you leave them blank, Beside skips automatic compaction for an unknown window and omits the output cap on ordinary requests. The server can still enforce its own limits.

Enable image input and select only reasoning levels supported by that model. Browser tools are enabled by default. Turn them off to exclude tools and prevent attaching tabs to new requests. Optional input and output rates are in USD per million tokens. Enter both or leave both blank for unknown pricing.

For an existing connection, choose **세부 설정** and save. The next request uses the new settings, including in an existing conversation. This keeps its endpoint, model name and key.

### Provider catalogs

The API key picker combines pi's bundled models with [Beside's dated provider catalog](../src/providers/catalog.json). Select the exact region and plan for your key. For example, Z.ai API and Z.ai Coding Plan have separate entries. With a gateway, the selected gateway receives the request and can impose different limits from the original model provider.

Catalog entries describe published capabilities. Access, tool calling and model availability can vary by account. A model can reason automatically even when the panel offers no effort selector. When OpenGateway omits the output limit, ordinary prompts use its server default. Prices are estimates in USD per million text tokens. OpenGateway uses list rates before promotions. Unpublished rates can count as zero in estimates. Check the provider's billing page for actual charges.

Connections and authentication belong to the app profile. The credential helper uses macOS Keychain. If the helper is unavailable, Beside rejects connection changes. Retry after restoring Keychain access. Do not share profile directories, run-discovery files or credential exports in bug reports.

The CLI's `models list`, `connections list` and `accounts status` show local metadata without silently refreshing remote catalogs. Model eligibility depends on provider, account, configuration and attachment support. Use `help` and `schema` for the exact version you built. For CLI key entry, use the explicit stdin option; never put a key in shell arguments or an issue report.

## Conversations and web tasks

A normal conversation can receive a text prompt. `exec` additionally creates a web task in an explicitly selected window. `session resume` follows up in the same task conversation and owned task tab. Ordinary selected source tabs are references, not automatically adopted as editable AI-owned tabs.

Select tabs explicitly with repeated `--tab` and files with repeated `--file`. A file is read from the CLI's current directory resolution and submitted to the selected model when you submit the question. No directory scan or credential discovery is implied. File attachments allow up to five files and 25 MiB total: text 1 MiB, supported images 5 MiB each, PDFs 20 MiB each. Text is UTF-8 and limited to 100,000 characters per file. PDFs contribute extracted text, not scanned-image recognition or page layout. Image use requires both model eligibility and successful platform decoding.

Saved attachment content can remain in conversation history. A follow-up without `--file` does not reread the original disk file. Tab references have document lifetimes; navigation or closure can make them unavailable. Select them again for a later question when needed.

## Know what finished

`accepted` means a run was submitted. Inspect the exact `runId` using `session result` or `session show`; use `session stop` for an explicit stop request. A CLI timeout can end waiting while work continues. Queued and steering messages have their own delivery identities. See [CLI](CLI.md) before automating effectful commands.

Native confirmations, authentication and OS permission dialogs still require the user. A print UI request is not a printed page, an OS open request is not proof that a file was viewed, and a translation request is not proof the entire page finished translating.
