# Architecture

Beside combines a patched Firefox application with a bundled local Node service and conversation panel. The assembled app carries the runtime and service files; normal use does not require a development proxy or Marionette.

| Area | Source | Responsibility |
| --- | --- | --- |
| App integration | `browser/` | Firefox parent/child modules, tab/document identities and native feature adapters |
| Conversation service | `src/app-entry.mjs`, `src/app-service.mjs`, `src/server.mjs`, `src/session.mjs` | Start service, panel transport, conversation/run lifecycle and subscriptions |
| Model connections | `src/runtime.mjs`, `src/connections.mjs`, `src/auth/` | Provider execution, explicit local connections, subscription authentication |
| Storage/attachments | `src/store.mjs`, `src/attachments.mjs` | Conversation persistence and request-owned file staging |
| Panel | `src/panel/` | Browser conversation/settings UI |
| Local CLI control | `cli/`, `src/control/` | Discovery, authentication, schema, request/replay/deadline handling and adapters |
| Credential helper | `native/` | macOS Keychain integration |
| Build | `build/`, `scripts/` | Pinned preparation, Firefox overlay/build, app assembly and verification |

The CLI and panel use shared service/session functionality. Browser actions cross the Firefox bridge and are constrained to explicit targets. Page snapshots bind refs to a document and exact node; they are not selectors to rediscover equivalent elements. AI-owned task scopes are separate from ordinary selected source-tab references.

Conversation history is stored in the selected browser profile's `beside/` data area. Authentication and connection secrets use the profile-associated credential helper path. Do not publish runtime discovery files, profiles or conversation data. File staging is internal and request-owned, not a public standalone attachment database.

The packaged entry starts the profile's native credential helper and a service bound to a dynamically assigned loopback port. The standalone development launcher lives in `scripts/dev-server.mjs`. Only the verifier uses `build/verify-entry.mjs` to supply synthetic models and accounts in a separate app copy.

The build driver records input/output integrity and reuses valid stages. These records support incremental verification; they do not prove account behavior, visual quality, absence of all secrets, or binary-release trust. Tests using disposable synthetic profiles and loopback models are distinct from personal-account or live-model use.
