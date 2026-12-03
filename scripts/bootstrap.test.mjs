import assert from "node:assert/strict"
import { existsSync, statSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { test } from "node:test"
import { KIT_DIR, KIT_PIN, assertKitTooling, bootstrap, installKitTooling } from "./bootstrap.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

async function makeKit(scratch, name, tools) {
  const kitRoot = join(scratch, name)
  await mkdir(join(kitRoot, "tooling", "scripts", "build"), { recursive: true })
  await mkdir(join(kitRoot, "contract"), { recursive: true })
  const files = { "contract/catalog.json": {} }
  for (const [file, text] of Object.entries(tools)) {
    await writeFile(join(kitRoot, "tooling", "scripts", "build", file), text)
    files[`tooling/scripts/build/${file}`] = {}
  }
  await writeFile(join(kitRoot, "contract", "catalog.json"), "{}\n")
  return { kitRoot, manifest: { files } }
}

test("installs only the kit's tooling files, replacing a differing copy", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-tooling-"))
  try {
    const kit = await makeKit(scratch, "kit", { "a.mjs": "export const a = 1\n", "b.mjs": "export const b = 2\n" })
    const repo = join(scratch, "repo")
    await mkdir(join(repo, "scripts", "build"), { recursive: true })
    await writeFile(join(repo, "scripts", "build", "a.mjs"), "export const a = 1\n")
    await writeFile(join(repo, "scripts", "build", "b.mjs"), "stale\n")
    assert.deepEqual(installKitTooling({ root: repo, ...kit, kitSha256: "1".repeat(64) }), {
      written: ["scripts/build/b.mjs"],
      removed: [],
    })
    assert.equal(await readFile(join(repo, "scripts", "build", "b.mjs"), "utf8"), "export const b = 2\n")
    assert.equal(statSync(join(repo, "scripts", "build", "b.mjs")).mode & 0o777, 0o644)
    assert.equal(existsSync(join(repo, "catalog.json")), false)
    assert.equal(existsSync(join(repo, "contract")), false)
    assert.deepEqual(installKitTooling({ root: repo, ...kit, kitSha256: "1".repeat(64) }), { written: [], removed: [] })
    assertKitTooling({ root: repo, kitSha256: "1".repeat(64) })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("a kit update removes the tools the new kit retired", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-tooling-retire-"))
  try {
    const repo = join(scratch, "repo")
    const older = await makeKit(scratch, "older", { "kept.mjs": "export const v = 1\n", "retired.mjs": "export const r = 1\n" })
    const newer = await makeKit(scratch, "newer", { "kept.mjs": "export const v = 2\n" })
    installKitTooling({ root: repo, ...older, kitSha256: "1".repeat(64) })
    assert.deepEqual(installKitTooling({ root: repo, ...newer, kitSha256: "2".repeat(64) }), {
      written: ["scripts/build/kept.mjs"],
      removed: ["scripts/build/retired.mjs"],
    })
    assert.equal(existsSync(join(repo, "scripts", "build", "retired.mjs")), false)
    assert.equal(await readFile(join(repo, "scripts", "build", "kept.mjs"), "utf8"), "export const v = 2\n")
    assertKitTooling({ root: repo, kitSha256: "2".repeat(64) })
    assert.throws(() => assertKitTooling({ root: repo, kitSha256: "1".repeat(64) }), /not the pinned 111111111111/)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("an interrupted install leaves the previous tooling whole, and the check refuses stray or edited tools", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-tooling-interrupt-"))
  try {
    const repo = join(scratch, "repo")
    const older = await makeKit(scratch, "older", { "a.mjs": "export const a = 1\n", "b.mjs": "export const b = 1\n" })
    const newer = await makeKit(scratch, "newer", { "a.mjs": "export const a = 2\n", "b.mjs": "export const b = 2\n" })
    installKitTooling({ root: repo, ...older, kitSha256: "1".repeat(64) })
    const fsModule = (await import("node:fs")).default
    const original = fsModule.writeFileSync
    fsModule.writeFileSync = (file, ...rest) => {
      if (String(file).endsWith("b.mjs")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
      return original(file, ...rest)
    }
    try {
      assert.throws(() => installKitTooling({ root: repo, ...newer, kitSha256: "2".repeat(64) }), /ENOSPC/)
    } finally {
      fsModule.writeFileSync = original
    }
    // Still entirely the older kit's tooling, and the check says it is not the newer one.
    assert.equal(await readFile(join(repo, "scripts", "build", "a.mjs"), "utf8"), "export const a = 1\n")
    assertKitTooling({ root: repo, kitSha256: "1".repeat(64) })
    assert.throws(() => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }), /run `node scripts\/bootstrap\.mjs`/)
    // A rerun completes it and clears what the interrupted run left beside it.
    installKitTooling({ root: repo, ...newer, kitSha256: "2".repeat(64) })
    assertKitTooling({ root: repo, kitSha256: "2".repeat(64) })
    assert.equal(existsSync(join(repo, "scripts", "build.next")), false)

    await writeFile(join(repo, "scripts", "build", "stray.mjs"), "export {}\n")
    assert.throws(() => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }), /does not ship/)
    await rm(join(repo, "scripts", "build", "stray.mjs"))
    await writeFile(join(repo, "scripts", "build", "a.mjs"), "edited\n")
    assert.throws(() => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }), /a\.mjs differs/)
    await rm(join(repo, "scripts", "build", ".kit-tooling.json"))
    assert.throws(() => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }), /not installed by this bootstrap/)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("bootstraps the pinned kit and its tooling into a fresh checkout", async () => {
  // Serve this checkout's verified kit as the source, so the test needs no network.
  const pin = JSON.parse(await readFile(join(root, KIT_PIN), "utf8"))
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-bootstrap-"))
  try {
    const source = pathToFileURL(join(root, KIT_DIR, "authoring-kit.json")).href
    await writeFile(join(scratch, KIT_PIN), JSON.stringify({ ...pin, url: source }))
    const first = await bootstrap({ root: scratch })
    assert.equal(first.cached, false)
    assert.equal(first.kitSha256, pin.sha256)
    assert.ok(first.tooling.written.includes("scripts/build/plugin-artifact-contract.mjs"))
    for (const file of first.tooling.written)
      assert.deepEqual(await readFile(join(scratch, file)), await readFile(join(root, file)))
    assertKitTooling({ root: scratch, kitSha256: pin.sha256 })
    const second = await bootstrap({ root: scratch })
    assert.deepEqual([second.cached, second.tooling], [true, { written: [], removed: [] }])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
