# Third-party notices

This checkout records dependencies; it does not include their implementations.
Retain the exact notices below when redistributing those implementations.
The normal JS payload excludes optional esbuild binaries.

Model metadata incorporates [models.dev](https://models.dev/) data, copyright (c) 2025 models.dev. The [bundled catalog](src/providers/catalog.json) includes the full MIT license in its `license` field.

## Firefox and Node

Firefox 157.0.1: MPL-2.0 and component-specific terms in its retained
toolkit/content/license.html and individual files. Mozilla trademark rights
are excluded. Beside overlay modifications are supplied as source recipes.

Node 24.22.1: retain LICENSES/Node-24.22.1-LICENSE.txt, including the embedded
third-party notices; the Node executable contains more than MIT-only code.

## Open notices

The v0.2.0 app excludes two packages that were bundled in v0.1.0. Both declare MIT and neither npm archive contains a standalone license or notice. Their entries remain in the build inputs.

- [proxy-agent-negotiate 1.1.0](https://github.com/TooTallNate/proxy-agents/blob/b7e5f7ccce1a3ac5b339cc4c587974e8989cbc16/packages/negotiate/package.json) lists Nathan Rajlich as author. The [request for its complete notice](https://github.com/TooTallNate/proxy-agents/issues/479) remains open.
- [standardwebhooks 1.1.1](https://github.com/standard-webhooks/standard-webhooks/blob/b4d2c14fc5b4ccff3ff271e3b087dff812254c59/libraries/javascript/package.json) lists Standard Webhooks as author. The [repository license at that revision](https://github.com/standard-webhooks/standard-webhooks/blob/b4d2c14fc5b4ccff3ff271e3b087dff812254c59/LICENSE) is Apache-2.0. A [later JavaScript MIT notice](https://github.com/standard-webhooks/standard-webhooks/blob/0c5d513874aba193a72f27f9c6a53c3872e524c4/libraries/javascript/LICENSE) exists. Its [applicability to 1.1.1](https://github.com/standard-webhooks/standard-webhooks/issues/408) remains unconfirmed.

The packaged app also excludes the two dependencies used only by standardwebhooks and the optional esbuild platform packages. See the [packaging changes](https://github.com/GPLoyalist/Beside/blob/v0.2.0/DEPENDENCY_ADAPTATIONS.md) for the affected SDK and proxy modules.

## Exact npm archive inventory

License labels below are upstream declarations, not a substitute for file notices.
Available LICENSE/NOTICE files are preserved under LICENSES/npm/<name>@<version>/.
"Missing" means the exact archive did not contain a license/notice-named file;
obtain the matching upstream copyright/notice before binary redistribution.

| Package | Version | Declared license | Notice files | v0.2.0 app |
| --- | --- | --- | --- | --- |
| `@anthropic-ai/sdk` | 0.124.0 | MIT | retained | adapted |
| `@aws-sdk/client-bedrock-runtime` | 3.1127.0 | Apache-2.0 | retained | installed |
| `@aws-sdk/core` | 3.978.1 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-env` | 3.972.72 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-http` | 3.972.74 | Apache-2.0 | upstream notice retained | installed |
| `@aws-sdk/credential-provider-ini` | 3.973.17 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-login` | 3.972.79 | Apache-2.0 | upstream notice retained | installed |
| `@aws-sdk/credential-provider-node` | 3.972.84 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-process` | 3.972.72 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-sso` | 3.973.16 | Apache-2.0 | retained | installed |
| `@aws-sdk/token-providers` | 3.1138.0 | Apache-2.0 | retained | installed |
| `@aws-sdk/credential-provider-web-identity` | 3.972.78 | Apache-2.0 | retained | installed |
| `@aws-sdk/eventstream-handler-node` | 3.972.35 | Apache-2.0 | retained | installed |
| `@aws-sdk/middleware-eventstream` | 3.972.30 | Apache-2.0 | retained | installed |
| `@aws-sdk/middleware-websocket` | 3.972.54 | Apache-2.0 | retained | installed |
| `@aws-sdk/nested-clients` | 3.997.46 | Apache-2.0 | upstream notice retained | installed |
| `@aws-sdk/signature-v4-multi-region` | 3.996.47 | Apache-2.0 | retained | installed |
| `@aws-sdk/token-providers` | 3.1127.0 | Apache-2.0 | retained | installed |
| `@aws-sdk/types` | 3.974.6 | Apache-2.0 | retained | installed |
| `@aws-sdk/xml-builder` | 3.972.41 | Apache-2.0 | retained | installed |
| `@aws/lambda-invoke-store` | 0.3.0 | Apache-2.0 | retained | installed |
| `@babel/runtime` | 7.29.7 | MIT | retained | installed |
| `@earendil-works/chord` | 0.87.1 | MIT | upstream notice retained | installed |
| `@earendil-works/pi-agent-core` | 0.87.1 | MIT | upstream notice retained | installed |
| `@earendil-works/pi-ai` | 0.87.1 | MIT | upstream notice retained | installed |
| `@earendil-works/pi-telemetry` | 0.87.1 | MIT | upstream notice retained | installed |
| `@esbuild/aix-ppc64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/android-arm` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/android-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/android-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/darwin-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/darwin-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/freebsd-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/freebsd-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-arm` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-ia32` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-loong64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-mips64el` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-ppc64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-riscv64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-s390x` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/linux-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/netbsd-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/netbsd-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/openbsd-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/openbsd-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/openharmony-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/sunos-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/win32-arm64` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/win32-ia32` | 0.28.2 | MIT | Missing | excluded optional |
| `@esbuild/win32-x64` | 0.28.2 | MIT | Missing | excluded optional |
| `@google/genai` | 2.21.0 | Apache-2.0 | retained | installed |
| `@protobufjs/aspromise` | 1.1.2 | BSD-3-Clause | retained | installed |
| `@protobufjs/base64` | 1.1.2 | BSD-3-Clause | retained | installed |
| `@protobufjs/codegen` | 2.0.5 | BSD-3-Clause | retained | installed |
| `@protobufjs/eventemitter` | 1.1.1 | BSD-3-Clause | retained | installed |
| `@protobufjs/fetch` | 1.1.1 | BSD-3-Clause | retained | installed |
| `@protobufjs/float` | 1.0.2 | BSD-3-Clause | retained | installed |
| `@protobufjs/path` | 1.1.2 | BSD-3-Clause | retained | installed |
| `@protobufjs/pool` | 1.1.0 | BSD-3-Clause | retained | installed |
| `@protobufjs/utf8` | 1.1.2 | BSD-3-Clause | retained | installed |
| `@smithy/core` | 3.35.0 | Apache-2.0 | retained | installed |
| `@smithy/credential-provider-imds` | 4.5.2 | Apache-2.0 | retained | installed |
| `@smithy/fetch-http-handler` | 5.8.0 | Apache-2.0 | retained | installed |
| `@smithy/node-http-handler` | 4.12.1 | Apache-2.0 | retained | installed |
| `@smithy/signature-v4` | 5.7.4 | Apache-2.0 | retained | installed |
| `@smithy/types` | 4.19.0 | Apache-2.0 | retained | installed |
| `@stablelib/base64` | 1.0.1 | MIT | retained | excluded |
| `@types/node` | 26.6.3 | MIT | retained | installed |
| `@types/retry` | 0.12.0 | MIT | retained | installed |
| `agent-base` | 9.0.0 | MIT | retained | installed |
| `base64-js` | 1.5.1 | MIT | retained | installed |
| `bignumber.js` | 9.3.1 | MIT | retained | installed |
| `bowser` | 2.14.1 | MIT | retained | installed |
| `buffer-equal-constant-time` | 1.0.1 | BSD-3-Clause | retained | installed |
| `data-uri-to-buffer` | 4.0.1 | MIT | upstream notice retained | installed |
| `debug` | 4.4.3 | MIT | retained | installed |
| `diff` | 8.0.4 | BSD-3-Clause | retained | installed |
| `ecdsa-sig-formatter` | 1.0.11 | Apache-2.0 | retained | installed |
| `esbuild` | 0.28.2 | MIT | retained | installed |
| `extend` | 3.0.2 | MIT | retained | installed |
| `fast-sha256` | 1.3.0 | Unlicense | retained | excluded |
| `fetch-blob` | 3.2.0 | MIT | retained | installed |
| `formdata-polyfill` | 4.0.10 | MIT | retained | installed |
| `gaxios` | 7.3.1 | Apache-2.0 | retained | installed |
| `agent-base` | 7.1.4 | MIT | retained | installed |
| `https-proxy-agent` | 7.0.6 | MIT | retained | installed |
| `gcp-metadata` | 8.1.2 | Apache-2.0 | retained | installed |
| `google-auth-library` | 10.9.1 | Apache-2.0 | retained | installed |
| `google-logging-utils` | 1.1.3 | Apache-2.0 | retained | installed |
| `http-proxy-agent` | 9.1.0 | MIT | retained | adapted |
| `https-proxy-agent` | 9.1.0 | MIT | retained | adapted |
| `ignore` | 7.0.8 | MIT | retained | installed |
| `json-bigint` | 1.0.0 | MIT | retained | installed |
| `json-schema-to-ts` | 3.1.1 | MIT | retained | installed |
| `jwa` | 2.0.1 | MIT | retained | installed |
| `jws` | 4.0.1 | MIT | retained | installed |
| `long` | 5.3.2 | Apache-2.0 | retained | installed |
| `ms` | 2.1.3 | MIT | retained | installed |
| `node-domexception` | 1.0.0 | MIT | retained | installed |
| `node-fetch` | 3.3.2 | MIT | retained | installed |
| `openai` | 6.40.0 | Apache-2.0 | retained | installed |
| `p-retry` | 4.6.2 | MIT | retained | installed |
| `partial-json` | 0.1.7 | MIT | retained | installed |
| `protobufjs` | 7.6.6 | BSD-3-Clause | retained | installed |
| `proxy-agent-negotiate` | 1.1.0 | MIT | Missing | excluded |
| `retry` | 0.13.1 | MIT | retained | installed |
| `safe-buffer` | 5.2.1 | MIT | retained | installed |
| `standardwebhooks` | 1.1.1 | MIT | Missing | excluded |
| `ts-algebra` | 2.0.0 | MIT | retained | installed |
| `tslib` | 2.8.1 | 0BSD | retained | installed |
| `typebox` | 1.3.27 | MIT | retained | installed |
| `undici-types` | 8.9.0 | MIT | retained | installed |
| `web-streams-polyfill` | 3.3.3 | MIT | retained | installed |
| `ws` | 8.22.0 | MIT | retained | installed |
| `yaml` | 2.9.0 | ISC | retained | installed |

## Supplemental upstream notices

LICENSES/npm/*/UPSTREAM-LICENSE supplies the exact-version upstream notices
for the four @earendil-works 0.87.1 packages, three AWS SDK packages listed
above, and data-uri-to-buffer 4.0.1. The latter notice is the license section
of its upstream README. Preserve those notices with redistributed code.

These implementation packages are referenced, not vendored, in this source
checkout. Resolve the two notices before redistributing their runtime payload;
do not substitute a license from another package or invent copyright years.
