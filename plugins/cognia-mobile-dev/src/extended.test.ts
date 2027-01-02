import { selector, androidMatches, iosMatches, find, tapMatch, condition, swipe } from "./qa"
import { Avds, avdNames } from "./avds"
import { DevServers, detect } from "./dev-servers"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"

const serial = "emulator-5554",
  udid = "11111111-2222-3333-4444-555555555555"
const android = { platform: "android", id: serial, name: "Pixel", port: 3201 } as Binding
const ios = { platform: "ios", id: udid, name: "iPhone", port: 3200 } as Binding
const query = selector("label", "Submit")
const cfg = { width: 1080, height: 2400, rotation: 0 }
const button = {
  class: "android.widget.Button",
  package: "dev.demo",
  resourceId: "dev.demo:id/submit",
  text: "Submit",
  bounds: { left: 100, top: 1700, right: 980, bottom: 1900 },
  enabled: true,
}
const ax = (...nodes: unknown[]) => ({
  rotation: 0,
  root: {
    class: "android.widget.FrameLayout",
    bounds: { left: 0, top: 40, right: 1080, bottom: 2380 },
    children: nodes,
  },
})
const iosAx = (...nodes: unknown[]) => ({ screen: { width: 402, height: 874 }, nodes })
const ok = (stdout = "") => ({ success: true, code: 0, stdout, stderr: "" })
const empty = { success: false, code: 1, stdout: "", stderr: "" }
const response = (data: unknown) => ({ ok: true, status: 200, data })
const stream = (text = "") =>
  new ReadableStream<string>({
    start(c) {
      if (text) c.enqueue(text)
      c.close()
    },
  })
