# HanakoSync development rules

## Authority and scope
- Target hana-server / @hana/app-sdk 1.6.60-beta until a newer compatible version is explicitly verified.
- Read the current official v2 documentation and market self-check before changing or packaging the app:
  - https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/CONTRIBUTING.md
  - https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/skills/market-self-check/SKILL.md
  - APPS.md from the matching authorized SDK distribution.
- OH-Plugins / PLUGIN_SDK.md describe the frozen v1 compatibility line; do not use them as a v2 API contract.
- Use official SDK entrypoints, declared capabilities and network APIs. Do not patch host code, bypass isolation, read protected configuration or host tokens, or substitute a guessed SDK or custom authentication protocol.
- HanakoSync is an independent extension. Validate its own runtime, tests and installation; do not rely on other extensions being installed.

## Documentation
- Keep README focused on project features, installation, usage, build, security and current limitations. Do not include development conversations, comparisons to unrelated projects or historical debugging notes. Keep factual third-party provenance and license records separate.

## Build and release
- Never discover or extract SDK files from an installed HanaAgent, user data directory or another installed app during builds.
- Only use a fixed official SDK artifact with verified source, version, checksum and redistribution terms. Record official packer provenance as well. No SDK binaries or guessed checksums in source until verified.
- For local-install previews use the portable ZIP layout with the fixed vendored SDK. Official market releases must use official extension-pack and matching entry JSON; never label ordinary ZIPs or handcrafted metadata as official market artifacts.
- Follow the official market self-check: package paths, nonempty assets, runtime import closure, minimal permissions/hosts, secret hygiene, external behavior disclosure, and third-party licenses.
- Separate mocked/unit tests, static checks, official packer validation and real host smoke tests. Never claim installation success based on unit tests alone.
- Work on a separate branch until user acceptance. No automatic stable release, market PR, or merge to main.

## Security and scope
- Model credential access requires explicit user permission and consent for each provider; do not log or export plaintext credentials to remote services. Only ciphertext can be sent to the user's private GitHub repository.
- Never migrate OAuth/session tokens or host credentials. If the SDK cannot establish credential type, resolve the limitation before enabling production credential backup.
- No automatic writes to unsupported host provider/settings APIs; no unrelated filesystem access.
- Keep TLS validation enabled, use exact api.github.com allowlist, and do not execute remote configuration as code.
- Run npm test and npm run check:release; a blocked release check is a failure to publish, not a successful build.
