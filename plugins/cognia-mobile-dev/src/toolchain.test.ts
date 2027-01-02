import { probeToolchain, parseSetup, setupCommand, toolHelp } from "./toolchain"
import { createTestPluginContext } from "@cognia/plugin-sdk/testing"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import definition from "./index"
import raw from "../plugin.json"

function fixture(
  present: string[],
  options: { developer?: string; simctl?: boolean; adb?: boolean; deny?: boolean } = {},
) {
  const execute = jest.fn(async (command: string, opt: { args: string[] }) => {
    const result = (stdout: string, code = 0, stderr = "") => ({
      code,
      success: code === 0,
      stdout,
      stderr,
    })
    if (options.deny) throw Error("permission denied")
    if (command === "which") {
      const found = opt.args.filter((v) => present.includes(v))
      return result(
        found.map((v) => "/opt/tools/" + v).join("\n"),
        found.length === opt.args.length ? 0 : 1,
      )
    }
    if (command === "xcode-select" && opt.args.join(" ") === "-p")
      return options.developer ? result(options.developer) : result("", 1)
    if (command === "xcrun" && opt.args.join(" ") === "--find simctl")
      return options.simctl
        ? result("/Applications/Xcode.app/Contents/Developer/usr/bin/simctl")
        : result("", 1)
    if (command === "adb" && opt.args.join(" ") === "version")
      return options.adb ? result("Android Debug Bridge version 1.0.41") : result("unexpected")
    throw Error("Unexpected command: " + command)
  })
  return { host: { shell: { execute } } as never, execute }
}

test("manifest uses public pre-install configuration and native configTest without unrelated hard binary requirements", () => {
  expect(validatePluginManifest(raw).valid).toBe(true)
  expect(raw.requires.binaries).toEqual([])
  expect(raw.capabilities).toEqual(expect.arrayContaining(["configuration", "commands"]))
  expect(raw.configSchema.properties.setupPlatform.enum).toEqual(["ios", "android"])
  expect(raw.configTest.command).toBe(setupCommand)
  expect(raw.commands.map((c) => c.id)).toContain(setupCommand)
  expect(raw.defaultConfig).toEqual({ setupPlatform: "ios", setupFeature: "device" })
})

test("iOS attachment detects only actual iOS candidates; pod and unrelated JS/Flutter tools do not gate", async () => {
  const f = fixture(["xcrun"])
  const r = await probeToolchain(f.host, "ios")
  expect(r.selectedPathReady).toBe(true)
  expect(r.selectedChecksReady).toBe(false)
  expect(r.sdk).toBeNull()
  expect(r.tools.find((x) => x.name === "pod")).toMatchObject({
    required: false,
    status: "missing",
  })
  expect(f.execute).toHaveBeenCalledTimes(1)
  expect(f.execute.mock.calls[0][1].args).not.toContain("adb")
  expect(f.execute.mock.calls[0][1].args).not.toContain("serve-avd")
})

test("Android preview requires serve-avd, not optional AVD creation, AAB, SDK Java or iOS tools", async () => {
  const f = fixture(["adb"], { adb: true })
  const r = await probeToolchain(f.host, "android", "preview", true)
  expect(r.missing).toEqual(["serve-avd", "lsof"])
  expect(r.sdk).toMatchObject({ kind: "adb", status: "found" })
  expect(r.selectedChecksReady).toBe(false)
  expect(r.tools.find((x) => x.name === "bundletool")).toMatchObject({
    required: false,
    status: "missing",
  })
  expect(f.execute.mock.calls.map(([cmd]) => cmd)).toEqual(["which", "adb"])
  expect(f.execute.mock.calls[0][1].args).not.toContain("xcrun")
})

