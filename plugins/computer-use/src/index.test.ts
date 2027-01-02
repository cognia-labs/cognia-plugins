/**
 * Tests for the Computer Use plugin's thin adapter over the canonical
 * app-session automation client.
 */

import manifestJson from "../plugin.json"
import definition, { describeComputerUse, OCR_TOOL_TIMEOUT_MS } from "./index"
import type { ActionRequest, PluginToolRegistration } from "@cognia/plugin-sdk"

type PluginTool = PluginToolRegistration

const LOCALES = manifestJson.i18n.locales as Record<string, Record<string, string>>

/** `ctx.i18n.t` stand-in over the shipped bundle, `{param}` interpolation. */
function translator(locale: "en" | "zh-CN") {
  return (key: string, params?: Record<string, string | number>) =>
    (LOCALES[locale][key] ?? key).replace(/\{(\w+)\}/g, (m, name: string) =>
      params?.[name] !== undefined ? String(params[name]) : m
    )
}

const mockedAutomation = {
  capabilities: jest.fn(),
  getAppState: jest.fn(),
  listApps: jest.fn(),
  queryElements: jest.fn(),
  expandElement: jest.fn(),
  performAction: jest.fn(),
  zoom: jest.fn(),
  findText: jest.fn(),
  clickText: jest.fn(),
}

interface MockAgentContext {
  pluginId: string
  logger: { info: jest.Mock; warn: jest.Mock }
  automation: typeof mockedAutomation
  i18n: { t: (key: string, params?: Record<string, string | number>) => string }
  agent: {
    registerTool: jest.Mock<void, [PluginTool]>
    context: { registerProvider: jest.Mock }
  }
}

function buildContext(locale: "en" | "zh-CN" = "en"): MockAgentContext {
  return {
    pluginId: "cognia-computer-use",
    logger: { info: jest.fn(), warn: jest.fn() },
    automation: mockedAutomation,
    i18n: { t: translator(locale) },
    agent: {
      registerTool: jest.fn(),
      context: { registerProvider: jest.fn() },
    },
  }
}

async function getTool(name: string): Promise<PluginTool> {
  const context = buildContext()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await definition.activate(context as any)
  const tool = context
    .agent!.registerTool.mock.calls.map((call) => call[0])
    .find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`tool not registered: ${name}`)
  return tool
}

afterEach(() => {
  jest.clearAllMocks()
})

/**
 * A revision shaped like the real `UiStateRevision`. The screenshot bytes are a
 * stand-in — what matters is that they travel as an image block rather than
 * being stringified into the JSON half.
 */
function buildRevision(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    sessionId: "automation-session",
    lineageId: "lineage",
    revision: 7,
    turnToken: "turn-token",
    app: { bundleId: "com.apple.TextEdit", path: null, displayName: "TextEdit", processId: 1 },
    surface: {
      window_id: null,
      logical_bounds: { x: 0, y: 0, width: 800, height: 600 },
      pixel_width: 1600,
      pixel_height: 1200,
      scale_factor: 2,
      coordinate_space: "screenshotPixels",
    },
    screenshot: {
      bytes: "QUJD",
      width: 1600,
      height: 1200,
      capturedAt: 1,
      format: "png",
    },
    projection: "model",
    tree: { nodes: [] },
    diff: null,
    truncation: [],
    instructionPack: null,
    capturedAt: 1,
    ...overrides,
  }
}

