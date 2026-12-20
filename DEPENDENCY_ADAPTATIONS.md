# Dependency integration adaptations

The reviewed package archives and prepared dependency tree retain the upstream bytes. The app assembly step changes only the distribution copy.

## Packaging changes since v0.2.0

The app excludes `proxy-agent-negotiate@1.1.0` and `standardwebhooks@1.1.1` while their [exact notices](THIRD_PARTY_NOTICES.md#open-notices) remain unresolved. It also excludes `@stablelib/base64@1.0.1` and `fast-sha256@1.3.0`, used only by the latter package. The app has 87 JavaScript packages.

- In `http-proxy-agent@9.1.0` and `https-proxy-agent@9.1.0`, the packaged `dist/index.js` rejects the optional Negotiate mode. Ordinary proxy connections and CONNECT tunnels remain available.
- In `@anthropic-ai/sdk@0.124.0`, the packaged CommonJS and ESM versions of `resources/beta/webhooks` reject webhook verification. The app does not expose this API. The message API remains available.

[The distribution lock](build/distribution-lock.json) records the exact edits and SHA-256 hashes before and after each change. [Assembly](build/distribution.py) checks those hashes and removes links to omitted packages. The packaged `build-info.json` lists original archive integrities and records the resulting file hashes under `modifiedFiles`. Review the corresponding notices, import paths and offline proxy and SDK checks before reinstating any excluded dependency.

## Integration policies

| Integration | Beside behavior / implementation |
| --- | --- |
| Provider authentication | Explicit registered credentials and auth context; no automatic adoption of ambient host credentials (`src/runtime.mjs`, `src/auth/`, `src/providers/`). |
| Provider diagnostics | Fixed bounded errors and sanitized stored/broadcast messages; no raw credential/provider diagnostic dump (`src/session.mjs`). |
| ws | Disable optional native addon discovery before import (`scripts/runtime_config.py`). |
| Runtime environment | Construct an allowlisted environment, suppress SDK logging and cloud metadata discovery; do not inherit NODE_OPTIONS/NODE_PATH (`scripts/runtime_config.py`). |
| Installation | Frozen graph; lifecycle scripts and optional platform binaries excluded (`pnpm-workspace.yaml`, `scripts/prepare_dependencies.py`). |
| Module paths | Copy installation and internal relative links; no injected container NODE_PATH (`.npmrc`, preparation script). |
| ChatGPT | Explicit public SDK extension points, allowlisted request fields and tool schema; no upstream SDK patch (`src/providers/chatgpt.mjs`). |

Some upstream SDK packages contain standalone migration, shell, compiler or
ambient-credential features. Their presence in a dependency does not authorize
Beside to invoke them. Changes enabling those paths require a focused review.
When changing an upstream file, retain a reproducible patch, exact original
version/integrity, reason and affected behavior; do not patch node_modules only.
This document makes no claim of live-provider, account or binary validation.
