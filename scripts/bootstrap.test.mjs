import assert from "node:assert/strict"
import { existsSync, statSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createHash } from "node:crypto"
import {
  KIT_DIR,
  KIT_PIN,
  assertKitDependencies,
  assertKitPinned,
  assertKitTooling,
  bootstrap,
  installKitTooling,
} from "./bootstrap.mjs"
import { hooks as pnpmfileHooks } from "../.pnpmfile.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")

function kitPin(sha256, revision = "a".repeat(40)) {
  return {
    schema: 1,
    sha256,
    url: `https://raw.githubusercontent.com/cognia-labs/cognia-plugins/${revision}/${sha256}/authoring-kit.json`,
  }
}

async function makeKit(scratch, name, tools) {
  const kitRoot = join(scratch, name)
  await mkdir(join(kitRoot, "tooling", "scripts", "build"), {
    recursive: true,
  })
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
    const kit = await makeKit(scratch, "kit", {
      "a.mjs": "export const a = 1\n",
      "b.mjs": "export const b = 2\n",
    })
    const repo = join(scratch, "repo")
    await mkdir(join(repo, "scripts", "build"), { recursive: true })
    await writeFile(join(repo, "scripts", "build", "a.mjs"), "export const a = 1\n")
    await writeFile(join(repo, "scripts", "build", "b.mjs"), "stale\n")
    assert.deepEqual(installKitTooling({ root: repo, ...kit, kitSha256: "1".repeat(64) }), {
      written: ["scripts/build/b.mjs"],
      removed: [],
    })
    assert.equal(
      await readFile(join(repo, "scripts", "build", "b.mjs"), "utf8"),
      "export const b = 2\n"
    )
    assert.equal(statSync(join(repo, "scripts", "build", "b.mjs")).mode & 0o777, 0o644)
    assert.equal(existsSync(join(repo, "catalog.json")), false)
    assert.equal(existsSync(join(repo, "contract")), false)
    assert.deepEqual(installKitTooling({ root: repo, ...kit, kitSha256: "1".repeat(64) }), {
      written: [],
      removed: [],
    })
    assertKitTooling({ root: repo, kitSha256: "1".repeat(64) })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("a kit update removes the tools the new kit retired", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-tooling-retire-"))
  try {
    const repo = join(scratch, "repo")
    const older = await makeKit(scratch, "older", {
      "kept.mjs": "export const v = 1\n",
      "retired.mjs": "export const r = 1\n",
    })
    const newer = await makeKit(scratch, "newer", {
      "kept.mjs": "export const v = 2\n",
    })
    installKitTooling({ root: repo, ...older, kitSha256: "1".repeat(64) })
    assert.deepEqual(installKitTooling({ root: repo, ...newer, kitSha256: "2".repeat(64) }), {
      written: ["scripts/build/kept.mjs"],
      removed: ["scripts/build/retired.mjs"],
    })
    assert.equal(existsSync(join(repo, "scripts", "build", "retired.mjs")), false)
    assert.equal(
      await readFile(join(repo, "scripts", "build", "kept.mjs"), "utf8"),
      "export const v = 2\n"
    )
    assertKitTooling({ root: repo, kitSha256: "2".repeat(64) })
    assert.throws(
      () => assertKitTooling({ root: repo, kitSha256: "1".repeat(64) }),
      /not the pinned 111111111111/
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("an interrupted install leaves the previous tooling whole, and the check refuses stray or edited tools", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-tooling-interrupt-"))
  try {
    const repo = join(scratch, "repo")
    const older = await makeKit(scratch, "older", {
      "a.mjs": "export const a = 1\n",
      "b.mjs": "export const b = 1\n",
    })
    const newer = await makeKit(scratch, "newer", {
      "a.mjs": "export const a = 2\n",
      "b.mjs": "export const b = 2\n",
    })
    installKitTooling({ root: repo, ...older, kitSha256: "1".repeat(64) })
    const fsModule = (await import("node:fs")).default
    const original = fsModule.writeFileSync
    fsModule.writeFileSync = (file, ...rest) => {
      if (String(file).endsWith("b.mjs"))
        throw Object.assign(new Error("ENOSPC: no space left on device"), {
          code: "ENOSPC",
        })
      return original(file, ...rest)
    }
    try {
      assert.throws(
        () =>
          installKitTooling({
            root: repo,
            ...newer,
            kitSha256: "2".repeat(64),
          }),
        /ENOSPC/
      )
    } finally {
      fsModule.writeFileSync = original
    }
    // Still entirely the older kit's tooling, and the check says it is not the newer one.
    assert.equal(
      await readFile(join(repo, "scripts", "build", "a.mjs"), "utf8"),
      "export const a = 1\n"
    )
    assertKitTooling({ root: repo, kitSha256: "1".repeat(64) })
    assert.throws(
      () => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }),
      /run `node scripts\/bootstrap\.mjs`/
    )
    // A rerun completes it and clears what the interrupted run left beside it.
    installKitTooling({ root: repo, ...newer, kitSha256: "2".repeat(64) })
    assertKitTooling({ root: repo, kitSha256: "2".repeat(64) })
    assert.equal(existsSync(join(repo, "scripts", "build.next")), false)

    await writeFile(join(repo, "scripts", "build", "stray.mjs"), "export {}\n")
    assert.throws(
      () => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }),
      /does not ship/
    )
    await rm(join(repo, "scripts", "build", "stray.mjs"))
    await writeFile(join(repo, "scripts", "build", "a.mjs"), "edited\n")
    assert.throws(
      () => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }),
      /a\.mjs differs/
    )
    await rm(join(repo, "scripts", "build", ".kit-tooling.json"))
    assert.throws(
      () => assertKitTooling({ root: repo, kitSha256: "2".repeat(64) }),
      /not installed by this bootstrap/
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("bootstraps the pinned kit and its tooling into a fresh checkout", async () => {
  // Serve this checkout's verified kit as the source, so the test needs no network.
  const pin = JSON.parse(await readFile(join(root, KIT_PIN), "utf8"))
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-bootstrap-"))
  try {
    const source = new URL(".", pin.url).href
    const fetchImpl = async (url) => {
      assert.ok(url.href.startsWith(source))
      return new Response(
        await readFile(join(root, KIT_DIR, decodeURIComponent(url.href.slice(source.length))))
      )
    }
    await writeFile(join(scratch, KIT_PIN), JSON.stringify(pin))
    const first = await bootstrap({ root: scratch, fetchImpl })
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

/**
 * A checkout with a pinned kit manifest and an install laid out as pnpm does:
 * the kit package behind a symlink into `.pnpm`, its own dependencies beside
 * it there, and `packages` as name → version under the root `node_modules`.
 */
async function makeInstall(scratch, { toolchain, sdkDependencies, rootPackages, sdkResolves }) {
  const repo = join(scratch, "repo")
  const code = "export const sdk = 1"
  const files = { "index.js": digest(code) }
  const manifest = {
    schema: 1,
    toolchain,
    packages: [
      {
        name: "@cognia/plugin-sdk",
        version: "0.3.0",
        file: "sdk.tgz",
        files,
        dependencies: sdkDependencies,
      },
    ],
    files: {},
  }
  const bytes = JSON.stringify(manifest)
  await mkdir(join(repo, KIT_DIR), { recursive: true })
  await writeFile(join(repo, KIT_DIR, "authoring-kit.json"), bytes)
  const kitSha256 = digest(bytes)
  await writeFile(join(repo, KIT_PIN), JSON.stringify(kitPin(kitSha256)))
  const writePackage = async (directory, name, version) => {
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name, version, exports: { ".": "./index.js" } })
    )
  }
  for (const [name, version] of Object.entries(rootPackages))
    await writePackage(join(repo, "node_modules", name), name, version)
  const store = join(
    repo,
    "node_modules",
    ".pnpm",
    "@cognia+plugin-sdk@file+sdk.tgz",
    "node_modules"
  )
  await writePackage(join(store, "@cognia", "plugin-sdk"), "@cognia/plugin-sdk", "0.3.0")
  await writeFile(join(store, "@cognia", "plugin-sdk", "index.js"), code)
  for (const [name, version] of Object.entries(sdkResolves))
    await writePackage(join(store, name), name, version)
  const { symlink } = await import("node:fs/promises")
  await mkdir(join(repo, "node_modules", "@cognia"), { recursive: true })
  await symlink(
    join(store, "@cognia", "plugin-sdk"),
    join(repo, "node_modules", "@cognia", "plugin-sdk"),
    "dir"
  )
  return { repo, kitSha256 }
}

test("accepts an install that resolves the kit's toolchain and every exact version its packages declare", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-kit-deps-"))
  try {
    const { repo, kitSha256 } = await makeInstall(scratch, {
      toolchain: { node: "v26.5.0", esbuild: "0.28.2", tailwind: "4.3.5" },
      sdkDependencies: { ai: "7.0.163", zod: "4.6.7", react: "^19.3.0" },
      rootPackages: { esbuild: "0.28.2", tailwindcss: "4.3.5", zod: "4.6.7" },
      // zod is found at the root, as a hoisted package would be; a range is not compared.
      sdkResolves: { ai: "7.0.163", react: "19.2.0" },
    })
    assertKitDependencies({ root: repo, kitSha256 })
    assertKitDependencies({ root: repo })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("an enclosing checkout cannot supply missing toolchain or SDK dependencies", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-parent-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const { repo } = await makeInstall(scratch, {
    toolchain: { esbuild: "0.28.2" },
    sdkDependencies: { dexie: "4.4.7" },
    rootPackages: {},
    sdkResolves: {},
  })
  for (const [name, version] of Object.entries({ esbuild: "0.28.2", dexie: "4.4.7" })) {
    const directory = join(scratch, "node_modules", name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }))
  }
  assert.throws(
    () => assertKitDependencies({ root: repo }),
    (error) => {
      assert.match(error.message, /esbuild is not installed; the kit was built with 0\.28\.2/)
      assert.match(
        error.message,
        /@cognia\/plugin-sdk declares dexie 4\.4\.7; it resolves nothing here/
      )
      return true
    }
  )
})

