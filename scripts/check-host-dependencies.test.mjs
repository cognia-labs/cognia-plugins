import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { parse, stringify } from "yaml"
import { checkHostDependencies, overrideTarget } from "./check-host-dependencies.mjs"

const script = resolve(dirname(fileURLToPath(import.meta.url)), "check-host-dependencies.mjs")
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * A repository directory: `direct` is the root importer (name → resolved
 * version), `packages` every `name@version` in the lockfile, `workspace` the
 * pnpm-workspace.yaml fields, `patches` patch file → contents.
 */
async function makeRepository(directory, { direct = {}, packages = [], workspace = {}, patches = {} }) {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "fixture", private: true }))
  await writeFile(join(directory, "pnpm-workspace.yaml"), stringify({ packages: ["."], ...workspace }))
  const dependencies = Object.fromEntries(
    Object.entries(direct).map(([name, version]) => [name, { specifier: version, version }])
  )
  const lock = {
    lockfileVersion: "9.0",
    importers: { ".": { dependencies } },
    packages: Object.fromEntries(packages.map((key) => [key, { resolution: { integrity: "sha512-x" } }])),
  }
  await writeFile(join(directory, "pnpm-lock.yaml"), stringify(lock))
  for (const [file, text] of Object.entries(patches)) {
    await mkdir(dirname(join(directory, file)), { recursive: true })
    await writeFile(join(directory, file), text)
  }
  return directory
}

const HOST = {
  direct: {
    docx: "9.15.3",
    "pdfjs-dist": "6.5.438",
    "@testing-library/react": "16.3.3(@testing-library/dom@10.4.2)(react@19.3.1)",
    typescript: "@typescript/typescript6@6.0.2",
    "@cognia/plugin-sdk": "link:packages/plugin-sdk",
  },
  packages: [
    "docx@9.15.3",
    "pdfjs-dist@6.5.438",
    "@testing-library/react@16.3.3",
    "@typescript/typescript6@6.0.2",
    "@swc/core@1.16.22",
    "ai@7.0.163",
    "mermaid@12.3.0",
    "brace-expansion@1.1.21",
    "brace-expansion@2.1.7",
    "tmp@0.2.7",
    "@sinonjs/fake-timers@15.4.0",
  ],
  workspace: {
    overrides: {
      mermaid: "12.3.0",
      "pdfjs-dist": "6.5.438",
      ai: "catalog:",
      "minimatch@3.1.5>brace-expansion": "1.1.21",
      "@xmldom/xmldom@>=0.7 <0.9": "^0.8.15",
      tmp: "0.2.7",
      "webpack-dev-middleware": "^7.4.5",
    },
    catalog: { ai: "7.0.163", zod: "4.6.7" },
    patchedDependencies: { "@sinonjs/fake-timers@15.4.0": "patches/@sinonjs__fake-timers@15.4.0.patch" },
  },
  patches: { "patches/@sinonjs__fake-timers@15.4.0.patch": "host patch\n" },
}

/** This repository's side when it matches the Host. */
const ALIGNED = {
  direct: {
    docx: "9.15.3",
    "pdfjs-dist": "6.5.438",
    "@testing-library/react": "16.3.3(@testing-library/dom@10.4.2)(react@19.3.1)",
    typescript: "@typescript/typescript6@6.0.2",
    "@swc/core": "1.16.22",
    "@cognia/plugin-sdk": "file:.vendor/authoring-kit/cognia-plugin-sdk-0.3.0.tgz",
    "identity-obj-proxy": "3.0.0",
  },
  packages: [
    "docx@9.15.3",
    "pdfjs-dist@6.5.438",
    "@testing-library/react@16.3.3",
    "@typescript/typescript6@6.0.2",
    "@swc/core@1.16.22",
    "ai@7.0.163",
    "mermaid@12.3.0",
    "brace-expansion@1.1.21",
    "tmp@0.2.7",
    "@sinonjs/fake-timers@15.4.0",
    "identity-obj-proxy@3.0.0",
  ],
  workspace: {
    overrides: {
      mermaid: "12.3.0",
      "pdfjs-dist": "6.5.438",
      ai: "catalog:",
      "minimatch@3.1.5>brace-expansion": "1.1.21",
      "@xmldom/xmldom@>=0.7 <0.9": "^0.8.15",
      tmp: "0.2.7",
    },
    catalog: { ai: "7.0.163", zod: "4.6.7" },
    patchedDependencies: { "@sinonjs/fake-timers@15.4.0": "patches/@sinonjs__fake-timers@15.4.0.patch" },
  },
  patches: { "patches/@sinonjs__fake-timers@15.4.0.patch": "host patch\n" },
}

