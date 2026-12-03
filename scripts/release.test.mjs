import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { archiveSet, compareSets, listSet, packRelease, publishRelease, releaseNotes } from "./release.mjs"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const LONG = `builtin-plugins/${"a".repeat(40)}/${"b".repeat(64)}.cjs`

function makeSet(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const files = { "b.txt": "b", "a/run.sh": "#!/bin/sh\n", [LONG]: "chunk", ...extra }
  for (const [relative, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    fs.writeFileSync(path.join(root, relative), text)
  }
  fs.chmodSync(path.join(root, "a/run.sh"), 0o755)
  const manifest = {
    schema: 2,
    source: { repository: "test/plugins", revision: "1".repeat(40) },
    authoring: { sdkVersion: "0.0.0" },
    profile: { name: "first-party", sha256: "2".repeat(64) },
    toolchain: { nodeVersion: "26.0.0" },
    inventory: [{ id: "tiny" }],
    files: Object.fromEntries(Object.keys(files).map((relative) => [relative, sha256(files[relative])])),
  }
  fs.writeFileSync(path.join(root, "plugin-artifacts.json"), JSON.stringify(manifest))
  return root
}

test("lists files sorted with their executable bit", (t) => {
  const root = makeSet(t)
  assert.deepEqual(listSet(root), [
    { path: "a/run.sh", executable: true },
    { path: "b.txt", executable: false },
    { path: LONG, executable: false },
    { path: "plugin-artifacts.json", executable: false },
  ])
})

test("compare reports missing files, changed bytes and changed modes", (t) => {
  const left = makeSet(t)
  const right = makeSet(t, { "extra.txt": "x" })
  assert.deepEqual(compareSets(left, left), { onlyLeft: [], onlyRight: [], differ: [] })
  fs.writeFileSync(path.join(right, "b.txt"), "B")
  fs.chmodSync(path.join(right, "a/run.sh"), 0o644)
  const result = compareSets(left, right)
  assert.deepEqual(result.onlyRight, ["extra.txt"])
  assert.deepEqual(
    result.differ.map((entry) => `${entry.path}:${entry.reason}`).sort(),
    ["a/run.sh:mode", "b.txt:bytes", "plugin-artifacts.json:bytes"]
  )
})

test("the archive is reproducible and extracts back to the same set with system tar", (t) => {
  const root = makeSet(t)
  const archive = archiveSet(root)
  assert.ok(archiveSet(root).equals(archive))
  // gzip magic, deflate, no flags, mtime 0, max compression, OS = Unix on every platform.
  assert.deepEqual([...archive.subarray(0, 10)], [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 3])
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-out-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  fs.writeFileSync(path.join(out, "set.tar.gz"), archive)
  execFileSync("tar", ["-xzf", path.join(out, "set.tar.gz"), "-C", out])
  assert.deepEqual(compareSets(root, path.join(out, "plugin-artifacts")), {
    onlyLeft: [],
    onlyRight: [],
    differ: [],
  })
  const listing = execFileSync("tar", ["-tvzf", path.join(out, "set.tar.gz")], { encoding: "utf8" })
  assert.match(listing, /rwxr-xr-x.*plugin-artifacts\/a\/run\.sh/)
})

test("pack writes the archive, a release descriptor and their checksums", (t) => {
  const root = makeSet(t)
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-pack-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const release = packRelease({ setDir: root, tag: "v1.2.3", outDir: out })
  const archive = fs.readFileSync(path.join(out, "cognia-plugin-artifacts-v1.2.3.tar.gz"))
  const descriptor = fs.readFileSync(path.join(out, "release.json"))
  assert.deepEqual(JSON.parse(descriptor), release)
  assert.equal(release.archive.sha256, sha256(archive))
  assert.equal(release.set.manifestSha256, sha256(fs.readFileSync(path.join(root, "plugin-artifacts.json"))))
  assert.deepEqual([release.set.files, release.set.plugins], [3, 1])
  assert.equal(release.source.revision, "1".repeat(40))
  const notes = releaseNotes(release)
  assert.match(notes, /test\/plugins@1{40}/)
  assert.ok(notes.includes(release.archive.sha256) && notes.includes(release.set.manifestSha256))
  assert.equal(
    fs.readFileSync(path.join(out, "SHA256SUMS"), "utf8"),
    `${sha256(archive)}  cognia-plugin-artifacts-v1.2.3.tar.gz\n${sha256(descriptor)}  release.json\n`
  )
})

test("pack refuses a malformed tag, an unlisted file and a digest mismatch", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-refuse-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  assert.throws(() => packRelease({ setDir: makeSet(t), tag: "latest", outDir: out }), /v1\.2\.3/)
  const unlisted = makeSet(t)
  fs.writeFileSync(path.join(unlisted, "stray.txt"), "x")
  assert.throws(() => packRelease({ setDir: unlisted, tag: "v1.0.0", outDir: out }), /do not match/)
  const tampered = makeSet(t)
  fs.writeFileSync(path.join(tampered, "b.txt"), "tampered")
  assert.throws(() => packRelease({ setDir: tampered, tag: "v1.0.0", outDir: out }), /Digest mismatch.*b\.txt/)
})