function child() {
  let exit!: (code: number) => void
  const exited = new Promise<number>((r) => (exit = r))
  return {
    ready: Promise.resolve(123),
    exited,
    stdout: stream("test output"),
    stderr: stream(),
    dispose: jest.fn(async () => exit(0)),
  }
}
test("raw Android tree: exact case and full IDs, actual rotated display not app root size", () => {
  expect(
    androidMatches(
      ax(button, { ...button, text: "submit", resourceId: "dev.other:id/submit" }),
      cfg,
      query,
    ),
  ).toHaveLength(1)
  expect(androidMatches(ax(button), cfg, selector("id", "dev.demo:id/submit"))[0].point).toEqual({
    x: 540 / 1079,
    y: 1800 / 2399,
  })
  expect(androidMatches(ax(button), cfg, selector("id", "dev.other:id/submit"))).toEqual([])
  expect(() => androidMatches({ rotation: 0, root: null }, cfg, query)).toThrow("No valid")
  expect(() => androidMatches(ax(button), { ...cfg, rotation: 1 }, query)).toThrow("No valid")
  expect(
    androidMatches(
      ax({ ...button, bounds: { left: -10, top: 0, right: 40, bottom: 50 } }),
      cfg,
      query,
    )[0].point,
  ).toBeUndefined()
})
test("never taps duplicate, moved, disabled or partly visible Android target; no silent fallback", async () => {
  for (const mode of ["duplicate", "moved", "disabled", "cropped"]) {
    let samples = 0
    const get = jest.fn(async (url: string) =>
      response(
        url.endsWith("/config")
          ? cfg
          : mode === "duplicate"
            ? ax(button, button)
            : mode === "moved" && ++samples > 1
              ? ax({ ...button, bounds: { ...button.bounds, left: 200 } })
              : mode === "disabled"
                ? ax({ ...button, enabled: false })
                : mode === "cropped"
                  ? ax({ ...button, bounds: { ...button.bounds, left: -200 } })
                  : ax(button),
      ),
    )
    const post = jest.fn(),
      h = { network: { get, post } } as never
    await expect(tapMatch(h, android, query, async () => {})).rejects.toThrow()
    expect(post).not.toHaveBeenCalled()
  }
})
test("fresh Android exact match dispatches one point, no action replay after uncertain response", async () => {
  const get = jest.fn(async (url: string) => response(url.endsWith("/config") ? cfg : ax(button)))
  const post = jest.fn(async () => ({ ok: false, status: 503, data: { ok: false } })),
    h = { network: { get, post } } as never
  await expect(tapMatch(h, android, query, async () => {})).rejects.toThrow("not confirmed")
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith(
    "http://127.0.0.1:3201/helper/" + serial + "/action",
    { action: "tap", x: 540 / 1079, y: 1800 / 2399 },
    expect.anything(),
  )
  expect(get).toHaveBeenCalledTimes(4)
})
test("iOS uses same live ref twice, never replays stale ref or retargets", async () => {
  const element = { label: "Submit", ref: "@e2", enabled: true }
  const get = jest.fn(async () => response(iosAx(element))),
    post = jest.fn(async () => ({ ok: false, status: 409, data: { error: "stale_ref" } }))
  await expect(
    tapMatch({ network: { get, post } } as never, ios, query, async () => {}),
  ).rejects.toThrow("stale_ref")
  expect(post).toHaveBeenCalledWith(
    "http://127.0.0.1:3200/helper/" + udid + "/ax/act",
    { ref: "@e2", action: "tap", settle: false },
    expect.anything(),
  )
  expect(post).toHaveBeenCalledTimes(1)
  get
    .mockResolvedValueOnce(response(iosAx(element)))
    .mockResolvedValueOnce(response(iosAx({ ...element, ref: "@e3" })))
  await expect(
    tapMatch({ network: { get, post } } as never, ios, query, async () => {}),
  ).rejects.toThrow("changed")
  expect(post).toHaveBeenCalledTimes(1)
  expect(iosMatches(iosAx({ ...element, offscreen: true }), query)).toEqual([])
})
test("condition waits on successful observations; broken hierarchy cannot pass absence; timeout and cancellation honest", async () => {
  jest.useFakeTimers()
  try {
    const read = jest
      .fn()
      .mockResolvedValueOnce([{ node: button }])
      .mockResolvedValueOnce([])
    const gone = condition(read, "absent", 3000)
    await jest.advanceTimersByTimeAsync(900)
    await expect(gone).resolves.toMatchObject({ satisfied: true, attempts: 2 })
    await expect(
      condition(
        async () => {
          throw Error("unreadable tree")
        },
        "absent",
        1000,
      ),
    ).rejects.toThrow("unreadable")
    const timeout = condition(async () => [], "present", 1000)
    await jest.advanceTimersByTimeAsync(1100)
    await expect(timeout).resolves.toMatchObject({ satisfied: false, reason: "timeout" })
    const ac = new AbortController()
    ac.abort()
    await expect(condition(async () => [], "absent", 1000, ac.signal)).rejects.toThrow("Cancelled")
  } finally {
    jest.useRealTimers()
  }
})
test("gesture is one complete sequence on iOS, one typed action on Android", async () => {
  const execute = jest.fn(async () => ok()),
    post = jest.fn(async () => response({ ok: true })),
    h = { shell: { execute }, network: { post } } as never,
    g = { x1: 0.2, y1: 0.8, x2: 0.2, y2: 0.2 }
  await swipe(h, ios, g)
  expect(execute).toHaveBeenCalledTimes(1)
  const opts = (execute.mock.calls as unknown as [string, { args: string[] }][])[0][1]
  const events = JSON.parse(opts.args[1])
  expect(events[0]).toMatchObject({ type: "begin", x: 0.2, y: 0.8 })
  expect(events.at(-1).type).toBe("end")
  expect(opts.args.slice(2)).toEqual(["-d", udid, "--url", "http://127.0.0.1:3200"])
  await swipe(h, android, g)
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining(serial),
    { action: "swipe", ...g, durationMs: 350 },
    expect.anything(),
  )
})
function avdFixture() {
  const c = child(),
    spawn = jest.fn(() => c),
    execute = jest.fn(async (program: string, o: { args: string[] }) => {
      if (program === "emulator") return ok("Pixel_1\nPixel_2")
      if (program === "adb" && o.args[0] === "devices") return ok("List of devices attached")
      if (program === "adb" && o.args.includes("name")) return ok("Pixel_1\nOK")
      if (program === "adb" && o.args.includes("sys.boot_completed")) return ok("1")
      if (program === "lsof") return o.args.includes("-p") ? ok("p123\nn127.0.0.1:5554\n") : empty
      throw Error("unexpected " + program)
    })
  return { a: new Avds({ execute, spawn } as never), execute, spawn, c }
}
test("AVD uses explicitly installed name and free console ports; verifies child + serial + AVD name + boot; only stops owned process", async () => {
  const f = avdFixture()
  expect(await f.a.list()).toEqual(["Pixel_1", "Pixel_2"])
  await f.a.start("chat", "Pixel_1", 5554)
  expect(f.spawn).toHaveBeenCalledWith(
    "emulator",
    ["-avd", "Pixel_1", "-port", "5554", "-no-snapshot-save"],
    { timeout: 600000 },
  )
  expect(f.a.reservedByOther("other", serial)).toBe(true)
  expect(await f.a.readiness("chat")).toMatchObject({ ready: true, device: serial })
  await f.a.stop("other")
  expect(f.c.dispose).not.toHaveBeenCalled()
  await f.a.stop("chat")
  expect(f.c.dispose).toHaveBeenCalled()
})
test("AVD never starts on existing serial/name or busy console; cannot match boot by unrelated listener", async () => {
  const f = avdFixture()
  const impl = f.execute.getMockImplementation()!
  f.execute.mockImplementation((p, o) =>
    p === "adb" && o.args[0] === "devices" ? Promise.resolve(ok(serial + "\tdevice")) : impl(p, o),
  )
  await expect(f.a.start("chat", "Pixel_1", 5554)).rejects.toThrow("already in use")
  expect(f.spawn).not.toHaveBeenCalled()
  f.execute.mockImplementation(impl)
  await f.a.start("chat", "Pixel_1", 5554)
  f.execute.mockImplementation((p, o) =>
    p === "lsof" && o.args.includes("-p") ? Promise.resolve(empty) : impl(p, o),
  )
  await expect(f.a.readiness("chat")).resolves.toMatchObject({ ready: false })
  await f.a.stop("chat")
})
function metroFixture(framework: "expo" | "react-native" = "expo") {
  const root = "/opened/mobile",
    c = child(),
    spawn = jest.fn(() => c),
    read = jest.fn(async () =>
      JSON.stringify({ name: "example", dependencies: { [framework]: "1.0.0" } }),
    )
  let mapped = false
  const execute = jest.fn(async (p: string, o: { args: string[] }) => {
    const a = o.args
    if (p === "realpath") return ok(a[0])
    if (p === "stat") return ok("1:42")
    if (p === "lsof") return a.includes("-p") ? ok("p123\nn127.0.0.1:8081\n") : empty
    if (p === "adb" && a.includes("/proc/sys/kernel/random/boot_id")) return ok(udid)
    if (p === "adb" && a.includes("--list"))
      return ok(mapped ? "emulator-5554 tcp:8081 tcp:8081" : "")
    if (p === "adb" && a.includes("--remove")) {
      mapped = false
      return ok("")
    }
    if (p === "adb" && a.includes("--no-rebind")) {
      mapped = true
      return ok("8081")
    }
    throw Error("unexpected " + p)
  })
  const acquire = jest.fn(async ({ path }: { path: string }) => ({
      root: path,
      ephemeral: false,
      origin: "local-path",
    })),
    release = jest.fn(async () => true),
    get = jest.fn(async () => response("packager-status:running"))
  const d = new DevServers(
    { shell: { execute, spawn }, workspace: { read, acquire, release }, network: { get } } as never,
    (s) => (s === "chat" ? android : undefined),
    () => udid,
  )
  return { d, execute, spawn, read, acquire, get, c, root }
}
test.each(["expo", "react-native"] as const)(
  "Metro starts existing project-local %s CLI in exact package, verifies process and port, no dependency install",
  async (framework) => {
    const f = metroFixture(framework)
    await f.d.configure("chat", f.root)
    await f.d.start("chat", 8081)
    await new Promise((r) => setTimeout(r, 0))
    expect(f.d.status("chat")).toMatchObject({ phase: "ready", project: f.root, framework })
    expect(f.spawn).toHaveBeenCalledWith(
      f.root + "/node_modules/.bin/" + framework,
      framework === "expo"
        ? ["start", "--localhost", "--port", "8081"]
        : ["start", "--host", "127.0.0.1", "--port", "8081"],
      expect.objectContaining({ cwd: f.root, timeout: 600000 }),
    )
    expect(f.d.status("other")).toBeUndefined()
    expect(f.d.output("chat")).toBe("test output")
    const connection = await f.d.connectAndroid("chat", android)
    expect(connection).toMatchObject({
      mapped: true,
      existing: false,
      appConnected: false,
      device: serial,
    })
    expect(f.execute).toHaveBeenCalledWith(
      "adb",
      expect.objectContaining({
        args: ["-s", serial, "reverse", "--no-rebind", "tcp:8081", "tcp:8081"],
      }),
    )
    await f.d.stop("chat")
    expect(f.d.status("chat")?.phase).toBe("stopped")
    expect(f.d.reverseStatus("chat")).toBeNull()
    expect(f.execute).toHaveBeenCalledWith(
      "adb",
      expect.objectContaining({ args: ["-s", serial, "reverse", "--remove", "tcp:8081"] }),
    )
  },
)
test("Metro refuses unrelated port and package outside authorized workspace; no npx or global CLI", async () => {
  const f = metroFixture(),
    impl = f.execute.getMockImplementation()!
  await f.d.configure("chat", f.root)
  f.execute.mockImplementation((p, o) =>
    p === "lsof" ? Promise.resolve(ok("p999\n")) : impl(p, o),
  )
  await expect(f.d.start("chat", 8081)).rejects.toThrow("occupied")
  expect(f.spawn).not.toHaveBeenCalled()
  f.execute.mockImplementation((p, o) =>
    p === "realpath" && o.args[0].includes("node_modules")
      ? Promise.resolve(ok("/elsewhere/expo"))
      : impl(p, o),
  )
  await expect(f.d.start("chat", 8081)).rejects.toThrow("outside")
  expect(f.spawn).not.toHaveBeenCalled()
  expect(() => detect('{"dependencies":{}}')).toThrow("No Expo")
})
test("Metro must not treat wildcard listener as local-only; refuses healthy unrelated service", async () => {
  const f = metroFixture(),
    impl = f.execute.getMockImplementation()!
  await f.d.configure("chat", f.root)
  f.execute.mockImplementation((p, o) =>
    p === "lsof" && o.args.includes("-p") ? Promise.resolve(ok("p123\nn*:8081\n")) : impl(p, o),
  )
  await f.d.start("chat", 8081)
  await new Promise((r) => setTimeout(r, 0))
  expect(f.d.status("chat")?.phase).toBe("failed")
  expect(f.get).not.toHaveBeenCalled()
  expect(f.c.dispose).toHaveBeenCalled()
})

