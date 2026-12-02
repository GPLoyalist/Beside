# Dependency integration adaptations

These are Beside-side policies, not claims that upstream packages were patched.
The reviewed package archive bytes remain upstream bytes.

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
