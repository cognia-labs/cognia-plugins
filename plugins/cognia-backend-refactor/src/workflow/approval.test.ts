import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SNAPSHOT_PATTERN } from "./approval"
import { REFACTOR_PIPELINE_TEMPLATE } from "./template"

let repo: string
const env: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(env)) {
  if (key.startsWith("GIT_")) delete env[key]
}
function run(program: string, args: string[]) {
  return execFileSync(program, args, {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd()
}
const git = (...args: string[]) => run("git", args)
const write = (name: string, text: string) => writeFileSync(join(repo, name), text)
function step(id: string, snapshot = "") {
  const node = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === id)
  const command = node?.data.params?.command
  if (typeof command !== "string") throw new Error(`Missing terminal command for ${id}`)
  return run("sh", ["-c", command.replace("{{ $node['snapshot'].output }}", snapshot)])
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "cognia-reviewed-commit-"))
  git("init", "-q", "--initial-branch=fixture")
  git("config", "user.email", "fixture@example.invalid")
  git("config", "user.name", "Review Fixture")
  write("file.go", "original\n")
  write("obsolete.go", "remove\n")
  git("add", "--", "file.go", "obsolete.go")
  git("commit", "-qm", "test: create fixture")
  step("clean")
  write("file.go", "reviewed\n")
  rmSync(join(repo, "obsolete.go"))
  write("new file.go", "added\n")
  write("literal[1].go", "brackets\n")
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

it("shows and commits exactly the candidate including additions, deletions and literal paths", () => {
  const snapshot = step("snapshot")
  expect(snapshot).toMatch(new RegExp(SNAPSHOT_PATTERN))
  expect(git("diff", "--cached")).toBe("")
  const review = step("summary", snapshot)
  expect(review).toContain("+reviewed")
  expect(review).toContain("-remove")
  expect(review).toContain("+added")
  expect(review).toContain("+brackets")
  step("commit", snapshot)
  expect(git("rev-parse", "HEAD^{tree}")).toBe(snapshot.split(" ")[1])
  expect(git("status", "--porcelain")).toBe("")
})

it.each(["new file", "same file", "concurrent stage", "changed branch"])(
  "requires fresh approval after %s and leaves unrelated work intact",
  (change) => {
    const snapshot = step("snapshot")
    const head = git("rev-parse", "HEAD")
    if (change === "new file") write("other.go", "not approved")
    if (change === "same file") write("file.go", "different")
    if (change === "concurrent stage") git("add", "--", "file.go")
    if (change === "changed branch") git("symbolic-ref", "HEAD", "refs/heads/other")
    if (change === "changed branch") git("update-ref", "refs/heads/other", head)
    const before = git("status", "--porcelain")
    const staged = git("diff", "--cached")
    expect(() => step("commit", snapshot)).toThrow()
    expect(git("rev-parse", "HEAD")).toBe(head)
    expect(git("status", "--porcelain")).toBe(before)
    expect(git("diff", "--cached")).toBe(staged)
    expect(existsSync(join(repo, ".git/index.lock"))).toBe(false)
  }
)

it("does not take another process's index lock or overwrite pending changes on hook rejection", () => {
  const snapshot = step("snapshot")
  const lock = join(repo, ".git/index.lock")
  writeFileSync(lock, "busy")
  expect(() => step("commit", snapshot)).toThrow()
  expect(existsSync(lock)).toBe(true)
  rmSync(lock)
  writeFileSync(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  const before = git("status", "--porcelain")
  expect(() => step("commit", snapshot)).toThrow()
  expect(git("status", "--porcelain")).toBe(before)
  expect(existsSync(lock)).toBe(false)
})

it("does not publish a formatting hook's replacement for the approved tree", () => {
  const snapshot = step("snapshot")
  const head = git("rev-parse", "HEAD")
  writeFileSync(
    join(repo, ".git/hooks/pre-commit"),
    "#!/bin/sh\nprintf 'formatted\\n' > file.go\ngit add -- file.go\n",
    { mode: 0o755 }
  )
  expect(() => step("commit", snapshot)).toThrow()
  expect(git("rev-parse", "HEAD")).toBe(head)
  expect(git("diff", "--cached")).toBe("")
  expect(git("diff", "--", "file.go")).toContain("+formatted")
  expect(existsSync(join(repo, ".git/index.lock"))).toBe(false)
})

it("keeps the approved index isolated through commit-message and post-commit hooks", () => {
  const snapshot = step("snapshot")
  const head = git("rev-parse", "HEAD")
  writeFileSync(
    join(repo, ".git/hooks/commit-msg"),
    "#!/bin/sh\nprintf 'checked\\n' > checked.txt\n",
    { mode: 0o755 }
  )
  writeFileSync(
    join(repo, ".git/hooks/post-commit"),
    "#!/bin/sh\nprintf 'later\\n' > after.go\ngit add -- after.go\n",
    { mode: 0o755 }
  )
  expect(() => step("commit", snapshot)).toThrow()
  expect(git("rev-parse", "HEAD")).toBe(head)
  expect(git("diff", "--cached")).toBe("")
  expect(git("status", "--porcelain")).toContain("?? checked.txt")
  expect(git("status", "--porcelain")).toContain("?? after.go")
})

it("refuses to snapshot an index already staged by someone else", () => {
  git("add", "--", "file.go")
  const staged = git("diff", "--cached")
  expect(() => step("snapshot")).toThrow()
  expect(git("diff", "--cached")).toBe(staged)
})

it("keeps a large patch uncommitted when the approval preview would be clipped", () => {
  write("large.go", "a".repeat(201_000))
  const snapshot = step("snapshot")
  expect(() => step("summary", snapshot)).toThrow()
  expect(git("diff", "--cached")).toBe("")
})

it("rechecks HEAD when a different commit has landed in the same branch", () => {
  const snapshot = step("snapshot")
  git("commit", "--allow-empty", "-qm", "test: advance fixture")
  const next = git("rev-parse", "HEAD")
  expect(() => step("commit", snapshot)).toThrow()
  expect(git("rev-parse", "HEAD")).toBe(next)
  expect(git("diff", "--cached")).toBe("")
})

it("does not ask for approval of a binary change hidden by a plain Git patch", () => {
  writeFileSync(join(repo, "binary"), Buffer.from([0, 25, 12, 5]))
  const snapshot = step("snapshot")
  expect(() => step("summary", snapshot)).toThrow()
  expect(git("diff", "--cached")).toBe("")
})