test.each([
  ["javascript", "node"],
  ["flutter", "flutter"],
  ["native", "apkanalyzer"],
] as const)(
  "selected %s profile requires only its applicable tools, including %s",
  async (feature, name) => {
    const f = fixture(["adb"])
    const r = await probeToolchain(f.host, "android", feature)
    expect(r.missing).toContain(name)
    expect(r.missing).not.toContain("bundletool")
    expect(r.missing).not.toContain("serve-avd")
  },
)
test("CocoaPods remains optional even for native iOS projects; project evidence owns pods/SPM selection", async () => {
  const f = fixture(["xcrun", "xcodebuild", "plutil"], {
    developer: "/Applications/Xcode.app/Contents/Developer",
    simctl: true,
  })
  const r = await probeToolchain(f.host, "ios", "native", true)
  expect(r.selectedChecksReady).toBe(true)
  expect(r.missing).toEqual([])
  expect(r.tools.find((x) => x.name === "pod")).toMatchObject({
    required: false,
    status: "missing",
  })
  expect(f.execute.mock.calls.map(([cmd]) => cmd)).toEqual(["which", "xcode-select", "xcrun"])
})

test("xcrun PATH stub with CLT only does not masquerade as full Xcode or execute the install-triggering stub", async () => {
  const f = fixture(["xcrun"], { developer: "/Library/Developer/CommandLineTools" })
  const r = await probeToolchain(f.host, "ios", "device", true)
  expect(r.selectedPathReady).toBe(true)
  expect(r.selectedChecksReady).toBe(false)
  expect(r.sdk?.status).toBe("unverified")
  expect(r.unverified).toEqual(["simctl"])
  expect(f.execute.mock.calls.map(([cmd]) => cmd)).toEqual(["which", "xcode-select"])
})
test("permission failure yields unknown, not falsely missing or ready; cancellation blocks dispatch", async () => {
  const f = fixture(["adb"], { deny: true })
  const r = await probeToolchain(f.host, "android", "device", true)
  expect(r.missing).toEqual([])
  expect(r.unverified).toEqual(["adb"])
  expect(r.selectedChecksReady).toBe(false)
  expect(f.execute).toHaveBeenCalledTimes(1)
  const ac = new AbortController()
  ac.abort()
  await expect(probeToolchain(f.host, "android", "device", true, ac.signal)).rejects.toThrow(
    "cancelled",
  )
  expect(f.execute).toHaveBeenCalledTimes(1)
})
test("documentation lookup is exact, platform-bound, not an arbitrary URL opener", () => {
  expect(toolHelp("ios", "serve-sim")).toBe("https://github.com/EvanBacon/serve-sim")
  expect(toolHelp("android", "serve-avd")).toBe("https://github.com/hsandhu/serve-avd")
  expect(() => toolHelp("ios", "serve-avd")).toThrow()
  expect(() => toolHelp("android", "https://example.com")).toThrow()
  expect(() => parseSetup({ setupPlatform: "evil" })).toThrow()
  expect(() => parseSetup({ setupFeature: "install" })).toThrow()
})

test("real activation hook executes native settings configCandidate, acknowledges failed checks and never persists candidate", async () => {
  const f = fixture(["adb"], { adb: true })
  const saved = { setupPlatform: "ios", setupFeature: "device" }
  const update = jest.fn()
  const spawn = jest.fn()
  const { ctx, dispose } = createTestPluginContext({
    pluginId: raw.id,
    overrides: {
      shell: { execute: f.execute, spawn },
      configuration: { getAll: () => saved, update },
    },
  })
  try {
    const hooks = await definition.activate(ctx)
    expect(hooks?.onCommand).toBeDefined()
    const passed = await hooks!.onCommand!(setupCommand, [], {
      configCandidate: { setupPlatform: "android", setupFeature: "device" },
    })
    expect(passed).toMatchObject({
      handled: true,
      payload: { ok: true, report: { platform: "android", selectedChecksReady: true } },
    })
    const failed = await hooks!.onCommand!(setupCommand, [], {
      configCandidate: { setupPlatform: "android", setupFeature: "preview" },
    })
    expect(failed).toMatchObject({
      handled: true,
      payload: { ok: false, report: { missing: ["serve-avd", "lsof"] } },
    })
    expect(await hooks!.onCommand!("other", [])).toBe(false)
    expect(saved).toEqual({ setupPlatform: "ios", setupFeature: "device" })
    expect(update).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(f.execute.mock.calls.map(([cmd]) => cmd)).toEqual(["which", "adb", "which", "adb"])
  } finally {
    await dispose()
  }
})
