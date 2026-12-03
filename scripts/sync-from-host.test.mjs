import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { stringify } from "yaml"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const hasFilterRepo = spawnSync("git", ["filter-repo", "--version"], { encoding: "utf8" }).status === 0
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim()

/** package.json, pnpm-workspace.yaml and pnpm-lock.yaml declaring `docx` at `version`. */
async function writeDependencies(directory, version) {
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "fixture", private: true, dependencies: { docx: version } }))
  await writeFile(join(directory, "pnpm-workspace.yaml"), stringify({ packages: ["."] }))
  await writeFile(
    join(directory, "pnpm-lock.yaml"),
    stringify({
      lockfileVersion: "9.0",
      importers: { ".": { dependencies: { docx: { specifier: version, version } } } },
      packages: { [`docx@${version}`]: { resolution: { integrity: "sha512-x" } } },
    })
  )
}

test("a sync merges new plugin history, then refuses dependency versions that differ from the Host's", { skip: !hasFilterRepo && "git filter-repo is not installed" }, async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cognia-plugins-sync-")))
  t.after(() => rm(scratch, { recursive: true, force: true }))

  // The Host: plugin sources beside its own dependency declarations.
  const host = join(scratch, "host")
  await mkdir(join(host, "plugins", "demo"), { recursive: true })
  git(scratch, "init", "--quiet", "--initial-branch=dev", host)
  await writeFile(join(host, "plugins", "demo", "plugin.json"), '{"id":"demo","version":"1.0.0"}\n')
  await writeDependencies(host, "9.9.0")
  git(host, "add", "-A")
  git(host, "commit", "--quiet", "-m", "feat: demo plugin")

  // This repository as the first import left it: the filtered history plus its own files.
  const plugins = join(scratch, "plugins")
  git(scratch, "clone", "--quiet", host, plugins)
  git(plugins, "filter-repo", "--quiet", "--force", "--path", "plugins/")
  const filteredHead = git(plugins, "rev-parse", "HEAD")
  await mkdir(join(plugins, "scripts"), { recursive: true })
  for (const file of ["sync-from-host.sh", "check-host-dependencies.mjs"])
    await copyFile(join(repoRoot, "scripts", file), join(plugins, "scripts", file))
  await writeFile(join(plugins, "host-sync-paths.txt"), "# synchronized\nplugins/\n")
  await writeFile(join(plugins, "host-sync.json"), JSON.stringify({ host: "fixture", ref: "dev", hostRevision: git(host, "rev-parse", "HEAD"), filteredHead }, null, 2) + "\n")
  await writeDependencies(plugins, "9.9.0")
  await writeFile(join(plugins, ".gitignore"), "node_modules\n")
  await mkdir(join(plugins, "node_modules"))
  await symlink(await realpath(join(repoRoot, "node_modules", "yaml")), join(plugins, "node_modules", "yaml"), "dir")
  git(plugins, "add", "-A")
  git(plugins, "commit", "--quiet", "-m", "chore: repository files")

  // The Host changes the plugin and moves docx forward in the same revision.
  await writeFile(join(host, "plugins", "demo", "plugin.json"), '{"id":"demo","version":"1.0.1"}\n')
  await writeDependencies(host, "9.15.3")
  git(host, "commit", "--quiet", "-am", "fix: demo plugin on docx 9.15.3")
  const hostRevision = git(host, "rev-parse", "HEAD")

  const sync = () => spawnSync("bash", [join(plugins, "scripts", "sync-from-host.sh"), host], { cwd: plugins, env, encoding: "utf8" })
  const first = sync()
  assert.equal(first.status, 1, first.stdout + first.stderr)
  assert.match(first.stdout, /merged 1 commit\(s\) from dev/)
  assert.match(first.stderr, /dependency docx: 9\.9\.0 here, 9\.15\.3 in the Host's root package/)
  assert.match(first.stderr, /the import is merged, but the dependency versions above differ/)
  // The import itself is complete and recorded.
  assert.equal(await readFile(join(plugins, "plugins", "demo", "plugin.json"), "utf8"), '{"id":"demo","version":"1.0.1"}\n')
  assert.equal(JSON.parse(await readFile(join(plugins, "host-sync.json"), "utf8")).hostRevision, hostRevision)
  assert.equal(git(plugins, "status", "--porcelain"), "")

  // Aligned in a commit of its own, a rerun finds nothing new and nothing different.
  await writeDependencies(plugins, "9.15.3")
  git(plugins, "commit", "--quiet", "-am", "build(deps): docx 9.15.3")
  const second = sync()
  assert.equal(second.status, 0, second.stdout + second.stderr)
  assert.match(second.stdout, /no new plugin history at dev/)
  assert.match(second.stdout, /\[host-dependencies\] matches the Host: 1 dependencies/)
})