describe("computer-use plugin activate()", () => {
  it("ships its /cu strings in plugin.json's i18n bundle (both locales)", () => {
    const manifest = definition.manifest as {
      i18n?: { locales?: Record<string, Record<string, string>> }
    }
    expect(manifest.i18n?.locales).toBe(manifestJson.i18n.locales)
    expect(manifest.i18n?.locales?.en?.["slash.cu.description"]).toBeDefined()
    expect(Object.keys(LOCALES["zh-CN"]).sort()).toEqual(Object.keys(LOCALES.en).sort())
    // The TS overlay keeps the declarative contributions plugin.json cannot hold.
    expect(definition.manifest.subagents?.map((s) => s.id)).toEqual([
      "screen-watcher",
      "gui-driver",
    ])
  })

  it("retains per-turn remote tools when the local backend has no app sessions", async () => {
    mockedAutomation.capabilities.mockResolvedValue({ operations: { appSessions: false } })
    const context = buildContext()
    await definition.activate(context as never)
    const names = context.agent!.registerTool.mock.calls.map((call) => call[0].name)
    expect(names).toContain("get_app_state")
    expect(names).toContain("perform_action")
    expect(names).toContain("wait")
  })

  it("registers only the canonical app-session tools", async () => {
    const context = buildContext()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await definition.activate(context as any)

    const tools = context.agent!.registerTool.mock.calls.map((call) => call[0])
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "click_text",
      "expand_element",
      "find_text",
      "get_app_state",
      "list_apps",
      "perform_action",
      "query_elements",
      "wait",
      "zoom",
    ])
    for (const tool of tools) {
      // Ownership is assigned by the host from the activated context.
      expect(tool.pluginId).toBeUndefined()
      expect(tool.definition.parametersSchema).toBeDefined()
      // `wait` drives nothing and reveals nothing; prompting for a sleep would
      // train the operator to click through prompts.
      expect(tool.definition.requiresApproval).toBe(tool.name !== "wait")
    }
  })

  it("registers guidance for the app-session state/action loop", async () => {
    const context = buildContext()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await definition.activate(context as any)

    const providers = context.agent!.context.registerProvider.mock.calls.map((call) => call[0])
    expect(providers).toHaveLength(1)
    const text = providers[0].provide()
    expect(text).toMatch(/get_app_state/)
    expect(text).toMatch(/perform_action/)
    expect(text).toMatch(/browser_\*/)
  })

  it("gives the OCR fallbacks a longer budget than the default", async () => {
    const context = buildContext()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await definition.activate(context as any)
    const tools = context.agent.registerTool.mock.calls.map((call) => call[0])
    const budget = (name: string) => tools.find((t) => t.name === name)?.definition.timeoutMs
    expect(budget("find_text")).toBe(OCR_TOOL_TIMEOUT_MS)
    expect(budget("click_text")).toBe(OCR_TOOL_TIMEOUT_MS)
    expect(budget("wait")).toBeUndefined()
  })

  it("routes all tool calls directly to the canonical client", async () => {
    const state = { sessionId: "automation-session", lineageId: "lineage", revision: 7 }
    mockedAutomation.getAppState.mockResolvedValue(buildRevision())
    const locator = { kind: "bundleId" as const, bundleId: "com.apple.TextEdit" }
    const elementLocator = { nameContains: "Document" }
    const handle = { ...state, index: 4, fingerprint: "fingerprint" }
    const request: ActionRequest = {
      turnToken: "turn-token",
      target: { kind: "element", handle },
      action: { kind: "click" },
      strategy: "semantic",
    }

    const toolContext = {
      config: {},
      sessionId: "chat-session",
      messageId: "message-1",
      sandboxRuntimeRef: "sandbox-runtime:one",
    }
    await (await getTool("list_apps")).execute({}, toolContext)
    await (
      await getTool("get_app_state")
    ).execute({ sessionId: state.sessionId, locator, options: {} }, toolContext)
    await (
      await getTool("query_elements")
    ).execute({ ...state, locator: elementLocator, limit: 40 }, toolContext)
    await (
      await getTool("expand_element")
    ).execute({ handle, continuationToken: "next", limit: 25 }, toolContext)
    await (await getTool("perform_action")).execute({ request }, toolContext)

    const origin = {
      sessionId: "chat-session",
      messageId: "message-1",
      sandboxRuntimeRef: "sandbox-runtime:one",
    }
    expect(mockedAutomation.listApps).toHaveBeenCalledWith(origin)
    expect(mockedAutomation.getAppState).toHaveBeenCalledWith(state.sessionId, locator, {}, origin)
    expect(mockedAutomation.queryElements).toHaveBeenCalledWith(state, elementLocator, 40, origin)
    expect(mockedAutomation.expandElement).toHaveBeenCalledWith(handle, "next", 25, origin)
    expect(mockedAutomation.performAction).toHaveBeenCalledWith(request, origin)
  })
})

