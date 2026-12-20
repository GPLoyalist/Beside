# Dependencies and reproducible inputs

Use pnpm-lock.yaml for the JS dependency graph; reviewed-packages.json identifies
117 exact archives by name, version and integrity. package-lock.json is retained
as an inventory comparison source, not an alternative installation workflow.
The normal installation excludes 26 optional esbuild platform packages and
disables lifecycle scripts. Do not infer their presence from the lock alone.

App assembly copies 87 of the 91 prepared packages. [Distribution adaptations](DEPENDENCY_ADAPTATIONS.md) describe the four exclusions and the copies of four consumer files that change. The bundled `build-info.json` records the shipped package identities and modified file hashes.

Direct dependencies: @earendil-works/pi-agent-core 0.87.1,
@earendil-works/pi-ai 0.87.1 and ws 8.22.0. Runtime and Firefox/toolchain inputs
are pinned separately in runtime-lock.json and build/firefox/*.json. Consult
the build documentation for supported preparation; no host package-manager
installation is implied by this inventory.

Licenses and retained notices are in THIRD_PARTY_NOTICES.md and LICENSES/.
Version metadata is not a complete license review of every included file.
The source checkout does not vendor the dependency implementations or runtimes.
Redistribution must preserve the actual payload's licenses and NOTICE files.
See DEPENDENCY_ADAPTATIONS.md for Beside-side integration restrictions.
