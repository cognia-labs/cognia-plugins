import { MobileRuntime, parseAndroid, parseIos } from "./runtime"
import type { PluginContext } from "@cognia/plugin-sdk"
const d = { platform: "android" as const, id: "emulator-5554", name: "test", port: 3201 as const }
const uuid = "12345678-1234-1234-1234-123456789abc"
function fixture() {
  const shell = {
    execute: jest.fn(async (program: string, options?: { args: string[] }) => ({
      success: true,
      code: 0,
      stderr: "",
      stdout: options?.args.includes("/proc/sys/kernel/random/boot_id")
        ? uuid
        : program === "adb"
          ? "List of devices attached\nemulator-5554\tdevice\nphysical\tdevice"
          : program === "xcrun"
            ? JSON.stringify({
                devices: {
                  r: [{ udid: uuid, state: "Booted", isAvailable: true, name: "iPhone" }],
                },
              })
            : JSON.stringify({ nodes: [] }),
    })),
  }
  const network = {
    get: jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      data: url.endsWith("/health") ? { status: "ok" } : { root: {} },
    })),
    post: jest.fn(async () => ({ ok: true, status: 200, data: { ok: true } })),
  }
  const browser = { openPane: jest.fn(() => true) }
  return {
    m: new MobileRuntime({ shell, network, browser } as unknown as Pick<
      PluginContext,
      "shell" | "network" | "browser"
    >),
    shell,
    network,
    browser,
  }
}
test("lists only booted virtual devices", () => {
  expect(
    parseAndroid(
      "List of devices attached\nphysical\tdevice\nemulator-5554\toffline\nemulator-5556\tdevice",
    ),
  ).toEqual([{ platform: "android", id: "emulator-5556", name: "emulator-5556" }])
  expect(
    parseIos(
      JSON.stringify({ devices: { r: [{ udid: uuid, state: "Shutdown", isAvailable: true }] } }),
    ),
  ).toEqual([])
})
test("binds exact session, refuses other chats, opens matching preview", async () => {
  const { m, network, browser } = fixture()
  await m.bind("a", d)
  await expect(m.bind("b", d)).rejects.toThrow("already bound")
  await expect(m.act("b", { kind: "tap", x: 0.5, y: 0.5 })).rejects.toThrow("Bind")
  expect(network.post).not.toHaveBeenCalled()
  await expect(m.act("a", { kind: "tap", x: 0.5, y: 0.5 })).resolves.toEqual({
    device: d,
    dispatched: true,
    verified: false,
  })
  expect(network.post).toHaveBeenCalledWith(
    "http://127.0.0.1:3201/helper/emulator-5554/action",
    { action: "tap", x: 0.5, y: 0.5 },
    { timeout: 45000 },
  )
  await m.preview("a")
  expect(browser.openPane).toHaveBeenCalledWith("http://127.0.0.1:3201", {
    backend: "embedded",
    chatSessionId: "a",
  })
  m.release("a")
  await expect(m.bind("b", d)).resolves.toEqual(d)
})
test("never dispatches invalid input, stale device or retries failed actions", async () => {
  const { m, network, shell } = fixture()
  await m.bind("a", d)
  await expect(m.act("a", { kind: "tap", x: 2, y: 0 })).rejects.toThrow("coordinates")
  await expect(m.act("a", { kind: "type", text: "a\n" })).rejects.toThrow("ASCII")
  expect(network.post).not.toHaveBeenCalled()
  network.post.mockResolvedValueOnce({ ok: false, status: 500, data: { ok: false } })
  await expect(m.act("a", { kind: "tap", x: 0, y: 0 })).rejects.toThrow("not confirmed")
  expect(network.post).toHaveBeenCalledTimes(1)
  shell.execute.mockResolvedValueOnce({
    success: true,
    code: 0,
    stderr: "",
    stdout: "List of devices attached\nemulator-5556\tdevice",
  })
  await expect(m.act("a", { kind: "tap", x: 0, y: 0 })).rejects.toThrow("no longer running")
  expect(network.post).toHaveBeenCalledTimes(1)
})
test("iOS targets exact UDID and loopback URL, then cleans up", async () => {
  const { m, shell } = fixture()
  await m.bind("a", { platform: "ios", id: uuid, name: "iPhone", port: 3200 })
  await m.act("a", { kind: "tap", x: 0.1, y: 0.2 })
  expect(shell.execute).toHaveBeenLastCalledWith("serve-sim", {
    args: ["tap", "0.1", "0.2", "-d", uuid, "--url", "http://127.0.0.1:3200"],
    timeout: 45000,
    env: { SERVE_SIM_CONTROL: "0" },
  })
  m.dispose()
  await expect(m.observe("a")).rejects.toThrow("inactive")
})

test("cancellation after device discovery prevents dispatch", async () => {
  const { m, network, shell } = fixture()
  await m.bind("a", d)
  const abort = new AbortController()
  shell.execute.mockImplementationOnce(async () => {
    abort.abort()
    return {
      success: true,
      code: 0,
      stderr: "",
      stdout: "List of devices attached\nemulator-5554\tdevice",
    }
  })
  await expect(m.act("a", { kind: "tap", x: 0, y: 0 }, abort.signal)).rejects.toThrow("cancelled")
  expect(network.post).not.toHaveBeenCalled()
})