test("pre-existing reverse is read-only and never deleted; owned reverse with changed boot is preserved", async () => {
  const f = metroFixture()
  await f.d.configure("chat", f.root)
  await f.d.start("chat", 8081)
  await new Promise((r) => setTimeout(r, 0))
  const base = f.execute.getMockImplementation()!
  f.execute.mockImplementation((p, o) =>
    p === "adb" && o.args.includes("--list")
      ? Promise.resolve(ok("emulator-5554 tcp:8081 tcp:8081"))
      : base(p, o),
  )
  expect(await f.d.connectAndroid("chat", android)).toMatchObject({ existing: true })
  expect(f.d.reverseStatus("chat")).toBeNull()
  await f.d.stop("chat")
  expect(f.execute.mock.calls.some(([p, o]) => p === "adb" && o.args.includes("--remove"))).toBe(
    false,
  )
  const g = metroFixture()
  await g.d.configure("chat", g.root)
  await g.d.start("chat", 8081)
  await new Promise((r) => setTimeout(r, 0))
  await g.d.connectAndroid("chat", android)
  const original = g.execute.getMockImplementation()!
  g.execute.mockImplementation((p, o) =>
    p === "adb" && o.args.includes("/proc/sys/kernel/random/boot_id")
      ? Promise.resolve(ok("44444444-4444-4444-4444-444444444444"))
      : original(p, o),
  )
  await expect(g.d.stop("chat")).rejects.toThrow("continuity changed")
  expect(g.d.reverseStatus("chat")).toMatchObject({ serial, endpoint: "tcp:8081" })
  expect(g.execute.mock.calls.some(([p, o]) => p === "adb" && o.args.includes("--remove"))).toBe(
    false,
  )
})