async function compare(t, here) {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-host-deps-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const hostDirectory = await makeRepository(join(scratch, "host"), HOST)
  const root = await makeRepository(join(scratch, "here"), here)
  return { ...checkHostDependencies({ root, hostDirectory }), root, hostDirectory }
}

test("override keys name the package they pin", () => {
  assert.equal(overrideTarget("mermaid"), "mermaid")
  assert.equal(overrideTarget("@ai-sdk/openai"), "@ai-sdk/openai")
  assert.equal(overrideTarget("minimatch@3.1.5>brace-expansion"), "brace-expansion")
  assert.equal(overrideTarget("@xmldom/xmldom@>=0.7 <0.9"), "@xmldom/xmldom")
  assert.equal(overrideTarget("vite@>=8.0.0 <=8.1.5"), "vite")
  assert.equal(overrideTarget("katex@<0.18.2"), "katex")
  assert.equal(overrideTarget("@scope/parent@1>@scope/child"), "@scope/child")
})

test("a repository that resolves what the Host resolves has no findings", async (t) => {
  const { findings, counts } = await compare(t, ALIGNED)
  assert.deepEqual(findings, [])
  // Kit packages (file:) and packages the Host does not have are not compared.
  assert.equal(counts.dependencies, 5)
  assert.equal(counts.catalog, 2)
  assert.equal(counts.patches, 1)
})

test("reports the dependency, catalog and override drift that changed the produced set", async (t) => {
  const { findings } = await compare(t, {
    ...ALIGNED,
    direct: { ...ALIGNED.direct, docx: "9.9.0", "@swc/core": "1.16.21" },
    packages: [...ALIGNED.packages, "docx@9.9.0", "@swc/core@1.16.21", "mermaid@12.0.0", "ai@7.0.128"],
    workspace: {
      ...ALIGNED.workspace,
      overrides: { ...ALIGNED.workspace.overrides, mermaid: "12.0.0" },
      catalog: { ...ALIGNED.workspace.catalog, ai: "7.0.128" },
    },
  })
  assert.deepEqual(findings, [
    "dependency docx: 9.9.0 here, 9.15.3 in the Host's root package",
    "dependency @swc/core: 1.16.21 here; the Host resolves 1.16.22",
    // `ai: catalog:` in both overrides reads this entry; it is reported once.
    "catalog ai: 7.0.128 here, 7.0.163 in the Host",
    "override mermaid: 12.0.0 here, 12.3.0 in the Host",
  ])
})

test("an override only the Host declares is required when this lockfile has its package", async (t) => {
  const { tmp: _, ...overrides } = ALIGNED.workspace.overrides
  const { findings } = await compare(t, { ...ALIGNED, workspace: { ...ALIGNED.workspace, overrides } })
  // webpack-dev-middleware is overridden by the Host too, but nothing here resolves it.
  assert.deepEqual(findings, ["override tmp: the Host sets 0.2.7; this repository resolves tmp without it"])
})

