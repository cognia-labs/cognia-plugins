import { ProjectPreparation, type PrepareProject } from "./project-prepare"
function fixture(manager = "npm@11.2.0") {
  const root = "/repo"
  let pkg = JSON.stringify({ dependencies: { expo: "1.0.0" }, packageManager: manager }),
    lock = "locked",
    top = root
  const handle = { root, origin: "local-path", ephemeral: false } as PrepareProject["handle"]
  const project = {
    root,
    bindingId: "p",
    framework: "expo",
    device: { id: "emulator-5554", platform: "android" },
    handle,
  } as PrepareProject
  const read = jest.fn(async (_h: unknown, path: string) => (path === "package.json" ? pkg : lock))
  const execute = jest.fn(async (cmd: string, o: { args: string[] }) => ({
    success: true,
    code: 0,
    stderr: "",
    stdout:
      cmd === "git"
        ? o.args[0] === "rev-parse"
          ? top
          : o.args.includes("--others")
            ? ""
            : "package-lock.json"
        : cmd === "realpath"
          ? o.args[0]
          : cmd === "which"
            ? "/bin/npm"
            : "11.2.0",
  }))
  const stream = () =>
    new ReadableStream<string>({
      start(c) {
        c.enqueue("log")
        c.close()
      },
    })
  const spawn = jest.fn(() => ({
    ready: Promise.resolve(123),
    stdout: stream(),
    stderr: stream(),
    exited: Promise.resolve(0),
    dispose: jest.fn(async () => {}),
  }))
  const h = { shell: { execute, spawn }, workspace: { read } } as never,
    prep = new ProjectPreparation(h),
    guard = jest.fn(async () => {})
  return {
    prep,
    project,
    guard,
    spawn,
    execute,
    changePackage: () => {
      pkg += " "
    },
    changeLock: () => {
      lock += " "
    },
    outside: () => {
      top = "/outer"
    },
  }
}
test("Expo plan uses exact platform, local CLI, no install and never clean", async () => {
  const f = fixture(),
    plan = await f.prep.inspect(f.project, "expo-prebuild", f.guard)
  expect(plan.args).toEqual(["prebuild", "--platform", "android", "--no-install"])
  expect(plan.executable).toBe("/repo/node_modules/.bin/expo")
  expect(f.spawn).not.toHaveBeenCalled()
  await f.prep.start(plan.planId, f.project, f.guard)
  expect(f.spawn).toHaveBeenCalledWith(
    plan.executable,
    plan.args,
    expect.objectContaining({ cwd: "/repo" }),
  )
  await new Promise((r) => setTimeout(r, 0))
  expect(f.prep.status("p")?.state).toBe("completed")
})
test("locked dependency approval is invalid after lock or package edit", async () => {
  const f = fixture(),
    plan = await f.prep.inspect(f.project, "locked-install", f.guard)
  expect(plan.args).toEqual(["ci", "--workspaces=false"])
  f.changeLock()
  await expect(f.prep.start(plan.planId, f.project, f.guard)).rejects.toThrow("changed")
  expect(f.spawn).not.toHaveBeenCalled()
  const second = await f.prep.inspect(f.project, "locked-install", f.guard)
  f.changePackage()
  await expect(f.prep.start(second.planId, f.project, f.guard)).rejects.toThrow("changed")
  expect(f.spawn).not.toHaveBeenCalled()
})
test("nested checkout and unpinned manager fail before process", async () => {
  const f = fixture()
  f.outside()
  await expect(f.prep.inspect(f.project, "expo-prebuild", f.guard)).rejects.toThrow("standalone")
  const g = fixture("npm@latest")
  await expect(g.prep.inspect(g.project, "locked-install", g.guard)).rejects.toThrow(
    "exact packageManager",
  )
  expect(f.spawn).not.toHaveBeenCalled()
  expect(g.spawn).not.toHaveBeenCalled()
})
test("invalid or cancelled approval cannot dispatch", async () => {
  const f = fixture(),
    plan = await f.prep.inspect(f.project, "expo-prebuild", f.guard)
  const cancel = new AbortController()
  cancel.abort()
  await expect(f.prep.start(plan.planId, f.project, f.guard, cancel.signal)).rejects.toThrow(
    "cancelled",
  )
  expect(f.spawn).not.toHaveBeenCalled()
  await expect(f.prep.start("not-plan", f.project, f.guard)).rejects.toThrow("Review")
})
