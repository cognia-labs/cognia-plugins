# AGENTS.md

Rules for coding agents in this repository. Read `README.md` first.

## Plugin sources live here

This repository is the source of truth for the first-party plugins, their producer and the
frontend packager. The main Cognia repository (the Host) ships one release of it: it pins a
tag in `integrations/cognia-plugins.json` and builds from that release's artifact set,
never from plugin sources.

1. **Plugin and producer changes are made, tested and released here.** They reach Cognia
   when it pins the new release. The Host still keeps a frozen copy of the paths in
   `host-sync-paths.txt` until it drops them; its `pnpm cognia-plugins:sync-mirror` copies
   them from the pinned revision, and its `pnpm cognia-plugins:check` refuses a copy that was
   edited there.
2. **An environment difference belongs in this repository's own files** (`jest.config.cjs`,
   the Jest setup files, `scripts/*.mjs`, `package.json`), never in a plugin.
3. **A test that needs the Host** goes in `host-integration-tests.json` with the reason
   covered by its `$comment`. The list may only shrink. Do not add a test there to hide a
   failure the Host shares; report it instead.
4. **Do not touch `scripts/build/`.** It holds the kit's tooling, written by
   `node scripts/bootstrap.mjs`.
5. **A frontend plugin the app does not ship is placed in `marketplace-plugins.json`**, listed
   or unlisted with a reason. Publishing the marketplace pushes to a public branch; leave it
   to the release workflow.
6. **Dependency versions follow the authoring kit.** The kit records the toolchain and the
   exact dependency versions its packages were built with; `node scripts/bootstrap.mjs
--check`, `pnpm build` and `pnpm produce` refuse an install that differs. To move one,
   rebuild the kit in the Host with the new version, pin it here (below), then align
   `package.json` and `pnpm-workspace.yaml` and run `pnpm install`.

## Changing the kit pin

The kit is generated from a Host commit (`node scripts/plugin/authoring-kit.mjs` in the
Host) and published on the `authoring-kits` branch under its manifest's SHA-256. Update
`authoring-kit.lock.json` to a commit-pinned raw URL of that manifest, then rerun
`node scripts/bootstrap.mjs`, `pnpm install` and every check below.

## Checks before a commit

```bash
pnpm typecheck && pnpm test && pnpm test:node && pnpm test:python && pnpm build && pnpm produce
```

Commit messages follow Conventional Commits. Never `--no-verify`.