test("an exact version only this repository pins must be one the Host resolves", async (t) => {
  const { findings } = await compare(t, {
    ...ALIGNED,
    workspace: {
      ...ALIGNED.workspace,
      overrides: { ...ALIGNED.workspace.overrides, "@swc/core": "1.16.21", "left-pad": "1.3.0" },
      catalog: { ...ALIGNED.workspace.catalog, "@ai-sdk/provider": "4.0.22", "@ai-sdk/openai": "^4.0.0" },
    },
  })
  // left-pad and the @ai-sdk entries are unknown to the Host or not exact: not compared.
  assert.deepEqual(findings, ["override @swc/core: 1.16.21 here; the Host resolves 1.16.22"])
})

test("patches must match the Host's byte for byte and be applied in both or neither", async (t) => {
  const edited = await compare(t, {
    ...ALIGNED,
    patches: { "patches/@sinonjs__fake-timers@15.4.0.patch": "edited here\n" },
  })
  assert.deepEqual(edited.findings, [
    "patch @sinonjs/fake-timers@15.4.0: patches/@sinonjs__fake-timers@15.4.0.patch differs from the Host's patches/@sinonjs__fake-timers@15.4.0.patch",
  ])

  const missing = await compare(t, { ...ALIGNED, workspace: { ...ALIGNED.workspace, patchedDependencies: {} } })
  assert.deepEqual(missing.findings, [
    "patch @sinonjs/fake-timers@15.4.0: the Host applies patches/@sinonjs__fake-timers@15.4.0.patch; this repository does not",
  ])

  const extra = await compare(t, {
    ...ALIGNED,
    workspace: {
      ...ALIGNED.workspace,
      patchedDependencies: { ...ALIGNED.workspace.patchedDependencies, "tmp@0.2.7": "patches/tmp@0.2.7.patch" },
    },
    patches: { ...ALIGNED.patches, "patches/tmp@0.2.7.patch": "local\n" },
  })
  assert.deepEqual(extra.findings, ["patch tmp@0.2.7: applied here, but the Host does not apply it"])

  // A Host patch for a version this lockfile does not have is not required here.
  const otherVersion = await compare(t, {
    ...ALIGNED,
    packages: ALIGNED.packages.filter((key) => key !== "@sinonjs/fake-timers@15.4.0").concat("@sinonjs/fake-timers@15.5.0"),
    workspace: { ...ALIGNED.workspace, patchedDependencies: {} },
  })
  assert.deepEqual(otherVersion.findings, [])
})

test("the command compares this checkout, lists every difference and exits 1", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "cognia-plugins-host-deps-cli-"))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  // A Host that declares exactly what this checkout declares.
  const host = join(scratch, "host")
  await mkdir(host, { recursive: true })
  for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"])
    await copyFile(join(repoRoot, file), join(host, file))
  await cp(join(repoRoot, "patches"), join(host, "patches"), { recursive: true })
  const same = spawnSync(process.execPath, [script, host], { encoding: "utf8" })
  assert.equal(same.status, 0, same.stderr)
  assert.match(same.stdout, /\[host-dependencies\] matches the Host: \d+ dependencies, \d+ overrides, \d+ catalog entries, \d+ patches compared/)

  // The same Host one release of PDF.js ahead.
  const workspace = parse(await readFile(join(host, "pnpm-workspace.yaml"), "utf8"))
  const pinned = workspace.overrides["pdfjs-dist"]
  workspace.overrides["pdfjs-dist"] = "99.0.0"
  await writeFile(join(host, "pnpm-workspace.yaml"), stringify(workspace))
  const drifted = spawnSync(process.execPath, [script, host], { encoding: "utf8" })
  assert.equal(drifted.status, 1)
  assert.match(drifted.stderr, /1 difference\(s\) from the Host/)
  assert.ok(drifted.stderr.includes(`  - override pdfjs-dist: ${pinned} here, 99.0.0 in the Host`), drifted.stderr)
  assert.match(drifted.stderr, /align package\.json and pnpm-workspace\.yaml with the Host/)

  const usage = spawnSync(process.execPath, [script], { encoding: "utf8" })
  assert.equal(usage.status, 2)
  assert.match(usage.stderr, /usage: node scripts\/check-host-dependencies\.mjs <host directory>/)
})
