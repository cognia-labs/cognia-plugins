import {
  chooseApk,
  parseApkMetadata,
  gradleCandidates,
  xcodeSchemes,
  effectiveDensity,
  swiftEvidence,
  packageManager,
} from "./native-project"
import { openExpo, validateExpoOpen } from "./expo-open"
import { detectFlutter, FlutterDevelopment } from "./flutter-dev"
import { Workflows } from "./workflows"
import type { Binding } from "./runtime"
const android = { id: "emulator-5554", platform: "android", name: "Pixel", port: 3201 } as Binding
const ios = {
  id: "11111111-2222-3333-4444-555555555555",
  platform: "ios",
  name: "iPhone",
  port: 3200,
} as Binding
const boot = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  root = "/opened/mobile",
  app = "dev.example.client"
const ok = (stdout = "") => ({ success: true, code: 0, stderr: "", stdout })
const resp = (data: unknown) => ({ ok: true, status: 200, data })
const apk = (variantName: string, elements: unknown[], applicationId = app) =>
  JSON.stringify({ variantName, applicationId, elements })
test("selects full universal APK or matching independent ABI/density APK, refuses config split and mismatched variant", () => {
  const abi = (value: string) => ({ filterType: "ABI", value }),
    density = (value: string) => ({ filterType: "DENSITY", value })
  const outputs = [
    { outputFile: "free-arm.apk", type: "ONE_OF_MANY", filters: [abi("arm64-v8a")] },
    { outputFile: "free-x86.apk", type: "ONE_OF_MANY", filters: [abi("x86_64")] },
    {
      outputFile: "free-x86-xxhdpi.apk",
      type: "ONE_OF_MANY",
      filters: [abi("x86_64"), density("xxhdpi")],
    },
  ]
  const meta = parseApkMetadata(apk("freeDebug", outputs), "freeDebug", app)
  expect(chooseApk(meta, ["x86_64", "arm64-v8a"], 480).filename).toBe("free-x86-xxhdpi.apk")
  expect(chooseApk(meta, ["arm64-v8a"], 320).filename).toBe("free-arm.apk")
  expect(
    chooseApk(
      parseApkMetadata(
        apk("freeDebug", [
          ...outputs,
          { outputFile: "universal.apk", filters: [], type: "UNIVERSAL" },
        ]),
        "freeDebug",
        app,
      ),
      [],
    ).filename,
  ).toBe("universal.apk")
  expect(() => parseApkMetadata(apk("paidDebug", outputs), "freeDebug", app)).toThrow("variant")
  expect(() =>
    parseApkMetadata(
      apk("freeDebug", [{ outputFile: "config.apk", type: "SPLIT", filters: [] }]),
      "freeDebug",
      app,
    ),
  ).toThrow("standalone")
  expect(() => chooseApk(meta, ["riscv64"], 160)).toThrow("compatible")
  expect(effectiveDensity("Physical density: 480\nOverride density: 320")).toBe(320)
})
test("real target discovery shapes and evidence are not arbitrary task names", () => {
  expect(
    gradleCandidates(
      "app:assembleFreeDebug - Build\n:app:bundlePaidDebug - Bundle\napp:assembleFreeDebugAndroidTest - tests\nclean\nrandom",
    ),
  ).toEqual([
    { module: ":app", variant: "freeDebug", action: "assemble" },
    { module: ":app", variant: "paidDebug", action: "bundle" },
  ])
  expect(xcodeSchemes('{"workspace":{"schemes":["App","App"]}}')).toEqual(["App"])
  expect(swiftEvidence({ objects: { abc: { isa: "XCRemoteSwiftPackageReference" } } })).toBe(true)
  expect(swiftEvidence({ objects: { abc: { isa: "PBXProject" } } })).toBe(false)
  expect(packageManager({ packageManager: "pnpm@11" }, ["pnpm-lock.yaml"])).toMatchObject({
    manager: "pnpm",
    command: "pnpm install --frozen-lockfile",
  })
  expect(packageManager({ packageManager: "pnpm@11" }, ["yarn.lock"])).toMatchObject({
    manager: null,
  })
})
const devLink = (link = "myapp://?__expo_url=" + encodeURIComponent("http://127.0.0.1:8081")) => ({
  runtime: "custom",
  url: link,
  scheme: "myapp",
  appId: app,
  availableRuntimes: ["expo", "custom"],
})
test("Expo validates concrete SDK58 and legacy custom links, explicit app, same loopback origin, and rejects arbitrary link", () => {
  expect(validateExpoOpen(devLink(), "custom", 8081, android, app)).toMatchObject({
    appId: app,
    scheme: "myapp",
  })
  expect(
    validateExpoOpen(
      devLink(
        "myapp://expo-development-client/?url=" + encodeURIComponent("http://localhost:8081"),
      ),
      "custom",
      8081,
      ios,
      app,
    ),
  ).toMatchObject({ appId: app })
  expect(
    validateExpoOpen(
      { runtime: "expo", url: "exp://127.0.0.1:8081", availableRuntimes: ["expo"], appId: app },
      "expo",
      8081,
      ios,
    ).appId,
  ).toBe("host.exp.Exponent")
  for (const link of [
    "myapp://?__expo_url=" + encodeURIComponent("https://other.example"),
    "myapp://?__expo_url=" + encodeURIComponent("http://localhost:8082"),
    "myapp://?__expo_url=" + encodeURIComponent("http://localhost:8081") + "&extra=bad",
    "stranger://?__expo_url=" + encodeURIComponent("http://localhost:8081"),
  ])
    expect(() => validateExpoOpen(devLink(link), "custom", 8081, android, app)).toThrow()
  expect(() => validateExpoOpen(devLink(), "custom", 8081, android, "dev.other.app")).toThrow(
    "match",
  )
})
test("Expo Android: GET discovery only, exact package and serial, reverse link, foreground evidence distinct from JS loading", async () => {
  const execute = jest.fn(async (program: string, o: { args: string[] }) =>
    o.args.includes("pm")
      ? ok("package:/data/app/client/base.apk")
      : ok("Status: ok\nActivity: " + app + "/.MainActivity"),
  )
  const get = jest.fn(async (url: string) =>
    resp(url.endsWith("/_expo/open") ? devLink() : { packageName: app }),
  )
  const map = jest.fn(async () => ({ mapped: true })),
    check = jest.fn(async () => {})
  const result = await openExpo(
    { shell: { execute }, network: { get } } as never,
    { runId: "1", root, port: 8081, device: android },
    "custom",
    app,
    check,
    map,
  )
  expect(get).toHaveBeenCalledWith(
    "http://127.0.0.1:8081/_expo/open",
    expect.objectContaining({ query: { platform: "android", runtime: "custom" } }),
  )
  expect(execute).toHaveBeenCalledWith(
    "adb",
    expect.objectContaining({ args: expect.arrayContaining(["-s", android.id, "-p", app]) }),
  )
  expect(map).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({
    dispatched: true,
    clientVerified: true,
    projectLoaded: "unverified",
  })
})
test("Expo iOS scheme must be declared in installed exact app; wrong link never opens", async () => {
  const execute = jest.fn(async (p: string, o: { args: string[] }) =>
    p === "plutil" ? ok('[{"CFBundleURLSchemes":["wrong"]}]') : ok("/data/Client.app"),
  )
  const get = jest.fn(async () => resp(devLink()))
  await expect(
    openExpo(
      { shell: { execute }, network: { get } } as never,
      { runId: "1", root, port: 8081, device: ios },
      "custom",
      app,
      async () => {},
      async () => {},
    ),
  ).rejects.toThrow("declare")
  expect(execute.mock.calls.some(([, o]) => o.args.includes("openurl"))).toBe(false)
})
const pub = "name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n"
function flutterFixture() {
  let out!: ReadableStreamDefaultController<string>, exit!: (n: number) => void
  const stdout = new ReadableStream<string>({
    start(c) {
      out = c
    },
  })
  const exited = new Promise<number>((r) => (exit = r)),
    stderr = new ReadableStream<string>({
      start(c) {
        c.close()
      },
    })
  const messages: any[] = []
  const child = {
    ready: Promise.resolve(101),
    exited,
    stdout,
    stderr,
    stdin: new WritableStream<string>({
      write(v) {
        messages.push(JSON.parse(v)[0])
      },
    }),
    dispose: jest.fn(async () => {
      try {
        out.close()
      } catch {}
      exit(0)
    }),
  }
  const execute = jest.fn(async (p: string, o: { args: string[] }) => {
    if (p === "realpath") return ok(o.args[0])
    if (p === "stat") return ok("1:40")
    if (p === "adb") return ok(boot)
    if (p === "flutter" && o.args[0] === "devices")
      return ok(JSON.stringify([{ id: android.id, isSupported: true }]))
    throw Error("unexpected " + p)
  })
  const workspace = {
    acquire: jest.fn(async ({ path }: { path: string }) => ({
      root: path,
      origin: "local-path",
      ephemeral: false,
    })),
    release: jest.fn(async () => true),
    read: jest.fn(async (_h: unknown, p: string) =>
      p === "pubspec.yaml" ? pub : p === ".dart_tool/package_config.json" ? "{}" : null,
    ),
  }
  const spawn = jest.fn(() => child)
  const f = new FlutterDevelopment(
    { shell: { execute, spawn }, workspace } as never,
    (s) => (s === "chat" ? android : undefined),
    () => boot,
  )
  const emit = (v: unknown) => out.enqueue(JSON.stringify([v]) + "\n"),
    tick = () => new Promise((r) => setTimeout(r, 0))
  return { f, child, spawn, execute, workspace, messages, emit, tick, out }
}
test("Flutter machine frames verify exact app.start/device/directory and app.started; reload/restart correlate replies", async () => {
  const x = flutterFixture()
  expect(detectFlutter(pub)).toBe("demo")
  await x.f.configure("chat", root, "lib/main.dart", "free")
  const initial = await x.f.start("chat")
  expect(initial?.phase).toBe("starting")
  expect(x.spawn).toHaveBeenCalledWith(
    "flutter",
    [
      "run",
      "--machine",
      "--no-pub",
      "--debug",
      "-d",
      android.id,
      "--target",
      "lib/main.dart",
      "--flavor",
      "free",
    ],
    expect.objectContaining({ cwd: root, timeout: 600000 }),
  )
  x.emit({ event: "app.started", params: { appId: "unrelated" } })
  await x.tick()
  expect(x.f.status("chat")?.phase).toBe("starting")
  const line =
    JSON.stringify([
      {
        event: "app.start",
        params: {
          appId: "a",
          deviceId: android.id,
          directory: root,
          launchMode: "run",
          mode: "debug",
        },
      },
    ]) + "\n"
  x.out.enqueue(line.slice(0, 25))
  x.out.enqueue(line.slice(25))
  x.emit({ event: "app.started", params: { appId: "a" } })
  x.emit({
    event: "app.debugPort",
    params: { appId: "a", wsUri: "ws://127.0.0.1:12345/abcsecret=/ws" },
  })
  await x.tick()
  expect(x.f.status("chat")?.phase).toBe("running")
  expect(x.f.output("chat")).not.toContain("abcsecret")
  for (const full of [false, true]) {
    const p = x.f.restart("chat", initial!.runId, full)
    await x.tick()
    const message = x.messages.at(-1)
    expect(message).toMatchObject({
      method: "app.restart",
      params: { appId: "a", fullRestart: full },
    })
    x.emit({ id: 999, result: { code: 0 } })
    await x.tick()
    expect(x.f.status("chat")?.pending?.method).toBe("app.restart")
    x.emit({ id: message.id, result: { code: 0, message: "reloaded" } })
    await expect(p).resolves.toMatchObject({ confirmed: true })
  }
  const stop = x.f.stop("chat")
  await x.tick()
  const message = x.messages.at(-1)
  expect(message).toMatchObject({ method: "app.stop", params: { appId: "a" } })
  x.emit({ id: message.id, result: true })
  await expect(stop).resolves.toMatchObject({ appStopConfirmed: true })
  x.f.dispose()
})
test("Flutter refuses wrong advertised target and missing pub preparation; never runs another app", async () => {
  const x = flutterFixture()
  await x.f.configure("chat", root, "lib/main.dart", "")
  x.workspace.read.mockResolvedValueOnce(null)
  await expect(x.f.start("chat")).rejects.toThrow("dependencies")
  expect(x.spawn).not.toHaveBeenCalled()
  await x.f.start("chat")
  x.emit({
    event: "app.start",
    params: {
      appId: "a",
      deviceId: "emulator-9999",
      directory: root,
      launchMode: "run",
      mode: "debug",
    },
  })
  await x.tick()
  expect(x.f.status("chat")?.phase).toBe("failed")
  expect(x.child.dispose).toHaveBeenCalled()
  x.f.dispose()
})
function nativeFixture(delivery: "apk" | "bundle") {
  const workspace = {
    acquire: jest.fn(async ({ path }: { path: string }) => ({
      root: path,
      origin: "local-path",
      ephemeral: false,
    })),
    release: jest.fn(async () => true),
    read: jest.fn(async () =>
      apk("freeDebug", [
        { outputFile: "free-arm.apk", filters: [{ filterType: "ABI", value: "arm64-v8a" }] },
        { outputFile: "free-x86.apk", filters: [{ filterType: "ABI", value: "x86_64" }] },
      ]),
    ),
  }
  const execute = jest.fn(async (p: string, o: { args: string[] }) => {
    const a = o.args
    if (p === "realpath") return ok(a[0])
    if (p === "stat") return ok("1:40")
    if (p === "find")
      return ok(
        a[0] + (delivery === "apk" ? "/free/debug/output-metadata.json" : "/app-free-debug.aab"),
      )
    if (p === "mktemp") return ok("/tmp/cognia-mobile-build.12345678")
    if (p === "apkanalyzer" || p === "bundletool") return ok(app)
    if (p === "adb") {
      if (a.includes("/proc/sys/kernel/random/boot_id")) return ok(boot)
      if (a.includes("ro.product.cpu.abilist")) return ok("x86_64,x86")
      if (a[2] === "install") return ok("Success")
      if (a.includes("path")) return ok("package:/data/app/base.apk")
      if (a.includes("resolve-activity")) return ok(app + "/.MainActivity")
      if (a.includes("start")) return ok("Status: ok")
    }
    throw Error("unexpected " + p + " " + a.join(" "))
  })
  function stream() {
    return new ReadableStream<string>({
      start(c) {
        c.close()
      },
    })
  }
  const spawn = jest.fn(() => ({
    ready: Promise.resolve(1),
    exited: Promise.resolve(0),
    stdout: stream(),
    stderr: stream(),
    dispose: jest.fn(async () => {}),
  }))
  const w = new Workflows(
    {
      workspace,
      shell: { execute, spawn },
      network: { get: async () => resp({ packageName: app }) },
    } as never,
    (s) => (s === "chat" ? android : undefined),
    () => boot,
  )
  return { w, spawn, execute, workspace }
}
test.each(["apk", "bundle"] as const)(
  "native freeDebug %s route builds exact flavor and deploys selected output only",
  async (delivery) => {
    const x = nativeFixture(delivery)
    await x.w.configure("chat", {
      root,
      directory: ".",
      target: ":app",
      scheme: "",
      appId: app,
      variant: "freeDebug",
      delivery,
    })
    x.w.start("chat")
    await x.w.wait("chat")
    expect(x.w.snapshot("chat")).toMatchObject({ state: "verified" })
    expect(x.spawn).toHaveBeenCalledWith(
      root + "/gradlew",
      [
        "--console=plain",
        "--no-daemon",
        ":app:" + (delivery === "apk" ? "assembleFreeDebug" : "bundleFreeDebug"),
      ],
      expect.anything(),
    )
    if (delivery === "apk")
      expect(x.execute).toHaveBeenCalledWith(
        "adb",
        expect.objectContaining({
          args: [
            "-s",
            android.id,
            "install",
            "-r",
            root + "/app/build/outputs/apk/free/debug/free-x86.apk",
          ],
        }),
      )
    else {
      expect(x.spawn).toHaveBeenCalledWith(
        "bundletool",
        expect.arrayContaining(["build-apks", "--connected-device", "--device-id=" + android.id]),
        expect.anything(),
      )
      expect(x.spawn).toHaveBeenCalledWith(
        "bundletool",
        expect.arrayContaining(["install-apks", "--device-id=" + android.id]),
        expect.anything(),
      )
    }
  },
)

test("failed Flutter disposal retains the exact run until explicit stop recovery", async () => {
  const x = flutterFixture()
  await x.f.configure("chat", root, "lib/main.dart", "")
  await x.f.start("chat")
  x.child.dispose.mockRejectedValueOnce(Error("stop receipt lost"))
  await expect(x.f.stop("chat")).rejects.toThrow("stop unconfirmed")
  expect(x.f.status("chat")).toMatchObject({ phase: "failed", ownsProcess: true })
  await expect(x.f.releaseAsync("chat")).rejects.toThrow("Stop")
  await x.f.stop("chat")
  expect(x.f.status("chat")).toMatchObject({ phase: "stopped", ownsProcess: false })
})