describe("get_app_state result shape", () => {
  it("returns the screenshot as an image block, not stringified base64", async () => {
    // The regression this guards: returning the revision object directly made
    // the sidecar fall through to `toolText`, which JSON.stringify-ed the whole
    // thing — so a vision model received the PNG as a wall of base64 text and
    // could not see the screen at all.
    mockedAutomation.getAppState.mockResolvedValue(buildRevision())
    const tool = await getTool("get_app_state")
    const result = (await tool.execute(
      { sessionId: "s", locator: { kind: "bundleId", bundleId: "com.apple.TextEdit" } },
      { config: {} } as never
    )) as { content: { type: string; data?: string; mimeType?: string; text?: string }[] }

    const image = result.content.find((block) => block.type === "image")
    expect(image).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" })
  })

  it("keeps the screenshot dimensions in the JSON but drops the bytes", async () => {
    // A pixel target has to restate the frame it was measured against — that
    // restatement is the stale-frame guard — so the dimensions must survive
    // even though the bytes move into the image block.
    mockedAutomation.getAppState.mockResolvedValue(buildRevision())
    const tool = await getTool("get_app_state")
    const result = (await tool.execute(
      { sessionId: "s", locator: { kind: "bundleId", bundleId: "x" } },
      { config: {} } as never
    )) as { content: { type: string; text?: string }[] }

    const text = result.content.find((block) => block.type === "text")!.text!
    const parsed = JSON.parse(text) as {
      screenshot: { width: number; height: number; bytes?: string }
      turnToken: string
    }
    expect(parsed.screenshot.width).toBe(1600)
    expect(parsed.screenshot.height).toBe(1200)
    expect(parsed.screenshot.bytes).toBeUndefined()
    expect(text).not.toContain("QUJD")
    expect(parsed.turnToken).toBe("turn-token")
  })

  it("emits jpeg mime when the backend captured jpeg", async () => {
    mockedAutomation.getAppState.mockResolvedValue(
      buildRevision({
        screenshot: { bytes: "QQ==", width: 10, height: 10, capturedAt: 1, format: "jpeg" },
      })
    )
    const tool = await getTool("get_app_state")
    const result = (await tool.execute(
      { sessionId: "s", locator: { kind: "bundleId", bundleId: "x" } },
      { config: {} } as never
    )) as { content: { type: string; mimeType?: string }[] }
    expect(result.content.find((b) => b.type === "image")?.mimeType).toBe("image/jpeg")
  })

  it("shows the model which node the user pinned, and every pin's status", async () => {
    mockedAutomation.getAppState.mockResolvedValue(
      buildRevision({
        tree: {
          nodes: [{ parentIndex: null, element: { name: "Send" }, pinned: true }],
          totalNodes: 1,
          truncated: false,
        },
        pinnedElements: [
          { referenceId: "r1", label: "Send — Mail", status: "pinned", nodeIndex: 0 },
          { referenceId: "r2", label: "Archive — Mail", status: "notFound" },
        ],
      })
    )
    const tool = await getTool("get_app_state")
    expect(tool.definition.description).toMatch(/pinned: true/)
    const result = (await tool.execute(
      { sessionId: "s", locator: { kind: "bundleId", bundleId: "x" } },
      { config: {} } as never
    )) as { content: { type: string; text?: string }[] }
    const parsed = JSON.parse(result.content.find((block) => block.type === "text")!.text!) as {
      tree: { nodes: Array<{ pinned?: boolean }> }
      pinnedElements: Array<{ status: string }>
    }
    expect(parsed.tree.nodes[0]!.pinned).toBe(true)
    expect(parsed.pinnedElements.map((pin) => pin.status)).toEqual(["pinned", "notFound"])
  })

  it("omits the image block entirely when no frame was captured", async () => {
    mockedAutomation.getAppState.mockResolvedValue(buildRevision({ screenshot: null }))
    const tool = await getTool("get_app_state")
    const result = (await tool.execute(
      { sessionId: "s", locator: { kind: "bundleId", bundleId: "x" } },
      { config: {} } as never
    )) as { content: { type: string }[] }
    expect(result.content.every((block) => block.type === "text")).toBe(true)
    expect(result.content).toHaveLength(1)
  })
})