/**
 * A GitHub stand-in holding releases by id. `failOn` makes the named command
 * (`create`, `edit`, `upload`) fail once, after its effect where GitHub's
 * would have landed (a draft exists once `create` has uploaded anything).
 */
function fakeGitHub(t, { releases = [], failOn = new Set() } = {}) {
  const state = { releases: structuredClone(releases), calls: [], nextId: 100 }
  const byTag = (tag) => state.releases.filter((release) => release.tag_name === tag)
  state.gh = (args, { capture } = {}) => {
    state.calls.push(args.slice(0, 2).join(" "))
    if (args[0] === "api" && args.includes("--slurp")) {
      assert.equal(capture, true)
      return JSON.stringify([state.releases.slice(0, 1), state.releases.slice(1)])
    }
    if (args[0] === "api" && args.includes("DELETE")) {
      const id = Number(args.at(-1).split("/").at(-1))
      for (const release of state.releases) release.assets = release.assets.filter((asset) => asset.id !== id)
      return ""
    }
    const [, command, tag] = args
    const fail = () => {
      if (!failOn.has(command)) return
      failOn.delete(command)
      throw new Error(`gh release ${command} failed`)
    }
    if (command === "create") {
      const files = args.slice(3, args.indexOf("--verify-tag"))
      state.releases.push({
        id: state.nextId++,
        tag_name: tag,
        draft: true,
        assets: files.map((file) => ({ id: state.nextId++, name: path.basename(file), state: "uploaded", bytes: fs.readFileSync(file) })),
      })
      return fail() ?? ""
    }
    const [release] = byTag(tag)
    assert.ok(release, `gh release ${command} ${tag}: release not found`)
    if (command === "edit") {
      fail()
      assert.deepEqual(args.slice(3), ["--draft=false"])
      release.draft = false
    } else if (command === "upload") {
      fail()
      for (const file of args.slice(3))
        release.assets.push({ id: state.nextId++, name: path.basename(file), state: "uploaded", bytes: fs.readFileSync(file) })
    } else if (command === "download") {
      const directory = args[args.indexOf("--dir") + 1]
      const wanted = args.flatMap((arg, index) => (args[index - 1] === "--pattern" ? [arg] : []))
      for (const asset of release.assets.filter((asset) => wanted.includes(asset.name)))
        fs.writeFileSync(path.join(directory, asset.name), asset.bytes)
    } else assert.fail(`unexpected gh ${args.join(" ")}`)
    return ""
  }
  return state
}

function releaseAssets(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-assets-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  packRelease({ setDir: makeSet(t), tag: "v1.2.3", outDir: dir })
  const notes = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-release-notes-")), "notes.md")
  fs.writeFileSync(notes, "notes")
  t.after(() => fs.rmSync(path.dirname(notes), { recursive: true, force: true }))
  return { dir, notes, names: fs.readdirSync(dir).sort() }
}