test("refuses Tailwind, esbuild or an SDK dependency resolved to another version than the kit's", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-kit-deps-drift-"))
  try {
    // What an older Tailwind pin and an `ai: catalog:` override behind the
    // Host's catalog did: the set's CSS and the SDK's own `ai` changed.
    const { repo, kitSha256 } = await makeInstall(scratch, {
      toolchain: { node: "v26.5.0", esbuild: "0.28.2", tailwind: "4.3.5" },
      sdkDependencies: { ai: "7.0.163", zod: "4.6.7", dexie: "4.4.7" },
      rootPackages: { tailwindcss: "4.3.3", zod: "4.6.7" },
      sdkResolves: { ai: "7.0.128" },
    })
    assert.throws(
      () => assertKitDependencies({ root: repo, kitSha256 }),
      (error) => {
        assert.match(error.message, /tailwindcss 4\.3\.3; the kit was built with 4\.3\.5/)
        assert.match(error.message, /esbuild is not installed; the kit was built with 0\.28\.2/)
        assert.match(
          error.message,
          /@cognia\/plugin-sdk declares ai 7\.0\.163; it resolves 7\.0\.128 here/
        )
        assert.match(
          error.message,
          /@cognia\/plugin-sdk declares dexie 4\.4\.7; it resolves nothing here/
        )
        assert.doesNotMatch(error.message, /zod/)
        assert.match(error.message, /then run `pnpm install`/)
        return true
      }
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("refuses to compare against a kit directory that is not the pinned kit", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-kit-deps-pin-"))
  try {
    const { repo } = await makeInstall(scratch, {
      toolchain: { esbuild: "0.28.2", tailwind: "4.3.5" },
      sdkDependencies: {},
      rootPackages: { esbuild: "0.28.2", tailwindcss: "4.3.5" },
      sdkResolves: {},
    })
    assert.throws(
      () => assertKitDependencies({ root: repo, kitSha256: "3".repeat(64) }),
      /is not the pinned kit 333333333333; run `node scripts\/bootstrap\.mjs`/
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("refuses a stale SDK with the same version and matching dependencies before building", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-sdk-bytes-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const { repo } = await makeInstall(scratch, {
    toolchain: {},
    sdkDependencies: {},
    rootPackages: {},
    sdkResolves: {},
  })
  assertKitDependencies({ root: repo })
  await writeFile(
    join(repo, "node_modules", "@cognia", "plugin-sdk", "index.js"),
    "export const sdk = 0"
  )
  assert.throws(
    () => assertKitDependencies({ root: repo }),
    /Authoring package differs from selected kit: @cognia\/plugin-sdk\/index.js/
  )
})

test("this checkout's install matches its pinned kit", () => {
  assertKitDependencies({ root })
})

/** A checkout whose `.vendor/authoring-kit/` is a complete kit shipping one package tarball, pinned or not. */
async function makePinnedKit(scratch, { tarball = "sdk 1\n", pinned = true } = {}) {
  const repo = join(scratch, "repo")
  await mkdir(join(repo, KIT_DIR), { recursive: true })
  await writeFile(join(repo, KIT_DIR, "sdk.tgz"), tarball)
  const manifest = JSON.stringify({
    schema: 1,
    packages: [{ name: "@cognia/plugin-sdk", version: "0.3.0", file: "sdk.tgz" }],
    files: { "sdk.tgz": digest(tarball) },
  })
  await writeFile(join(repo, KIT_DIR, "authoring-kit.json"), manifest)
  const kitSha256 = digest(manifest)
  const pinSha256 = pinned ? kitSha256 : "4".repeat(64)
  await writeFile(join(repo, KIT_PIN), JSON.stringify(kitPin(pinSha256)))
  return { repo, kitSha256 }
}

test("the pre-install guard accepts the pinned kit and refuses a missing, other or tampered one", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-kit-pinned-"))
  try {
    const fix = /; run `node scripts\/bootstrap\.mjs` before installing$/
    const { repo, kitSha256 } = await makePinnedKit(scratch)
    assertKitPinned({ root: repo })

    // A tarball that changed after the kit was verified: what pnpm would otherwise relock.
    await writeFile(join(repo, KIT_DIR, "sdk.tgz"), "sdk 1, edited\n")
    assert.throws(
      () => assertKitPinned({ root: repo }),
      (error) => {
        assert.match(
          error.message,
          new RegExp(
            `^\\.vendor/authoring-kit is kit ${kitSha256.slice(0, 12)} but does not verify`
          )
        )
        assert.match(error.message, /digest\/path mismatch: sdk\.tgz/)
        assert.match(error.message, fix)
        return true
      }
    )

    // A complete kit, but not the one authoring-kit.lock.json pins: a pulled pin bump.
    await rm(join(scratch, "repo"), { recursive: true })
    const stale = await makePinnedKit(scratch, { pinned: false })
    assert.throws(
      () => assertKitPinned({ root: stale.repo }),
      new RegExp(
        `\\.vendor/authoring-kit holds kit ${stale.kitSha256.slice(0, 12)}, not the pinned 444444444444; run`
      )
    )

    // A fresh clone that never ran bootstrap.
    await rm(join(stale.repo, ".vendor"), { recursive: true })
    assert.throws(
      () => assertKitPinned({ root: stale.repo }),
      /\.vendor\/authoring-kit holds no kit; authoring-kit\.lock\.json pins 444444444444; run/
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test(".pnpmfile.mjs refuses to resolve while the kit is not the pinned one", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-pnpmfile-"))
  try {
    const current = await makePinnedKit(scratch)
    pnpmfileHooks.preResolution({ lockfileDir: current.repo })
    await rm(current.repo, { recursive: true })
    const stale = await makePinnedKit(scratch, { pinned: false })
    assert.throws(
      () => pnpmfileHooks.preResolution({ lockfileDir: stale.repo }),
      /not the pinned 444444444444; run `node scripts\/bootstrap\.mjs`/
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test("this checkout's vendored kit is the pinned one", () => {
  assertKitPinned({ root })
})

test("a cached kit cannot conceal a floating revision or a mismatched digest in the lock URL", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-kit-url-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const { repo, kitSha256 } = await makePinnedKit(scratch)
  const pin = kitPin(kitSha256)
  assertKitPinned({ root: repo })
  for (const url of [
    kitPin(kitSha256, "authoring-kits").url,
    kitPin("b".repeat(64)).url,
    pin.url + "?raw=1",
  ]) {
    await writeFile(join(repo, KIT_PIN), JSON.stringify({ ...pin, url }))
    assert.throws(() => assertKitPinned({ root: repo }), /commit-pinned/)
    await assert.rejects(bootstrap({ root: repo }), /commit-pinned/)
  }
})
