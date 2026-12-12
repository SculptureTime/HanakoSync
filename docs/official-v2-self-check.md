# Official v2 readiness audit — 2026-12-12

Scope: HanakoSync 0.1.4 source baseline c4e4651. The public market checklist was inspected at 5c3a1875c50b6868e30f026c639315c644e20fa6. This report is a source review, not official packer validation or real-host acceptance.

## Passed (source review only)
- manifest.json: manifestVersion 2; app icon, page icon, card cover, page entry declared; siteNavEntry enabled.
- manifest.json: two requested capabilities; outbound host is exactly api.github.com, methods GET and PUT.
- lib/github.js: uses supplied host network transport, checks private repository, rejects redirects and protects writes with content SHA.
- lib/core.js: AES-256-GCM authenticated snapshot with scrypt; credentials selected explicitly; test fixtures are fictitious.
- index.js and ui/bridge.js: app-owned routes, no tool registered to expose credentials to a model. No direct host configuration writes.

## Must fix before distribution
- Official SDK source and redistribution terms not verified. Public main APPS.md/APPS_EN.md links return 404; the 1.6.60-beta release does not list a standalone SDK asset. Do not infer that redistribution is permitted.
- Official extension-pack acquisition and invocation outside a host checkout not verified. The documented npm command requires a matching official source/tool environment.
- Legacy local SDK discovery is unacceptable. This branch disables the legacy builders instead of creating another unverified ZIP.
- Runtime entry uses raw apply(ctx) rather than the verified reference app defineApp entry. Validate against the real SDK and the working independent-build GithubActionsManager before changing production entrypoints.
- Permission failure and page layout are not yet confirmed fixed by real host testing. Verify model:list, app:capabilities, page navigation, and SDK route transport using non-sensitive diagnostics.
- lib/core.js: public credentials response does not reliably identify all OAuth access tokens; do not ship credential export as production-ready until ordinary API-key selection can be validated and the official credential-use constraints reviewed.
- No official package validation, clean-runner package build, real GitHub backup or real host smoke test has passed in this audit.

## Disclose in README and any eventual PR
- app/models.read: model list; app/provider.credentials.read: sensitive opt-in credential read, not permission to bypass storage isolation.
- api.github.com: repository privacy check, encrypted snapshot download/upload. The PAT goes only to GitHub; backup password is not uploaded. Ciphertext is retained in Git history. Manual restore displays a selected credential locally.
- No official provider/settings write API; only manual restore supported. No OAuth migration.
- Document SDK and third-party license provenance, exact versions, checksum, and included runtime files before distribution.
- Use official packer output ZIP and entry JSON; a future stable release and market enrollment are separate explicit actions.

Official references:
- https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/CONTRIBUTING.md
- https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/skills/market-self-check/SKILL.md
- https://github.com/liliMozi/openhanako/releases/tag/v1.6.60-beta

Documented official source checkout command (not currently runnable in this repository):

```sh
npm run pack:extension -- --kind app --dir /path/to/built-app --publisher "SculptureTime" --out ./dist-extensions
```
Expected files: app-hanako-sync-<version>.zip and app-hanako-sync-<version>.entry.json. Do not manufacture them with a replacement script and describe them as official.