test("publish creates a draft with every asset and then publishes it", (t) => {
  const { dir, notes, names } = releaseAssets(t)
  const github = fakeGitHub(t)
  const result = publishRelease({ tag: "v1.2.3", dir, notesFile: notes, gh: github.gh })
  assert.deepEqual(result, { resumed: false, uploaded: names, replaced: [] })
  assert.equal(github.releases.length, 1)
  assert.equal(github.releases[0].draft, false)
  assert.deepEqual(github.releases[0].assets.map((asset) => asset.name).sort(), names)
})

test("a rerun publishes the draft a failed publish left, without a second release", (t) => {
  const { dir, notes } = releaseAssets(t)
  const github = fakeGitHub(t, { failOn: new Set(["edit"]) })
  assert.throws(() => publishRelease({ tag: "v1.2.3", dir, notesFile: notes, gh: github.gh }), /edit failed/)
  assert.equal(github.releases[0].draft, true)
  const result = publishRelease({ tag: "v1.2.3", dir, notesFile: notes, gh: github.gh })
  assert.deepEqual(result, { resumed: true, uploaded: [], replaced: [] })
  assert.equal(github.releases.length, 1)
  assert.equal(github.releases[0].draft, false)
  assert.equal(github.calls.filter((call) => call === "release create").length, 1)
})

test("a resumed draft gets its missing and unfinished assets uploaded before it is published", (t) => {
  const { dir, notes, names } = releaseAssets(t)
  const [archive, descriptor] = [names.find((name) => name.endsWith(".tar.gz")), "release.json"]
  const github = fakeGitHub(t, {
    releases: [
      {
        id: 1,
        tag_name: "v1.2.3",
        draft: true,
        assets: [
          { id: 2, name: archive, state: "uploaded", bytes: fs.readFileSync(path.join(dir, archive)) },
          { id: 3, name: descriptor, state: "starter", bytes: Buffer.from("{") },
        ],
      },
    ],
  })
  const result = publishRelease({ tag: "v1.2.3", dir, notesFile: notes, gh: github.gh })
  assert.deepEqual(result, { resumed: true, uploaded: ["SHA256SUMS", descriptor], replaced: [descriptor] })
  const [release] = github.releases
  assert.equal(release.draft, false)
  assert.deepEqual(release.assets.map((asset) => asset.name).sort(), names)
  for (const asset of release.assets) assert.ok(Buffer.from(asset.bytes).equals(fs.readFileSync(path.join(dir, asset.name))))
})

test("publish never touches a published release and refuses drafts it cannot vouch for", (t) => {
  const { dir, notes, names } = releaseAssets(t)
  const asset = (name, bytes) => ({ id: name.length, name, state: "uploaded", bytes })
  const refusals = [
    [[{ id: 1, tag_name: "v1.2.3", draft: false, assets: [] }], /already has a published release/],
    [
      [
        { id: 1, tag_name: "v1.2.3", draft: true, assets: [] },
        { id: 2, tag_name: "v1.2.3", draft: true, assets: [] },
      ],
      /2 draft releases/,
    ],
    [[{ id: 1, tag_name: "v1.2.3", draft: true, assets: [asset("other.zip", Buffer.from("x"))] }], /did not produce \(other\.zip\)/],
    [[{ id: 1, tag_name: "v1.2.3", draft: true, assets: [asset(names[0], Buffer.from("different"))] }], /holds a different/],
  ]
  for (const [releases, message] of refusals) {
    const github = fakeGitHub(t, { releases })
    const before = structuredClone(github.releases)
    assert.throws(() => publishRelease({ tag: "v1.2.3", dir, notesFile: notes, gh: github.gh }), message)
    assert.deepEqual(github.releases, before)
    assert.equal(github.calls.some((call) => ["release create", "release edit", "release upload"].includes(call)), false)
  }
})
