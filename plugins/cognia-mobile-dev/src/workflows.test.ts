import { Workflows, androidOutput, iosProduct, relative } from "./workflows"
import { capture, encodeImage, Previews } from "./preview"
import { createTools } from "./index"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding, MobileRuntime } from "./runtime"

const serial = "emulator-5554",
  udid = "11111111-2222-3333-4444-555555555555",
  bundle = "dev.cognia.demo"
const root = "/opened/checkout one"
const android = { platform: "android", id: serial, name: "Pixel", port: 3201 } as Binding
const ios = { platform: "ios", id: udid, name: "iPhone", port: 3200 } as Binding
const form = { root, directory: ".", target: ":app", scheme: "", appId: bundle }
const meta = (overrides = {}) =>
  JSON.stringify({
    variantName: "debug",
    applicationId: bundle,
    elements: [{ filters: [], outputFile: "app-debug.apk" }],
    ...overrides,
  })
const settings = [
  {
    buildSettings: {
      PRODUCT_BUNDLE_IDENTIFIER: bundle,
      WRAPPER_EXTENSION: "app",
      PLATFORM_NAME: "iphonesimulator",
      WRAPPER_NAME: "Sample.app",
      EXECUTABLE_NAME: "Sample",
    },
  },
]
const ok = (stdout = "") => ({ stdout, stderr: "", code: 0, success: true })
const stream = (s = "") =>
  new ReadableStream<string>({
    start(c) {
      if (s) c.enqueue(s)
      c.close()
    },
  })
