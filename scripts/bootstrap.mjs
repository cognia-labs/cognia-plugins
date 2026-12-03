#!/usr/bin/env node
// Prepare the pinned authoring kit before `pnpm install`. Node built-ins only:
// nothing from node_modules exists yet.
//
//   node scripts/bootstrap.mjs
//
// 1. Download (or re-verify) the kit named by `authoring-kit.lock.json` into
//    `.vendor/authoring-kit/`; every file is checked against its SHA-256.
// 2. Install the kit's `tooling/` files (the Host-owned artifact contract and
//    format modules) as `scripts/build/`. That directory is a git-ignored copy
//    of exactly the kit's tooling, never edited here: it is rebuilt beside
//    itself and swapped in whole, so a tool the new kit retired is gone and an
//    interrupted install never leaves old and new tools mixed. A stamp in it
//    names the kit; `--check` (run before `build` and `produce`) refuses
//    tooling that does not match the pinned kit.
//
//   node scripts/bootstrap.mjs --check

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { bootstrapAuthoringKit, readAuthoringKit } from "./plugin/bootstrap-authoring-kit.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const KIT_PIN = "authoring-kit.lock.json"
export const KIT_DIR = path.join(".vendor", "authoring-kit")
const TOOLING = "tooling/"
/** The directory the kit's tooling owns, whole. */
export const TOOLING_DIRECTORY = "scripts/build"
/** Inside `TOOLING_DIRECTORY`: which kit it came from and every file's SHA-256. */
export const TOOLING_STAMP = ".kit-tooling.json"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** The kit's tooling as repository-relative destination → bytes. */
function kitTooling(kitRoot, manifest) {
  const files = new Map()
  for (const relative of Object.keys(manifest.files).sort()) {
    if (!relative.startsWith(TOOLING)) continue
    const destination = relative.slice(TOOLING.length)
    if (!destination.startsWith(`${TOOLING_DIRECTORY}/`) || destination.split("/").some((part) => !part || part === ".." || part === "."))
      throw new Error(`Kit tooling ${relative} is not a file under ${TOOLING_DIRECTORY}/; this bootstrap cannot install it`)
    files.set(destination, fs.readFileSync(path.join(kitRoot, relative)))
  }
  return files
}

/** Every file under `directory`, as repository-relative POSIX paths. */
function listTooling(root) {
  const files = []
  const walk = (directory) => {
    if (!fs.existsSync(directory)) return
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else files.push(path.relative(root, absolute).split(path.sep).join("/"))
    }
  }
  walk(path.join(root, TOOLING_DIRECTORY))
  return files.sort()
}

const stampPath = (root) => path.join(root, TOOLING_DIRECTORY, TOOLING_STAMP)
const stampRelative = `${TOOLING_DIRECTORY}/${TOOLING_STAMP}`

/**
 * Make `scripts/build/` exactly the kit's tooling. Returns the paths written
 * (new or changed) and removed (no longer shipped by the kit).
 */
export function installKitTooling({ root, kitRoot, manifest, kitSha256 }) {
  const files = kitTooling(kitRoot, manifest)
  const target = path.join(root, TOOLING_DIRECTORY)
  const staging = `${target}.next`,
    previous = `${target}.previous`
  // What an interrupted install left beside the directory.
  for (const leftover of [staging, previous]) fs.rmSync(leftover, { recursive: true, force: true })
  const stamp =
    JSON.stringify({ schema: 1, kitSha256, files: Object.fromEntries([...files].map(([destination, bytes]) => [destination, sha256(bytes)])) }, null, 2) + "\n"
  const present = listTooling(root).filter((relative) => relative !== stampRelative)
  const removed = present.filter((relative) => !files.has(relative))
  const written = [...files]
    .filter(([destination, bytes]) => {
      const file = path.join(root, destination)
      return !fs.existsSync(file) || !fs.readFileSync(file).equals(bytes)
    })
    .map(([destination]) => destination)
  const stamped = fs.existsSync(stampPath(root)) && fs.readFileSync(stampPath(root), "utf8") === stamp
  if (!removed.length && !written.length && stamped) return { written, removed }
  fs.mkdirSync(staging, { recursive: true })
  for (const [destination, bytes] of files) {
    const file = path.join(staging, destination.slice(TOOLING_DIRECTORY.length + 1))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    fs.chmodSync(file, 0o644)
  }
  fs.writeFileSync(path.join(staging, TOOLING_STAMP), stamp)
  if (fs.existsSync(target)) fs.renameSync(target, previous)
  fs.renameSync(staging, target)
  fs.rmSync(previous, { recursive: true, force: true })
  return { written, removed }
}

/**
 * Throw unless `scripts/build/` is exactly the tooling of the kit `kitSha256`:
 * stamped by a complete install of that kit, every file present and unchanged,
 * and nothing else.
 */
export function assertKitTooling({ root = ROOT, kitSha256 } = {}) {
  kitSha256 ??= JSON.parse(fs.readFileSync(path.join(root, KIT_PIN), "utf8")).sha256
  const fix = "; run `node scripts/bootstrap.mjs`"
  if (!fs.existsSync(stampPath(root))) throw new Error(`${TOOLING_DIRECTORY}/ was not installed by this bootstrap${fix}`)
  const stamp = JSON.parse(fs.readFileSync(stampPath(root), "utf8"))
  if (stamp.kitSha256 !== kitSha256)
    throw new Error(`${TOOLING_DIRECTORY}/ is the tooling of kit ${String(stamp.kitSha256).slice(0, 12)}, not the pinned ${kitSha256.slice(0, 12)}${fix}`)
  const expected = Object.keys(stamp.files ?? {}).sort()
  const present = listTooling(root).filter((relative) => relative !== stampRelative)
  if (JSON.stringify(present) !== JSON.stringify(expected))
    throw new Error(`${TOOLING_DIRECTORY}/ holds files the kit does not ship or lacks files it does${fix}`)
  for (const relative of expected)
    if (sha256(fs.readFileSync(path.join(root, relative))) !== stamp.files[relative])
      throw new Error(`${relative} differs from the kit's copy${fix}`)
}

export async function bootstrap({ root = ROOT, fetchImpl } = {}) {
  const pinFile = path.join(root, KIT_PIN)
  const kitRoot = path.join(root, KIT_DIR)
  const pin = JSON.parse(fs.readFileSync(pinFile, "utf8"))
  const { cached } = await bootstrapAuthoringKit({
    pinFile,
    target: kitRoot,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  const { manifest } = readAuthoringKit(kitRoot, pin.sha256)
  return { cached, kitSha256: pin.sha256, tooling: installKitTooling({ root, kitRoot, manifest, kitSha256: pin.sha256 }) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    try {
      assertKitTooling()
    } catch (error) {
      console.error(`[bootstrap] ${error.message}`)
      process.exit(1)
    }
  } else {
    const { cached, kitSha256, tooling } = await bootstrap()
    const changes = [
      ...(tooling.written.length ? [`updated: ${tooling.written.join(", ")}`] : []),
      ...(tooling.removed.length ? [`removed: ${tooling.removed.join(", ")}`] : []),
    ]
    console.log(
      `[bootstrap] kit ${kitSha256.slice(0, 12)} ${cached ? "verified from cache" : "downloaded and verified"}` +
        `; tooling ${changes.length ? changes.join("; ") : "current"}`
    )
  }
}