describe("zoom / wait / OCR fallbacks", () => {
  it("returns the zoom crop as an image and reports where it sits", async () => {
    mockedAutomation.zoom.mockResolvedValue({
      sessionId: "s",
      lineageId: "l",
      revision: 3,
      region: { x: 400, y: 300, width: 320, height: 240 },
      screenshot: {
        bytes: "WlpaWg==",
        width: 320,
        height: 240,
        capturedAt: 1,
        format: "png",
      },
    })
    const tool = await getTool("zoom")
    const result = (await tool.execute(
      {
        sessionId: "s",
        lineageId: "l",
        revision: 3,
        region: { x: 400, y: 300, width: 320, height: 240 },
      },
      { config: {} } as never
    )) as { content: { type: string; data?: string; text?: string }[] }

    expect(result.content.find((b) => b.type === "image")?.data).toBe("WlpaWg==")
    // Without the origin the model would report coordinates in crop space and
    // the click would land somewhere else entirely.
    const parsed = JSON.parse(result.content.find((b) => b.type === "text")!.text!) as {
      region: { x: number; y: number }
    }
    expect(parsed.region).toEqual({ x: 400, y: 300, width: 320, height: 240 })
  })

  // Fake timers: the point is the clamp arithmetic, and a real 10s sleep would
  // make the suite pay for it.
  async function runWait(durationMs: unknown): Promise<{ waitedMs: number }> {
    jest.useFakeTimers()
    try {
      const tool = await getTool("wait")
      const pending = tool.execute({ durationMs }, { config: {} } as never) as Promise<{
        waitedMs: number
      }>
      await jest.runAllTimersAsync()
      return await pending
    } finally {
      jest.useRealTimers()
    }
  }

  it("clamps wait to its bounds and reports what it actually waited", async () => {
    await expect(runWait(1)).resolves.toEqual({ waitedMs: 50 })
    await expect(runWait(999_999)).resolves.toEqual({ waitedMs: 10_000 })
  })

  it("treats a non-numeric wait as the minimum rather than throwing", async () => {
    await expect(runWait("soon")).resolves.toEqual({ waitedMs: 50 })
  })

  it("routes the OCR fallbacks to the guarded client", async () => {
    mockedAutomation.findText.mockResolvedValue({ ok: true, matches: [] })
    mockedAutomation.clickText.mockResolvedValue({ ok: true, clicked: {} })
    const signal = new AbortController().signal
    const toolContext = { config: {}, sessionId: "chat", messageId: "m1", signal }

    await (
      await getTool("find_text")
    ).execute({ query: "Save", state: buildRevision() }, toolContext as never)
    await (
      await getTool("click_text")
    ).execute(
      { query: "Save", occurrence: 2, button: "right", state: buildRevision() },
      toolContext as never
    )

    const origin = { sessionId: "chat", messageId: "m1", signal }
    expect(mockedAutomation.findText).toHaveBeenCalledWith(
      { query: "Save", state: buildRevision(), signal },
      origin
    )
    expect(mockedAutomation.clickText).toHaveBeenCalledWith(
      { query: "Save", occurrence: 2, button: "right", state: buildRevision(), signal },
      origin
    )
  })
})

describe("published tool schemas", () => {
  it("requires the current app revision for both model-facing OCR tools", async () => {
    for (const name of ["find_text", "click_text"]) {
      const tool = await getTool(name)
      expect((tool.definition.parametersSchema as { required: string[] }).required).toContain(
        "state"
      )
      await expect(tool.execute({ query: "Save" }, { config: {} } as never)).rejects.toThrow(
        /state from get_app_state/
      )
    }
  })

  it("publishes the action vocabulary instead of an opaque object", async () => {
    // `perform_action` used to declare `request: {type:"object"}`, which the
    // sidecar erases to `z.unknown()` — the model was never told that element
    // handles, the pixel fallback or the eight action kinds existed.
    const tool = await getTool("perform_action")
    const schema = tool.definition.parametersSchema as {
      properties: { request: { properties: { action: { oneOf?: unknown[] } } } }
    }
    expect(Array.isArray(schema.properties.request.properties.action.oneOf)).toBe(true)
    expect(schema.properties.request.properties.action.oneOf!.length).toBeGreaterThanOrEqual(8)
  })

  it("describes the element/pixel target union on perform_action", async () => {
    const tool = await getTool("perform_action")
    const schema = JSON.stringify(tool.definition.parametersSchema)
    expect(schema).toContain("element")
    expect(schema).toContain("pixel")
    expect(schema).toContain("screenshotWidth")
    expect(schema).toContain('"focus"')
    expect(schema).toContain("Call get_app_state again")
  })

  it("routes deliberate focus through the gated revision-bound action API", async () => {
    const tool = await getTool("perform_action")
    const request = {
      turnToken: "once",
      target: {
        kind: "element",
        handle: { sessionId: "s", lineageId: "l", revision: 1, index: 0, fingerprint: "f" },
      },
      action: { kind: "focus" },
      strategy: "semantic",
    }
    await tool.execute({ request }, { config: {}, sessionId: "chat", messageId: "turn" })
    expect(mockedAutomation.performAction).toHaveBeenCalledWith(request, {
      sessionId: "chat",
      messageId: "turn",
    })
  })

  it("gives query_elements a real locator schema", async () => {
    const tool = await getTool("query_elements")
    const schema = tool.definition.parametersSchema as {
      properties: { locator: { properties?: Record<string, unknown> } }
    }
    expect(Object.keys(schema.properties.locator.properties ?? {})).toEqual(
      expect.arrayContaining(["name", "nameContains", "automationId", "controlType"])
    )
  })
})

