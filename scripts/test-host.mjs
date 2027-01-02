#!/usr/bin/env node
// Run from the source checkout against an independently prepared Host checkout.
// Never overwrite a Host mirror or change a release pin during verification.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readKitPin } from "./bootstrap.mjs"
import { buildAll } from "./build.mjs"
import { pluginProducerSha256, pluginSourceTreeSha256 } from "./plugin/artifacts/produce.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const read = (file) => fs.readFileSync(path.join(root, file), "utf8")
const { files } = JSON.parse(read("host-integration-tests.json"))
const paths = read("host-sync-paths.txt")
  .split(/\r?\n/)
  .filter((file) => file && !file.startsWith("#"))

export async function verifyHost(host, artifact) {
  const load = (file) => import(pathToFileURL(path.join(host, "scripts/build", file)).href)
  const { readPluginArtifactSet } = await load("stage-plugin-artifacts.mjs")
  const { verifyStagedPluginArtifactContract } = await load("plugin-artifact-contract.mjs")
  const sections = readPluginArtifactSet(artifact)
  const { source } = sections.manifest
  assert.equal(
    sections.manifest.toolchain.producerSha256,
    pluginProducerSha256(),
    "Rebuild the artifact after changing the producer"
  )
  assert.equal(
    sections.manifest.authoring.kitSha256,
    readKitPin().sha256,
    "Rebuild the artifact after changing the authoring kit"
  )
  const tree = pluginSourceTreeSha256(path.join(root, "plugins"))
  assert.equal(source.sourceTreeSha256, tree, "Rebuild the artifact after changing plugin sources")
  assert.equal(
    source.lockfileSha256,
    createHash("sha256").update(read("pnpm-lock.yaml")).digest("hex"),
    "Rebuild the artifact after changing the lockfile"
  )
  await verifyStagedPluginArtifactContract({ root: host, sections })
  assert.equal(
    pluginSourceTreeSha256(path.join(host, "plugins")),
    tree,
    "Use an isolated Host checkout with the matching candidate plugin sources"
  )
  for (const file of paths.filter((file) => file !== "plugins/")) {
    assert.ok(
      fs.readFileSync(path.join(host, file)).equals(fs.readFileSync(path.join(root, file))),
      `Host mirror differs at ${file}`
    )
  }
}

async function runRadarDispatch(host, packages) {
  const outDir = packages
    ? path.resolve(packages)
    : fs.mkdtempSync(path.join(os.tmpdir(), "cognia-radar-"))
  try {
    if (!packages) {
      await buildAll({ requested: ["cognia-contribution-radar", "github-delivery"], outDir })
    }
    const config = path.join(root, "scripts/radar-host/jest.config.mjs")
    execFileSync("pnpm", ["exec", "jest", "--runInBand", "--config", config], {
      cwd: host,
      stdio: "inherit",
      env: { ...process.env, RADAR_PACKAGES: outDir },
    })
  } finally {
    if (!packages) fs.rmSync(outDir, { recursive: true, force: true })
  }
}

async function runHostChecks(host, artifact) {
  await verifyHost(host, artifact)
  // Jest can silently ignore an absent path when the other suites exist.
  assert.equal(new Set(files).size, files.length, "Duplicate Host integration test")
  for (const file of files) assert.ok(fs.statSync(path.join(host, file)).isFile(), file)
  const options = { cwd: host, stdio: "inherit" }
  const jest = files.filter((file) => file.startsWith("plugins/"))
  const node = files.filter((file) => file.startsWith("scripts/"))
  assert.equal(jest.length + node.length, files.length, "Unknown Host test runner")
  assert.ok(jest.length && node.length, "Expected both Host test runners")
  execFileSync("pnpm", ["test", "--runInBand", "--runTestsByPath", ...jest], options)
  execFileSync(process.execPath, ["--test", "--test-concurrency=1", ...node], options)
  await runRadarDispatch(host)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [host, mode, packages] = process.argv.slice(2)
  if (!host) {
    throw new Error("Usage: pnpm test:host <host-root> [artifact-dir | --radar [packages-dir]]")
  }
  if (mode === "--radar") await runRadarDispatch(path.resolve(host), packages)
  else await runHostChecks(path.resolve(host), path.resolve(mode ?? "artifact"))
}
