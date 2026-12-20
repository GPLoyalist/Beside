# Command-line interface

The CLI connects to a running Beside instance through authenticated local control. The examples use `beside` for the launcher bundled with the app. Run the command that matches your installation to set a temporary alias in your shell.

```sh
# Installed from the DMG
alias beside='/Applications/Beside.app/Contents/Resources/beside/cli/beside'
```

```sh
# Alternatively, from the repository root after a source build
alias beside='.local/dist/Beside.app/Contents/Resources/beside/cli/beside'
```

## Discover the contract

Run `beside version` to see the Beside release, protocol, build and bundled Node version. The JSON field `result.version` is the Beside release number. It is `null` in an unpackaged source checkout.

```sh
beside version --json
beside help
beside capabilities --json
beside schema page.wait --json
beside status --json
beside instances list --json
beside windows list --json
beside tabs list --json
```

`status` does not launch an app. `app start` explicitly launches the app containing this CLI. `--instance ID` or `--profile ID` chooses among running instances; an ambiguous target is rejected. Profile listing covers running instances, not a complete registry of stopped Firefox profiles. Use IDs returned by the selected instance, not guessed names or positions.

`capabilities` reports available and `not_implemented` commands for the target build. Command count is not a feature-completeness guarantee. `help COMMAND` describes accepted arguments and `schema COMMAND` describes machine output. Native restrictions can still reject an otherwise available command.

## Read, act and save

Replace uppercase placeholders with returned IDs. Commands below are examples, not a script to execute unchanged.

```sh
beside tabs open https://example.com --instance INSTANCE
beside page snapshot TAB --instance INSTANCE --json
beside page click TAB --snapshot SNAPSHOT --ref REF --instance INSTANCE --json
beside page wait TAB --ready complete --instance INSTANCE --timeout 5s --json
beside page wait TAB --snapshot SNAPSHOT --ref REF --state hidden --instance INSTANCE --timeout 5s --json
beside page screenshot TAB --output ./capture.png --instance INSTANCE
beside page pdf TAB --output ./page.pdf --instance INSTANCE
beside page save TAB --output ./page.txt --instance INSTANCE
beside downloads list --instance INSTANCE --json
beside downloads show DOWNLOAD_ID --instance INSTANCE --json
beside downloads wait DOWNLOAD_ID --instance INSTANCE --timeout 2m --json
```

Snapshots and refs identify exact existing documents and nodes. Navigation, frame replacement or node detachment makes them stale; another node with the same text is not substituted. `page wait` observes the fixed current HTTP(S) document's interactive/complete readiness, or the specified ref's visible/hidden/enabled/disabled state. Detachment is not hidden success. Its default is five seconds and maximum fifteen seconds; it does not load lazy tabs or focus/scroll them to meet a condition.

PNG captures the viewport. PDF uses native Firefox PDF output. `page save` writes native formatted text from an HTML document, not a complete HTML/resource archive. Outputs require an explicit new path with an existing parent directory; existing files and final symlinks are rejected. Do not assume atomic protection against another process concurrently replacing an output path. Native persistence termination and file checks govern completed saves. `page print` requests Firefox print UI and returns `completed:false`; it does not confirm printing or cancellation.

Downloads use process-lifetime IDs for exact Firefox Download objects, not filenames. Public is the default list scope; explicitly requested private rows are marked private. `succeeded` describes the download, while target existence/size describe the current file observation. A subsequently missing file is not rewritten as a successful current file. Waiting observes a download without canceling it. `downloads remove` removes a terminal item's list record, not its file; open/reveal use native OS requests and retain native restrictions.

Bookmarks and history can be queried and exact items changed using their native identities. Use a returned URL with `tabs open` to revisit a page. History removal is not bookmark deletion, site-data clearing or closing an open tab. Consult command help before destructive actions or HTML bookmark import/export.

## Model tasks

```sh
beside models list --json
beside connections list --json
beside accounts status --json
beside exec --instance INSTANCE --window WINDOW --provider PROVIDER --model MODEL --text 'Find the requested information and cite the pages' --timeout 2m --json
beside session resume SESSION --instance INSTANCE --text 'Continue in the same task tab' --timeout 2m --json
beside session result SESSION RUN_ID --instance INSTANCE --json
beside session show SESSION --instance INSTANCE --json
beside session stop SESSION --instance INSTANCE --json
```

ChatGPT subscription tasks also require the explicit `--account` supported by that command. Choose identifiers from local model/account metadata. Account login is an interactive browser authentication flow; starting it is not proof of completed authentication. No automatic account or provider fallback is implied.

For explicit source attachments, append `--tab TAB` and/or `--file "./report notes.txt"` to `exec` or `session resume`. See [USAGE](USAGE.md) for file limits and submission semantics. Model/reasoning changes, compaction, branches, message edits, queue and steering have individual identity/revision contracts; use their help/schema rather than inferring indices from rendered text. AI defaults apply at their documented next-use point, not retroactively to all open conversations.

For a compatible server registered with `connections add`, use the panel’s **로컬 · 호환 API → 세부 설정** to edit its token limits, supported capabilities and prices. The connection ID stays the same. The CLI’s `keyEntered` flag indicates whether a key is stored. A server can allow access without one.

## Automation and errors

- `--json` writes one JSON envelope to stdout. Branch on `error.code`, not localized message text. Diagnostics go to stderr. `events subscribe --stream` instead emits NDJSON; `--stream` is not a general option.
- `--timeout 500ms|10s|2m` bounds CLI waiting. Defaults and app-side action deadlines vary by command. Ctrl-C ends the caller's wait; it is not a universal rollback or native-dialog cancellation.
- Effectful requests can return `outcome_unknown` (exit 7, `retryable:false`) after submission if their result cannot be confirmed. Preserve the instance ID, request ID and original input. Local timeout/interruption/connection-loss details differ from an explicit broker response; a `reason` field is not guaranteed.
- Same-ID replay is bounded, in-memory and instance-specific. It is not durable exactly-once execution. Never automatically retry an uncertain write under a new ID, or assume resubmitting after restart or retention expiry is safe.
- Typical exits: 0 success, 2 usage/ambiguous target, 3 missing app/target, 4 authentication/human interaction, 5 unsupported/protocol mismatch, 6 conflict/stale target, 7 failure, 124 read/wait timeout, 130 interruption. Effectful uncertainty can use 7 instead of 124/130.

Read-only commands do not grant an agent general private-tab or password authority. Explicit native dialogs and OS policy remain authoritative. A request to open a dialog is not evidence the user approved it.

## Unsupported surfaces

These remain unimplemented in this preview: `app update-status`; `profiles create`/`profiles rename`/`profiles open`/`profiles remove`; `page key` and `page upload`; standalone attachments add/list/release; passwords list/fill; shortcuts list; whole-data export/import/backup/reset; REPL and MCP. Existing task attachments and scoped AI-task login tools do not implement those standalone commands. There is no general OS keyboard automation or Safari-import workflow. Check your build's capabilities for changes.

Firefox translation can download its native models/WASM and may reload the page according to native state. It has no external-LLM fallback; its current `completed:false` response is not a whole-page completion assertion. The updater has no configured distribution channel. See [KNOWN_ISSUES](KNOWN_ISSUES.md).