type CommandHooks = {
  onCommand: (command: string) => Promise<boolean | { handled: boolean; message?: string }>
}

const FULL_CAPS = {
  platform: "macos",
  hasUia: false,
  hasInputSim: true,
  hasScreenshot: true,
  hasEvents: true,
  hasA11yTree: true,
  monitors: [{ id: "m1" }, { id: "m2" }],
}

describe("/cu", () => {
  async function runCu(locale: "en" | "zh-CN" = "en") {
    const context = buildContext(locale)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hooks = (await definition.activate(context as any)) as unknown as CommandHooks
    return hooks.onCommand("cu") as Promise<{ handled: boolean; message: string }>
  }

  it("reports the live backend capabilities in the app language", async () => {
    mockedAutomation.capabilities.mockResolvedValue(FULL_CAPS)
    const outcome = await runCu()
    expect(outcome.handled).toBe(true)
    expect(outcome.message).toContain("Computer Use is available on this desktop (macos)")
    expect(outcome.message).toContain("Screen capture: available (2 monitors)")
    expect(outcome.message).toContain(LOCALES.en["slash.cu.body"])

    mockedAutomation.capabilities.mockResolvedValue(FULL_CAPS)
    const zh = await runCu("zh-CN")
    expect(zh.message).toContain("此桌面（macos）可以使用 Computer Use")
  })

  it("says so honestly when the backend lacks a capability", async () => {
    mockedAutomation.capabilities.mockResolvedValue({ ...FULL_CAPS, hasInputSim: false })
    const outcome = await runCu()
    expect(outcome.message).toContain("only partly available")
    expect(outcome.message).toContain("Mouse and keyboard input: unavailable")
    expect(outcome.message).not.toContain(LOCALES.en["slash.cu.body"])
  })

  it("reports unavailability when the shell has no automation backend", async () => {
    mockedAutomation.capabilities.mockRejectedValue(new Error("NOT_SUPPORTED: desktop only"))
    const outcome = await runCu()
    expect(outcome.message).toBe("Computer Use is not available here: NOT_SUPPORTED: desktop only")
    mockedAutomation.capabilities.mockResolvedValue({ ...FULL_CAPS, platform: "unsupported" })
    expect((await runCu()).message).toMatch(/not available here: this app has no native/)
  })

  it("ignores other commands", async () => {
    const context = buildContext()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hooks = (await definition.activate(context as any)) as unknown as CommandHooks
    await expect(hooks.onCommand("other")).resolves.toBe(false)
    expect(mockedAutomation.capabilities).not.toHaveBeenCalled()
  })

  it("describeComputerUse treats a Windows UIA tree as an accessibility tree", () => {
    const text = describeComputerUse(translator("en"), {
      ...FULL_CAPS,
      platform: "windows",
      hasA11yTree: false,
      hasUia: true,
    } as never)
    expect(text).toContain("Accessibility tree: available")
  })
})

describe("computer-use plugin teardown", () => {
  it("leaves tool unregistration to the runtime (no redundant deactivate)", () => {
    expect(definition.deactivate).toBeUndefined()
  })
})