function fixture(d = android) {
  const spy = jest.fn(async (program: string, o: { args: string[] }) => {
    const a = o.args
    if (program === "realpath") return ok(a[0])
    if (program === "stat") return ok("1:80")
    if (program === "adb") {
      if (a.includes("/proc/sys/kernel/random/boot_id")) return ok(udid)
      if (a.includes("install")) return ok("Performing streamed install\nSuccess")
      if (a.includes("resolve-activity")) return ok("priority=0\n" + bundle + "/.MainActivity")
      if (a.includes("start")) return ok("Status: ok\nActivity: " + bundle + "/.MainActivity")
      if (a.includes("pidof")) return ok("543")
      if (a.includes("logcat")) return ok("sample output")
    }
    if (program === "apkanalyzer") return ok(bundle)
    if (program === "mktemp") return ok("/tmp/cognia-mobile-build.12345678")
    if (program === "xcodebuild") return ok(JSON.stringify(settings))
    if (program === "/usr/libexec/PlistBuddy") return ok(bundle)
    if (program === "xcrun" && a.includes("list"))
      return ok(JSON.stringify({ devices: { r: [{ isAvailable: true, state: "Booted", udid }] } }))
    if (program === "xcrun" && a.includes("install")) return ok()
    if (program === "xcrun" && a.includes("launch")) return ok(bundle + ": 41")
    if (program === "serve-sim") return ok(JSON.stringify({ frontmostApp: bundle }))
    throw Error("Unexpected command: " + program + " " + a.join(" "))
  })
  const spawn = jest.fn((_p: string, _a: string[], _o: Record<string, unknown>) => ({
    ready: Promise.resolve(123),
    exited: Promise.resolve(0),
    stdout: stream("building\n"),
    stderr: stream(),
    dispose: jest.fn(async () => {}),
  }))
  const workspace = {
    getActiveRoot: jest.fn(() => "/another/active/ui/root"),
    acquire: jest.fn(async (x: { path: string }) => ({
      root: x.path,
      origin: "local-path",
      ephemeral: false,
    })),
    release: jest.fn(async () => true),
    read: jest.fn(async () => meta()),
  }
  const network = { get: jest.fn(async () => ({ ok: true, data: { packageName: bundle } })) }
  const h = { shell: { execute: spy, spawn }, workspace, network } as unknown as Pick<
    PluginContext,
    "shell" | "network" | "workspace"
  >
  const w = new Workflows(h, (s) => (s === "chat" ? d : undefined))
  return { w, h, spy, spawn, workspace, network }
}
test("Android: precise worktree -> standard AGP output -> manifest check -> targeted install, launch, foreground and PID logs", async () => {
  const f = fixture()
  await f.w.configure("chat", form)
  f.w.start("chat")
  await f.w.wait("chat")
  expect(f.spawn).toHaveBeenCalledWith(
    root + "/gradlew",
    ["--console=plain", "--no-daemon", ":app:assembleDebug"],
    expect.objectContaining({ cwd: root, timeout: 600000 }),
  )
  expect(f.workspace.getActiveRoot).not.toHaveBeenCalled()
  expect(f.workspace.read).toHaveBeenCalledWith(
    expect.objectContaining({ root }),
    "app/build/outputs/apk/debug/output-metadata.json",
  )
  expect(f.w.snapshot("chat")).toMatchObject({
    state: "verified",
    evidence: bundle,
    logs: expect.arrayContaining(["building\n"]),
  })
  await expect(f.w.appLogs("chat")).resolves.toMatchObject({ app: bundle, text: "sample output" })
  expect(
    f.spy.mock.calls
      .filter(([p]) => p === "adb")
      .every(([, o]) => o.args[0] === "-s" && o.args[1] === serial),
  ).toBe(true)
  expect(f.w.snapshot("other")).toBeUndefined()
  expect(() => f.w.start("other")).toThrow("Confirm")
})
test("iOS uses isolated DerivedData, full bundle and UDID; acknowledges missing foreground evidence", async () => {
  const f = fixture(ios),
    impl = f.spy.getMockImplementation()!
  f.spy.mockImplementation((p, o) =>
    p === "serve-sim" ? Promise.resolve({ ...ok(), success: false, code: 1 }) : impl(p, o),
  )
  await f.w.configure("chat", { ...form, target: "Sample.xcworkspace", scheme: "Sample" })
  f.w.start("chat")
  await f.w.wait("chat")
  expect(f.spawn.mock.calls[0]).toEqual([
    "xcodebuild",
    expect.arrayContaining([
      "-workspace",
      root + "/Sample.xcworkspace",
      "platform=iOS Simulator,id=" + udid,
      "-derivedDataPath",
      "/tmp/cognia-mobile-build.12345678",
      "build",
    ]),
    expect.objectContaining({ cwd: root }),
  ])
  expect(f.spy).toHaveBeenCalledWith(
    "xcrun",
    expect.objectContaining({
      args: [
        "simctl",
        "install",
        udid,
        "/tmp/cognia-mobile-build.12345678/Build/Products/Sample.app",
      ],
    }),
  )
  expect(f.w.snapshot("chat")).toMatchObject({ state: "launched-unverified" })
})
test.each([
  meta({ applicationId: "dev.someone.else" }),
  meta({ elements: [{ outputFile: "../foreign.apk" }] }),
  meta({ elements: [{ outputFile: "a.apk" }, { outputFile: "b.apk" }] }),
])("unsupported output never installs", async (value) => {
  const f = fixture()
  f.workspace.read.mockResolvedValue(value)
  await f.w.configure("chat", form)
  f.w.start("chat")
  await f.w.wait("chat")
  expect(f.w.snapshot("chat")).toMatchObject({ state: "failed", stage: "artifact" })
  expect(f.spy.mock.calls.some(([, o]) => o.args.includes("install"))).toBe(false)
})
test("changed worktree or recycled serial does not run build", async () => {
  for (const which of ["stat", "boot"]) {
    const f = fixture()
    await f.w.configure("chat", form)
    const impl = f.spy.getMockImplementation()!
    f.spy.mockImplementation((p, o) =>
      which === "stat" && p === "stat"
        ? Promise.resolve(ok("1:81"))
        : which === "boot" && o.args.includes("/proc/sys/kernel/random/boot_id")
          ? Promise.resolve(ok("99999999-2222-3333-4444-555555555555"))
          : impl(p, o),
    )
    f.w.start("chat")
    await f.w.wait("chat")
    expect(f.w.snapshot("chat")?.state).toBe("failed")
    expect(f.spawn).not.toHaveBeenCalled()
  }
})
test("cancellation before process exits prevents install; log is preserved", async () => {
  const f = fixture()
  f.spawn.mockImplementation((_p, _a, o) => {
    const signal = o.signal as AbortSignal
    return {
      ready: Promise.resolve(123),
      stdout: stream("building\n"),
      stderr: stream(),
      exited: new Promise<number>((resolve) => signal.addEventListener("abort", () => resolve(1))),
      dispose: jest.fn(async () => {}),
    }
  })
  await f.w.configure("chat", form)
  f.w.start("chat")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(() => f.w.start("chat")).toThrow("already")
  expect(() => f.w.release("chat")).toThrow("cancel")
  f.w.cancel("chat")
  await f.w.wait("chat")
  expect(f.w.snapshot("chat")).toMatchObject({ state: "cancelled", logs: ["building\n"] })
  expect(f.spy.mock.calls.some(([, o]) => o.args.includes("install"))).toBe(false)
})
test("missing APP manifest identity and uncertain install never lead to launch/retry", async () => {
  for (const reason of ["wrong app", "uncertain install"]) {
    const f = fixture(),
      impl = f.spy.getMockImplementation()!
    f.spy.mockImplementation((p, o) =>
      p === "apkanalyzer" && reason === "wrong app"
        ? Promise.resolve(ok("dev.other.app"))
        : p === "adb" && o.args.includes("install") && reason === "uncertain install"
          ? Promise.resolve(ok("device disconnected"))
          : impl(p, o),
    )
    await f.w.configure("chat", form)
    f.w.start("chat")
    await f.w.wait("chat")
    expect(f.w.snapshot("chat")?.state).toBe("failed")
    expect(f.spy.mock.calls.filter(([, o]) => o.args.includes("install")).length).toBe(
      reason === "wrong app" ? 0 : 1,
    )
    expect(f.spy.mock.calls.some(([, o]) => o.args.includes("start"))).toBe(false)
  }
})
test("host denied a canonical symlink target: no build; invalid variant and ambiguous Xcode product rejected", async () => {
  const f = fixture()
  f.workspace.acquire.mockRejectedValue(Error("not inside an opened workspace"))
  await expect(f.w.configure("chat", form)).rejects.toThrow("opened")
  expect(f.spawn).not.toHaveBeenCalled()
  expect(() => relative("app/../stranger")).toThrow()
  expect(() => androidOutput(meta({ variantName: "release" }), bundle)).toThrow()
  expect(() => iosProduct(JSON.stringify([...settings, ...settings]), bundle)).toThrow()
})
test("Agent run accepts only current human-confirmed binding, exact root, app and serial; cancellation is run-specific", async () => {
  const f = fixture(),
    p = (await f.w.configure("chat", form))!
  const fake = {
    flows: f.w,
    startBuild: (s: string) => f.w.start(s),
    status: () => android,
    previews: { state: () => null },
  } as unknown as MobileRuntime
  const tools = createTools(fake)
  const run = tools.find((t) => t.name === "mobile_build_run")!,
    cancel = tools.find((t) => t.name === "mobile_build_cancel")!
  const c = { sessionId: "chat" } as never
  const params = { worktree: root, device: serial, appId: bundle, bindingId: p.bindingId }
  await expect(run.execute({ ...params, worktree: "/other" }, c)).rejects.toThrow("changed")
  await expect(run.execute({ ...params, bindingId: "expired" }, c)).rejects.toThrow("changed")
  expect(f.spawn).not.toHaveBeenCalled()
  const accepted = (await run.execute(params, c)) as { runId: string }
  await expect(cancel.execute({ runId: "previous" }, c)).rejects.toThrow("current")
  await cancel.execute({ runId: accepted.runId }, c)
  await f.w.wait("chat")
  expect(f.w.snapshot("chat")?.state).toBe("cancelled")
})
test("capture rejects error HTML and truncated image; preserves binary PNG/JPEG", async () => {
  const jpg = new Uint8Array([255, 216, 255, 0, 1, 255, 217])
  const read = jest.fn(async () => ({ ok: true, data: jpg.buffer }))
  const h = { network: { get: read } } as unknown as Pick<PluginContext, "shell" | "network">
  expect((await capture(h, android)).data).toBe(Buffer.from(jpg).toString("base64"))
  expect(read).toHaveBeenCalledWith(
    "http://127.0.0.1:3201/helper/" + serial + "/screenshot.png",
    expect.objectContaining({ responseType: "arraybuffer" }),
  )
  expect(() => encodeImage(jpg.slice(0, -1).buffer)).toThrow("Incomplete")
  expect(() => encodeImage(new TextEncoder().encode("<html/>").buffer)).toThrow("Incomplete")
})
test("never claims a healthy port until own child is listening; stop only owned child", async () => {
  const child = {
    ready: Promise.resolve(123),
    exited: new Promise(() => {}),
    stdout: stream(),
    stderr: stream(),
    dispose: jest.fn(async () => {}),
  }
  const execute = jest.fn(async () => ok("p123\nn127.0.0.1:3201\n")),
    spawn = jest.fn(() => child),
    get = jest.fn(async () => ({ ok: true, data: { status: "ok" } }))
  const p = new Previews({ shell: { spawn, execute }, network: { get } } as never)
  await expect(p.start("chat", android)).resolves.toMatchObject({ ready: true, device: serial })
  expect(execute.mock.calls.length).toBe(1)
  expect(spawn).toHaveBeenCalledWith(
    "serve-avd",
    [serial, "--host", "127.0.0.1", "--port", "3201"],
    { timeout: 600000 },
  )
  await p.stop("stranger")
  expect(child.dispose).not.toHaveBeenCalled()
  await p.stop("chat")
  expect(child.dispose).toHaveBeenCalledTimes(1)
})

test("failed preview startup retains owned handle until Stop has a receipt", async () => {
  const child = {
    ready: Promise.reject(Error("start receipt lost")),
    exited: new Promise<number>(() => {}),
    stdout: stream(), stderr: stream(),
    dispose: jest.fn(async () => {}).mockRejectedValueOnce(Error("stop receipt lost")),
  }
  const spawn = jest.fn(() => child)
  const p = new Previews({ shell: { spawn }, network: {} } as never)
  await expect(p.start("chat", android)).rejects.toThrow("stop unconfirmed")
  expect(p.state("chat")).toMatchObject({ ready: false, error: expect.stringContaining("unconfirmed") })
  await expect(p.start("other", android)).rejects.toThrow("already uses")
  expect(spawn).toHaveBeenCalledTimes(1)
  await p.stop("chat")
  expect(child.dispose).toHaveBeenCalledTimes(2)
  expect(p.state("chat")).toBeNull()
})
