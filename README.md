# cognia-plugins

First-party plugins for [Cognia](https://github.com/cognia-labs/cognia), together with the
tooling that packages each plugin as a standalone install archive and produces the plugin
artifact set that Cognia ships.

## Overview

- **Authoring kit.** Everything the plugins need from Cognia is delivered as one pinned,
  content-addressed authoring kit: the `@cognia/plugin-sdk`, `@cognia/plugin-ui` and
  `@cognia/github-bot-kit` packages, the Python SDK wheel, the plugin contract, the
  product profile that lists the bundled plugins, and the artifact-format modules. Kits are
  published on the `authoring-kits` branch. `authoring-kit.lock.json` pins one by URL and
  SHA-256, and every file is verified when it is downloaded.
- **Standalone packages.** `pnpm build` packages each frontend plugin against the kit's
  contract into `packages-out/`. A build that reads a file outside this repository fails.
- **Marketplace.** `pnpm marketplace build` packages the plugins Cognia does not ship, with
  the `marketplace.json` catalog its Discover page reads. A tagged release publishes them to
  the `marketplace` branch.
- **Artifact set.** `pnpm produce` writes the plugin artifact set to `artifact/`: the
  browser built-in bundles and their index, the plugin icons and the desktop-bundled
  plugins. A tagged release publishes it, and Cognia builds from the release it pins.

## Requirements

- Node.js 26 or later
- pnpm 11 (via Corepack)
- [uv](https://docs.astral.sh/uv/), for the Python plugin tests

## Getting started

```bash
node scripts/bootstrap.mjs
pnpm install --frozen-lockfile
```

`scripts/bootstrap.mjs` downloads and verifies the pinned authoring kit into
`.vendor/authoring-kit/`. It must run before `pnpm install`, because the kit packages are
installed from that directory. Rerun it whenever `authoring-kit.lock.json` changes, for
example after a pull. Until you do, `.pnpmfile.mjs` refuses every `pnpm install`. Without
that check, pnpm would quietly rewrite the kit packages' integrity in `pnpm-lock.yaml`.

## Commands

| Command            | Purpose                                                     |
| ------------------ | ----------------------------------------------------------- |
| `pnpm typecheck`   | Type-check the plugin sources                               |
| `pnpm test`        | Run the Jest suites                                         |
| `pnpm test:node`   | Run the `node:test` suites (tooling and plugin build tests) |
| `pnpm test:python` | Run the Python plugin tests against the kit's SDK wheel     |
| `pnpm build`       | Build the standalone plugin packages into `packages-out/`   |
| `pnpm produce`     | Produce the plugin artifact set into `artifact/`            |
| `pnpm marketplace` | Build the marketplace tree, or publish it to its branch     |

## Releases

Pushing a version tag (`v1.2.3`) on a commit of `main` runs `.github/workflows/release.yml`:
the set is produced on Linux and macOS, both archives must be byte-for-byte identical, and the
release is published with three assets:

- `cognia-plugin-artifacts-<tag>.tar.gz`: the set under `plugin-artifacts/`, as a
  reproducible archive (`scripts/release.mjs pack`);
- `release.json`: the source revision, authoring kit identity, product profile, set manifest
  digest and archive digest;
- `SHA256SUMS`: checksums of both.

A tag whose release is already published is refused, and published releases are immutable. A
rerun after a failed publish finishes the draft it left, once every asset it already holds
matches this run byte for byte. A new
plugin build is always a new version.

## Marketplace

Cognia users subscribe to `cognia-labs/cognia-plugins@marketplace` to install plugins that
do not come with the app. An install copies a directory from that branch without building
it, so the branch holds built packages. This branch, `main`, has only their sources, and
Cognia refuses to install those.

`marketplace-plugins.json` decides what is offered. Every frontend plugin the app does not
ship is either `listed`, or `unlisted` with a reason; the build and the tests fail for a
plugin that is neither. Python and WASM plugins are not offered yet.

```bash
pnpm marketplace build --out marketplace      # build and check the tree
pnpm marketplace publish --dir marketplace    # commit it to the branch and push
```

The build refuses a package that Cognia's installer would refuse: an entry that is missing
or still TypeScript, a text file over 1 MB, or more than 2,000 entries. The release workflow
publishes after the release itself. It adds a commit and never rewrites the branch, because
an installed plugin records the commit it came from. Raise a plugin's `version` when its
files change: publishing warns about a plugin whose files changed under the same version.

## Repository layout

| Path                          | Contents                                                      |
| ----------------------------- | ------------------------------------------------------------- |
| `plugins/`                    | Plugin sources                                                |
| `scripts/plugin/`             | Plugin packager and artifact producer                         |
| `scripts/*.mjs`               | Bootstrap, build, test and release entry points               |
| `scripts/build/`              | Kit tooling installed by the bootstrap (not committed)        |
| `authoring-kit.lock.json`     | Authoring kit pin                                             |
| `marketplace-plugins.json`    | Which plugins the marketplace offers                          |
| `host-integration-tests.json` | Tests that run only in the main Cognia repository             |
| `host-sync-paths.txt`         | The paths taken over from the Host, which it mirrors until P5 |

## Development

Plugin sources, the producer and the frontend packager are maintained in this repository.
They were imported from the main Cognia repository with their history; the paths taken over
are listed in `host-sync-paths.txt`. Changes are made, tested and released here, and reach
Cognia when it pins the new release in `integrations/cognia-plugins.json`. Until Cognia
drops its own copy of those paths, `pnpm cognia-plugins:sync-mirror` there mirrors them from
the pinned revision, and `pnpm cognia-plugins:check` refuses a copy edited in Cognia.

Dependency versions follow the pinned authoring kit: `node scripts/bootstrap.mjs --check`,
`pnpm build` and `pnpm produce` refuse an install whose esbuild, Tailwind or
authoring-package dependencies differ from the versions the kit was built with. They
also verify the installed files against the kit manifest, since different builds can
share the same SDK version. The lock URL must include the full `authoring-kits` commit
and the manifest digest, even when the kit is already cached.

Tests that depend on the main repository's modules or runtime are listed in
`host-integration-tests.json`. Before releasing, run `pnpm produce` followed by
`pnpm test:host /path/to/prepared-cognia`. Use a separate Host checkout with the
same candidate sources for every path in `host-sync-paths.txt`, the matching
Host authoring kit, installed dependencies and Playwright Chromium and WebKit.
The command checks the artifact against the target Host, compares the source
and lockfile digests and runs both the Host Jest and Node suites. It refuses
stale input and never synchronizes the mirror or publishes a release.

The Host check also builds Radar and GitHub Delivery in a temporary directory and
exercises the Host scheduler and Bot queue with synthetic GitHub responses. Run just
that check with `pnpm test:host /path/to/cognia --radar`. To test existing builds,
append the directory containing both unpacked plugin directories. The focused
command does not validate release artifacts or require a synchronized Host mirror.

### Trying a set in Cognia

Cognia's build stages a plugin set produced anywhere when `COGNIA_PLUGIN_ARTIFACTS` (or
`--from`) names it, and then does not read its own plugin sources:

```bash
pnpm produce                                    # here: writes artifact/
COGNIA_PLUGIN_ARTIFACTS="$PWD/artifact" pnpm dev   # in the Cognia checkout
```

The same variable works for `pnpm tauri dev`, `pnpm build` and `pnpm mobile:prepare`.
Cognia checks the set against its runtime ABI, exports and product profile. A compatible
release can use an older kit. The Host checks its own authoring pin against its current
sources separately. A kit update here requires a new release before it can change
Cognia's pinned plugin set.

## License

[AGPL-3.0-only](LICENSE)
