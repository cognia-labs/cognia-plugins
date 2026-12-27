import { workflowSchedulerFixture } from "./workflow-test-fixture"
import { fireEvent, render, screen, waitFor, within, cleanup } from "@testing-library/react"
import { createTestPluginContext } from "@cognia/plugin-sdk/testing"
import definition, { MobilePanel } from "./index"
import raw from "../plugin.json"
import { registerPluginI18n, unregisterPluginI18n } from "@cognia/plugin-sdk/api/i18n"
beforeEach(() =>
  registerPluginI18n({
    pluginId: raw.id,
    messages: {
      en: Object.fromEntries(
        Object.entries(raw.i18n.locales.en).map(([k, v]) => ["plugin." + raw.id + "." + k, v]),
      ),
    },
  }),
)
afterEach(() => {
  cleanup()
  unregisterPluginI18n(raw.id)
})
async function choose(label: string, option: string | RegExp) {
  const trigger = screen.getByRole("combobox", { name: label })
  await waitFor(() => expect(trigger).toBeEnabled())
  fireEvent.keyDown(trigger, { key: "Enter" })
  const list = await screen.findByRole("listbox")
  fireEvent.keyDown(within(list).getByRole("option", { name: option }), { key: "Enter" })
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: label })).toHaveAttribute("aria-expanded", "false"),
  )
}
function uiFixture() {
  const id = "11111111-2222-3333-4444-555555555555"
  const execute = jest.fn(async (p: string, o: { args: string[] }) => ({
    success: true,
    code: 0,
    stderr: "",
    stdout:
      p === "realpath"
        ? o.args[0]
        : p === "stat"
          ? "1:20"
          : p === "emulator"
            ? "Pixel_Test"
            : p === "adb"
              ? o.args[0] === "devices"
                ? "emulator-5554\tdevice\n"
                : id
              : "",
  }))
  const spawn = jest.fn(),
    acquire = jest.fn(async (v: { path: string }) => ({
      root: v.path,
      origin: "local-path",
      ephemeral: false,
    })),
    release = jest.fn(async () => true)
  const read = jest.fn(async () =>
    JSON.stringify({ name: "A", dependencies: { "react-native": "0.81.0" } }),
  )
  const get = jest.fn(async (url: string) => ({
    ok: true,
    status: 200,
    data: url.endsWith("/screenshot.png")
      ? new Uint8Array([255, 216, 255, 0, 1, 255, 217]).buffer
      : url.endsWith("/config")
        ? { width: 1080, height: 2400, rotation: 0 }
        : {
            rotation: 0,
            root: {
              class: "android.widget.FrameLayout",
              children: [
                {
                  class: "android.widget.Button",
                  text: "Submit",
                  bounds: { left: 0, top: 0, right: 100, bottom: 100 },
                },
              ],
            },
          },
  }))
  const { ctx, dispose } = createTestPluginContext({
    pluginId: raw.id,
    overrides: {
      shell: { execute, spawn },
      network: { get },
      workspace: { getActiveRoot: () => "/opened/primary", acquire, release, read },
    },
  })
  return { ctx, dispose, spawn, acquire, get }
}
async function bind() {
  fireEvent.click(screen.getByRole("button", { name: "Refresh running devices" }))
  await choose("Device", /5554/)
  fireEvent.click(screen.getByRole("button", { name: "Bind this chat" }))
}
test("actual exported panel: discover -> bind without preview -> choose explicit checkout and confirm; never runs a project on mount", async () => {
  const f = uiFixture()
  try {
    await definition.activate(f.ctx)
    render(<MobilePanel {...({ resource: { kind: "session", sessionId: "chat-a" } } as never)} />)
    await choose("Platform", "Android Emulator")
    await bind()
    const worktree = await screen.findByLabelText("Opened worktree (absolute path)")
    fireEvent.change(worktree, { target: { value: "/opened/secondary" } })
    fireEvent.change(screen.getByLabelText("Exact application / bundle ID"), {
      target: { value: "dev.cognia.demo" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Confirm this project and device" }))
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Build, install & launch" })).toBeEnabled(),
    )
    expect(f.acquire).toHaveBeenCalledWith({ kind: "local-path", path: "/opened/secondary" })
    expect(f.spawn).not.toHaveBeenCalled()
    expect(f.get).not.toHaveBeenCalled()
    expect(screen.getByText("Bound")).toHaveAttribute("data-slot", "badge")
    expect(screen.getByLabelText("Mobile devices")).toHaveAttribute("data-slot", "scroll-area")
    expect(worktree).toHaveAttribute("data-slot", "input")
  } finally {
    await f.dispose()
  }
})
test("v0.3 exported panel exposes real AVD discovery, package detection, exact semantic QA, PluginImage", async () => {
  const f = uiFixture()
  try {
    await definition.activate(f.ctx)
    render(<MobilePanel {...({ resource: { kind: "session", sessionId: "chat-new" } } as never)} />)
    await choose("Platform", "Android Emulator")
    fireEvent.click(screen.getByRole("button", { name: "Android virtual devices" }))
    fireEvent.click(screen.getByRole("button", { name: "List installed AVDs" }))
    await choose("Choose an AVD", "Pixel_Test")
    await bind()
    const metro = await screen.findByRole("button", { name: "Expo / React Native · Metro" })
    fireEvent.click(metro)
    fireEvent.change(screen.getByLabelText("Opened JavaScript application package directory"), {
      target: { value: "/opened/mobile" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Detect framework and confirm package" }))
    await screen.findByRole("button", { name: "Start local Metro (10 min)" })
    expect(f.acquire).toHaveBeenCalledWith({ kind: "local-path", path: "/opened/mobile" })
    const qa = screen.getByRole("button", { name: "Semantic QA" })
    expect(qa).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(qa)
    expect(qa).toHaveAttribute("aria-expanded", "true")
    fireEvent.change(screen.getByLabelText("Expected label or ID"), { target: { value: "Submit" } })
    fireEvent.click(screen.getByRole("button", { name: "Find matches" }))
    await screen.findByText(/"count": 1/)
    fireEvent.click(screen.getByRole("button", { name: "Capture device screen" }))
    const image = await screen.findByRole("img", { name: "Capture device screen" })
    expect(image).toHaveAttribute("data-slot", "plugin-image")
    expect(image.getAttribute("src")).toMatch(/^data:image\/jpeg;base64,/)
    expect(f.get).toHaveBeenCalledWith(
      expect.stringContaining("/helper/emulator-5554/ax"),
      expect.anything(),
    )
    expect(f.spawn).not.toHaveBeenCalled()
  } finally {
    await f.dispose()
  }
})
test("English and Simplified Chinese have identical plugin UI translation keys", () =>
  expect(Object.keys(raw.i18n.locales["zh-CN"]).sort()).toEqual(
    Object.keys(raw.i18n.locales.en).sort(),
  ))
test("v0.4 exported UI confirms Flutter package, saves/runs exact QA scenario, and applies typed device condition", async () => {
  const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    records = new Map<string, unknown>()
  const execute = jest.fn(async (p: string, o: { args: string[] }) => ({
    success: true,
    code: 0,
    stderr: "",
    stdout:
      p === "realpath"
        ? o.args[0]
        : p === "stat"
          ? "1:30"
          : p === "adb"
            ? o.args[0] === "devices"
              ? "emulator-5554\tdevice\n"
              : uuid
            : "",
  }))
  const acquire = jest.fn(async ({ path }: { path: string }) => ({
      root: path,
      origin: "local-path",
      ephemeral: false,
    })),
    release = jest.fn(async () => true)
  const read = jest.fn(async (_h: unknown, path: string) =>
    path === "pubspec.yaml" ? "name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n" : null,
  )
  const spawn = jest.fn()
  const get = jest.fn(async (url: string) => ({
    ok: true,
    status: 200,
    data: url.endsWith("/config")
      ? { width: 1080, height: 2400, rotation: 0 }
      : {
          rotation: 0,
          root: {
            class: "android.widget.FrameLayout",
            children: [
              {
                class: "android.widget.Button",
                text: "Submit",
                bounds: { left: 0, top: 0, right: 100, bottom: 100 },
              },
            ],
          },
        },
  }))
  const post = jest.fn(async () => ({
    ok: true,
    status: 200,
    data: { ok: true, result: { applied: true } },
  }))
  const scheduler = workflowSchedulerFixture()
  const { ctx, dispose } = createTestPluginContext({
    pluginId: raw.id,
    overrides: {
      shell: { execute, spawn },
      network: { get, post },
      workspace: { getActiveRoot: () => "/opened/mobile", acquire, release, read },
      workflow: scheduler.workflow,
      storage: {
        get: async (k: string) => records.get(k),
        set: async (k: string, v: unknown) => {
          records.set(k, v)
        },
      },
    },
  })
  try {
    await definition.activate(ctx)
    render(<MobilePanel {...({ resource: { kind: "session", sessionId: "chat-v04" } } as never)} />)
    await choose("Platform", "Android Emulator")
    fireEvent.click(screen.getByRole("button", { name: "Refresh running devices" }))
    await choose("Device", /5554/)
    fireEvent.click(screen.getByRole("button", { name: "Bind this chat" }))
    const flutter = await screen.findByRole("button", { name: "Flutter development" })
    fireEvent.click(flutter)
    fireEvent.change(screen.getByLabelText("Flutter application directory"), {
      target: { value: "/opened/flutter" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Confirm Flutter app" }))
    await screen.findByRole("button", { name: "Run Flutter on bound device" })
    expect(acquire).toHaveBeenCalledWith({ kind: "local-path", path: "/opened/flutter" })
    fireEvent.click(screen.getByRole("button", { name: "QA scenario runner" }))
    fireEvent.change(screen.getByLabelText("Scenario name"), { target: { value: "Check submit" } })
    fireEvent.change(screen.getByLabelText("Expected label or ID"), { target: { value: "Submit" } })
    fireEvent.click(screen.getByRole("button", { name: "Save scenario" }))
    const runButton = await screen.findByRole("button", { name: "Run saved scenario in Workflow" })
    await waitFor(() => expect(runButton).toBeEnabled())
    fireEvent.click(runButton)
    await screen.findByRole("button", { name: "Forget report and images" })
    expect(screen.getByText("passed", { exact: true })).toBeInTheDocument()
    expect(scheduler.runs).toHaveLength(1)
    expect(scheduler.events.filter((e) => e.event === "complete")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "Device environment" }))
    await choose("Orientation", "landscape_left")
    fireEvent.click(screen.getByRole("button", { name: "Apply to bound device" }))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        expect.stringContaining("/helper/emulator-5554/action"),
        { action: "rotate", orientation: "landscape_left" },
        expect.anything(),
      ),
    )
    expect(spawn).not.toHaveBeenCalled()
  } finally {
    await dispose()
  }
})

test("native installer preference sets initial platform, first use only reads PATH, and official help/recheck use exact selected tools", async () => {
  const execute = jest.fn(async (command: string, input: { args: string[] }) => ({
    success: command === "adb",
    code: command === "adb" ? 0 : 1,
    stderr: "",
    stdout:
      command === "which"
        ? "/sdk/platform-tools/adb\n"
        : command === "adb" && input.args[0] === "version"
          ? "Android Debug Bridge version 1.0.41"
          : "",
  }))
  const openExternalUrl = jest.fn(async () => true)
  const spawn = jest.fn()
  const get = jest.fn()
  const { ctx, dispose } = createTestPluginContext({
    pluginId: raw.id,
    overrides: {
      configuration: { getAll: () => ({ setupPlatform: "android", setupFeature: "preview" }) },
      shell: { execute, spawn },
      network: { get },
      ui: { openExternalUrl },
    },
  })
  try {
    await definition.activate(ctx)
    expect(execute).not.toHaveBeenCalled()
    render(
      <MobilePanel {...({ resource: { kind: "session", sessionId: "setup-chat" } } as never)} />,
    )
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
    expect(execute.mock.calls[0][0]).toBe("which")
    expect(execute.mock.calls[0][1].args).toContain("serve-avd")
    expect(execute.mock.calls[0][1].args).not.toContain("serve-sim")
    fireEvent.click(screen.getByRole("button", { name: "Toolchain setup & guidance" }))
    const doc = await screen.findByRole("button", { name: "Official install guide serve-avd" })
    fireEvent.click(doc)
    await waitFor(() =>
      expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/hsandhu/serve-avd"),
    )
    fireEvent.click(screen.getByRole("button", { name: "Recheck selected toolchain" }))
    await waitFor(() =>
      expect(
        execute.mock.calls.some(([cmd, arg]) => cmd === "adb" && arg.args[0] === "version"),
      ).toBe(true),
    )
    expect(spawn).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  } finally {
    await dispose()
  }
})

test("actual Mobile Dev exposes archive and recovery tools even without a device binding", async () => {
  const f = uiFixture()
  try {
    await definition.activate(f.ctx)
    render(
      <MobilePanel {...({ resource: { kind: "session", sessionId: "archive-chat" } } as never)} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "QA report archive & export" }))
    expect(
      screen.getByRole("button", { name: "Save this report locally with evidence" }),
    ).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Recover / release owned resources" }))
    expect(screen.getByRole("button", { name: "Release and stop owned resources" })).toBeEnabled()
    expect(f.spawn).not.toHaveBeenCalled()
  } finally {
    await f.dispose()
  }
})