test("failed AVD stop retains its reservation and refuses to report ready until recovered", async () => {
  const f = avdFixture()
  await f.a.start("chat", "Pixel_1", 5554)
  f.c.dispose.mockRejectedValueOnce(Error("stop receipt lost"))
  await expect(f.a.stop("chat")).rejects.toThrow("stop unconfirmed")
  expect(f.a.status("chat")).toMatchObject({ running: true, exit: expect.stringContaining("unconfirmed") })
  expect(await f.a.readiness("chat")).toMatchObject({ ready: false })
  await expect(f.a.start("other", "Pixel_1", 5556)).rejects.toThrow("already selected")
  await f.a.stop("chat")
  expect(f.a.status("chat")).toMatchObject({ running: false })
})

test("failed Metro disposal blocks release and a new server until the owned handle is stopped", async () => {
  const f = metroFixture()
  await f.d.configure("chat", f.root)
  await f.d.start("chat", 8081)
  await new Promise((r) => setTimeout(r, 0))
  f.c.dispose.mockRejectedValueOnce(Error("stop receipt lost"))
  await expect(f.d.stop("chat")).rejects.toThrow("stop unconfirmed")
  expect(f.d.status("chat")).toMatchObject({ phase: "failed", ownsProcess: true })
  await expect(f.d.releaseAsync("chat")).rejects.toThrow("Stop")
  await expect(f.d.start("chat", 8081)).rejects.toThrow("Confirm")
  await f.d.stop("chat")
  expect(f.d.status("chat")).toMatchObject({ phase: "stopped", ownsProcess: false })
})