test("explicit cleanup releases only this session in reverse dependency order, leaves external device running", async () => {
  const { m, network } = fixture()
  await m.bind("a", d)
  const order: string[] = []
  jest.spyOn(m.flutter, "active").mockReturnValue(true)
  jest.spyOn(m.flutter, "stop").mockImplementation(async () => {
    order.push("flutter")
    return { processStopped: true, appStopConfirmed: false }
  })
  jest.spyOn(m.dev, "active").mockReturnValue(true)
  jest.spyOn(m.dev, "stop").mockImplementation(async () => {
    order.push("metro")
    return { reverse: { status: "removed-verified" }, stopped: true }
  })
  jest.spyOn(m.previews, "state").mockReturnValue({ port: 3201, device: d.id, ready: true })
  jest.spyOn(m.previews, "stop").mockImplementation(async () => {
    order.push("preview")
  })
  jest.spyOn(m.flutter, "releaseAsync").mockImplementation(async () => {
    order.push("flutter-workspace")
    return { released: true }
  })
  jest.spyOn(m.dev, "releaseAsync").mockImplementation(async () => {
    order.push("js-workspace")
    return { released: true }
  })
  jest.spyOn(m.flows, "releaseAsync").mockImplementation(async () => {
    order.push("native-workspace")
    return { released: true }
  })
  const stopAvd = jest.spyOn(m.avds, "stop")
  const result = await m.cleanup("a")
  expect(result).toMatchObject({ complete: true, released: true })
  expect(order).toEqual([
    "flutter",
    "metro",
    "preview",
    "flutter-workspace",
    "js-workspace",
    "native-workspace",
  ])
  expect(stopAvd).not.toHaveBeenCalled()
  expect(network.post).not.toHaveBeenCalled()
  expect(m.status("a")).toBeUndefined()
  expect(m.bindingGeneration("a")).toBeUndefined()
})
test("failed process disposal blocks new actions, preserves old binding and allows explicit cleanup recovery", async () => {
  const { m } = fixture()
  await m.bind("a", d)
  const epoch = m.bindingGeneration("a")
  const state = jest
    .spyOn(m.previews, "state")
    .mockReturnValue({ port: 3201, device: d.id, ready: true })
  const stop = jest
    .spyOn(m.previews, "stop")
    .mockRejectedValueOnce(Error("lost process receipt"))
    .mockImplementation(async () => {
      state.mockReturnValue(null)
    })
  const release = jest.spyOn(m.flows, "releaseAsync")
  expect(await m.cleanup("a")).toMatchObject({
    complete: false,
    released: false,
    steps: [{ resource: "owned-preview", status: "unverified" }],
  })
  expect(m.bindingGeneration("a")).toBe(epoch)
  expect(release).not.toHaveBeenCalled()
  await expect(m.act("a", { kind: "tap", x: 0, y: 0 })).rejects.toThrow("cleanup")
  expect(await m.cleanup("a")).toMatchObject({ complete: true, released: true })
  expect(stop).toHaveBeenCalledTimes(2)
})
test("unknown snapshot restore receipt invalidates binding and exact QA epoch rather than permitting next device action", async () => {
  const { m } = fixture()
  await m.bind("a", d)
  const epoch = m.bindingGeneration("a")
  jest
    .spyOn(m.snapshots, "mutate")
    .mockImplementation(async (_s, _b, _epoch, _op, _tag, _verify, onDispatch) => {
      onDispatch?.()
      throw Error("ack lost")
    })
  await expect(m.mutateSnapshot("a", "load", "owned")).rejects.toThrow("binding invalidated")
  expect(m.status("a")).toBeUndefined()
  expect(m.bindingGeneration("a")).toBeUndefined()
  await expect(m.observe("a")).rejects.toThrow("Bind")
  await m.bind("a", d)
  expect(m.bindingGeneration("a")).not.toBe(epoch)
})

test("fixed Android key is exact-device, never arbitrary, and result remains unverified", async () => {
  const { m, shell } = fixture()
  await m.bind("a", d)
  await expect(m.androidKey("a", "enter")).resolves.toEqual({
    device: d.id,
    key: "enter",
    dispatched: true,
    verified: false,
  })
  expect(shell.execute).toHaveBeenLastCalledWith(
    "adb",
    expect.objectContaining({ args: ["-s", d.id, "shell", "input", "keyevent", "KEYCODE_ENTER"] }),
  )
  await expect(m.androidKey("a", "--arbitrary")).rejects.toThrow("Unsupported")
})
test("installed iOS runtime inventory is read-only and explicitly not readiness", async () => {
  const { m, shell } = fixture()
  shell.execute.mockResolvedValueOnce({
    success: true,
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      runtimes: [
        {
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
          name: "iOS 27.0",
          version: "27.0",
          isAvailable: true,
        },
      ],
    }),
  })
  const r = await m.virtualDeviceInventory("ios")
  expect(r).toMatchObject({ platform: "ios", runtimes: [{ name: "iOS 27.0", isAvailable: true }] })
  expect(shell.execute).toHaveBeenCalledWith(
    "xcrun",
    expect.objectContaining({ args: ["simctl", "list", "runtimes", "available", "--json"] }),
  )
})

test("an unconfirmed owned preview may not open even if something answers its health endpoint", async () => {
  const { m, browser } = fixture()
  await m.bind("chat", d)
  jest.spyOn(m.previews, "state").mockReturnValue({ port: 3201, device: d.id, ready: false, error: "Owned preview stop unconfirmed" })
  await expect(m.preview("chat")).rejects.toThrow("stop unconfirmed")
  expect(browser.openPane).not.toHaveBeenCalled()
})
