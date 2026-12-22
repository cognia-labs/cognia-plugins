import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import JSZip from "jszip"
import { listSetFiles } from "./plugin/artifacts/produce.mjs"
import { PLUGIN_ARTIFACT_MANIFEST } from "./build/plugin-artifact-format.mjs"

test("the standalone effort stylesheet matches the control's exported CSS", () => {
  const root = new URL("../plugins/cognia-anime-effort/", import.meta.url)
  const source = fs.readFileSync(new URL("src/index.tsx", root), "utf8")
  const css = source.match(/export const ANIME_EFFORT_CSS = String\.raw`([\s\S]*?)\n`/)
  assert.ok(css, "expected a static ANIME_EFFORT_CSS template")
  assert.equal(fs.readFileSync(new URL("styles.css", root), "utf8").trim(), css[1].trim())
})

test("the producer only inventories paths that the Host can consume", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-set-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  fs.mkdirSync(path.join(out, "plugin-icons"))
  const valid = [PLUGIN_ARTIFACT_MANIFEST, "plugin-icons/a.png", "bundled-plugins.json"]
  for (const file of valid) fs.writeFileSync(path.join(out, file), "")
  assert.deepEqual(listSetFiles(out), valid.sort())
  for (const file of [".DS_Store", "plugin-icons.bak", "bundled-plugins.json.old"]) {
    const extra = path.join(out, file)
    fs.writeFileSync(extra, "keep")
    assert.throws(() => listSetFiles(out), /belongs to no section/)
    assert.equal(fs.readFileSync(extra, "utf8"), "keep")
    fs.unlinkSync(extra)
  }
  if (process.platform !== "win32") {
    fs.writeFileSync(path.join(out, "plugin-icons/a:b.png"), "")
    assert.throws(() => listSetFiles(out), /Unsafe plugin artifact path/)
  }
})

for (const id of ["github-comment-bot", "github-devin-bot"]) {
  test(`${id} ships its current icon and README`, async () => {
    const root = new URL(`../plugins/${id}/`, import.meta.url)
    const zip = await JSZip.loadAsync(fs.readFileSync(new URL(`${id}.zip`, root)))
    const manifest = JSON.parse(fs.readFileSync(new URL("plugin.json", root), "utf8"))
    for (const file of [manifest.icon, "README.md"]) {
      const contents = await zip.file(file).async("nodebuffer")
      assert.ok(contents.equals(fs.readFileSync(new URL(file, root))), `stale ${id}/${file}`)
    }
  })
}