describe("intent and cancellation before desktop dispatch", () => {
  it.each(["", "   ", "\t\n\u3000", undefined])(
    "rejects an empty click query %p before OCR",
    async (query) => {
      const tool = await getTool("click_text")
      await expect(tool.execute({ query, state: buildRevision() }, { config: {} })).rejects.toThrow(
        /query/
      )
      expect(mockedAutomation.clickText).not.toHaveBeenCalled()
    }
  )

  it("publishes the nonempty click query constraint without changing find_text discovery", async () => {
    const click = await getTool("click_text")
    expect(click.definition.parametersSchema).toMatchObject({
      properties: { query: { type: "string", minLength: 1, pattern: "\\S" } },
    })
    await (await getTool("find_text")).execute({ state: buildRevision() }, { config: {} })
    expect(mockedAutomation.findText).toHaveBeenCalledWith(
      expect.objectContaining({ state: buildRevision() }),
      {}
    )
  })

  it("passes the live signal alongside action origin and does not lose an already-dispatched receipt", async () => {
    const tool = await getTool("perform_action")
    const controller = new AbortController()
    const request = { action: { kind: "click" } }
    const receipt = { ok: true, applied: true }
    mockedAutomation.performAction.mockImplementationOnce(async () => {
      controller.abort()
      return receipt
    })
    expect(
      await tool.execute({ request }, { config: {}, sessionId: "chat", signal: controller.signal })
    ).toBe(receipt)
    expect(mockedAutomation.performAction).toHaveBeenCalledWith(request, {
      sessionId: "chat",
      signal: controller.signal,
    })
  })

  it("cancels a pending wait and prevents subsequent desktop dispatch", async () => {
    const wait = await getTool("wait")
    const perform = await getTool("perform_action")
    const controller = new AbortController()
    const context = { config: {}, signal: controller.signal }
    const pending = wait.execute({ durationMs: 75 }, context)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await expect(perform.execute({ request: {} }, context)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(mockedAutomation.performAction).not.toHaveBeenCalled()
  })
})

describe("click_text when several blocks read the same", () => {
  it("tells the model that a repeated text needs an occurrence", async () => {
    const { definition } = await getTool("click_text")
    expect(definition.description).toMatch(/reads exactly the query/)
    expect(definition.description).toMatch(/pass its number as occurrence/)
    const { properties } = definition.parametersSchema as {
      properties: { occurrence: { minimum: number; description: string } }
    }
    expect(properties.occurrence.minimum).toBe(1)
    expect(properties.occurrence.description).toMatch(/reading order/)
    expect(properties.occurrence.description).not.toMatch(/default/)
  })

  it("passes the chosen occurrence on, and adds none of its own", async () => {
    const tool = await getTool("click_text")
    const state = buildRevision()
    await tool.execute({ query: "Send", state, occurrence: 2 }, { config: {} })
    expect(mockedAutomation.clickText).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "Send", occurrence: 2 }),
      {}
    )
    await tool.execute({ query: "Send", state }, { config: {} })
    expect(mockedAutomation.clickText.mock.lastCall?.[0]).not.toHaveProperty("occurrence")
  })

  it("hands the refusal of a repeated text to the model unchanged", async () => {
    const tool = await getTool("click_text")
    const refusal = new Error('2 blocks read "Send"')
    mockedAutomation.clickText.mockRejectedValueOnce(refusal)
    await expect(
      tool.execute({ query: "Send", state: buildRevision() }, { config: {} })
    ).rejects.toBe(refusal)
  })
})

describe("stopping one call", () => {
  it.each([
    ["list_apps", "listApps", {}],
    ["get_app_state", "getAppState", { sessionId: "s", locator: {} }],
    ["query_elements", "queryElements", { sessionId: "s", lineageId: "l", revision: 1 }],
    ["expand_element", "expandElement", { handle: {} }],
    ["zoom", "zoom", { sessionId: "s", lineageId: "l", revision: 1, region: {} }],
  ] as const)("%s hands its own signal to the Host", async (name, method, args) => {
    const tool = await getTool(name)
    const { signal } = new AbortController()
    const call = mockedAutomation[method] as jest.Mock
    const answer = new Error("stop here")
    call.mockRejectedValueOnce(answer)
    await expect(tool.execute(args, { config: {}, signal } as never)).rejects.toBe(answer)
    expect(call.mock.lastCall?.at(-1)).toEqual({ signal })
  })
})

describe("perform_action under a stopped run", () => {
  it("hands the run's own signal to the desktop action", async () => {
    const tool = await getTool("perform_action")
    const { signal } = new AbortController()
    const request = { action: { kind: "click" } }
    await tool.execute({ request }, { config: {}, sessionId: "chat", signal })
    expect(mockedAutomation.performAction).toHaveBeenLastCalledWith(request, {
      sessionId: "chat",
      signal,
    })
  })

  it("starts no desktop action once the run was stopped", async () => {
    const tool = await getTool("perform_action")
    mockedAutomation.performAction.mockClear()
    await expect(
      tool.execute({ request: {} }, { config: {}, signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockedAutomation.performAction).not.toHaveBeenCalled()
  })
})
