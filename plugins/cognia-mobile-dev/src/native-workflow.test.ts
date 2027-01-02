import {
  createMobileWorkflowNodes,
  MobileWorkflowController,
  readEditorWorkflow,
} from "./native-workflow"
import { workflowSchedulerFixture } from "./workflow-test-fixture"
import { QaScenarios } from "./qa-scenarios"
import type { Binding, MobileRuntime } from "./runtime"
import type { PluginContext, StepExecutionContext, VisualWorkflow } from "@cognia/plugin-sdk"
const B: Binding = { platform: "android", id: "emulator-5556", name: "B", port: 3201 }
const A: Binding = { platform: "android", id: "emulator-5554", name: "A", port: 3200 }
const query = { kind: "label" as const, value: "Welcome" }
const project = { bindingId: "p", root: "/opened/B", device: B.id, appId: "dev.example.b" }
const img = { mimeType: "image/jpeg", data: "abcd", byteLength: 3 }
function fixture(opts: Parameters<typeof workflowSchedulerFixture>[0] = {}) {
  const scheduler = workflowSchedulerFixture(opts),
    bindings = new Map([
      ["chatB", B],
      ["chatA", A],
    ]),
    epochs = new Map([
      ["chatB", "epoch-B"],
      ["chatA", "epoch-A"],
    ])
  const find = jest.fn(async (s: string) => ({
    device: bindings.get(s)?.id ?? "",
    count: 1,
    matches: [],
  }))
  const tapMatch = jest.fn(async () => ({
    dispatched: true,
    verified: false,
    method: "fresh-exact-match-center",
  }))
  const waitFor = jest.fn(async () => ({ satisfied: true, count: 1, attempts: 1 }))
  const screenshot = jest.fn(async () => img),
    observe = jest.fn(async (s: string) => ({
      device: bindings.get(s),
      tree: { root: { text: "private UI evidence" } },
    }))
  const qa = new QaScenarios({
    status: (s) => bindings.get(s),
    bindingGeneration: (s) => epochs.get(s),
    find,
    tapMatch,
    waitFor,
    screenshot,
  })
  let locked: string | undefined
  const fake = {
    status: (s: string) => bindings.get(s),
    bindingGeneration: (s: string) => epochs.get(s),
    nativeReserved: () => !!locked,
    reserveNativeWorkflow: (_s: string, token: string) => {
      locked = token
    },
    releaseNativeWorkflow: (_s: string, token: string) => {
      if (token === locked) locked = undefined
    },
    qa,
    flows: {
      project: (s: string) => (s === "chatB" ? project : null),
      snapshot: () => ({
        id: "build1",
        appId: project.appId,
        state: "verified",
        artifact: "/opened/B/build/app.apk",
        evidence: project.appId,
      }),
      wait: async () => {},
    },
    startBuild: jest.fn(() => "build1"),
    find,
    tapMatch,
    waitFor,
    screenshot,
    observe,
    applyEnvironment: jest.fn(async () => ({ status: "acknowledged", appVerified: false })),
  }
  const controller = new MobileWorkflowController(
    fake as unknown as MobileRuntime,
    scheduler.workflow,
  )
  for (const node of createMobileWorkflowNodes(controller)) scheduler.registerNode(node)
  return {
    controller,
    scheduler,
    qa,
    fake,
    find,
    tapMatch,
    waitFor,
    screenshot,
    observe,
    bindings,
    epochs,
    locked: () => locked,
  }
}
const recipe = {
  id: "r",
  name: "Flow",
  steps: [
    { kind: "tap", selector: { kind: "label", value: "Submit" } },
    { kind: "wait", selector: query, condition: "unique" },
    { kind: "screenshot" },
  ],
}
test("native scheduler admits exact run and schedules each saved QA step independently in order, even with other UI chat present", async () => {
  const x = fixture(),
    saved = await x.qa.save("chatB", recipe)
  const result = await x.controller.runScenario("chatB", saved.id, saved.revision)
  expect(result.status).toBe("passed")
  expect(result.engine).toMatchObject({ kind: "cognia-native", status: "succeeded" })
  const input = x.scheduler.runs[0]
  expect(input.runId).toBe(result.engine?.runId)
  expect(input.workflow.id).toBe(result.engine?.workflowId)
  expect(input.honorPinData).toBe(false)
  expect(input.seedOutputs).toBeUndefined()
  expect(input.workflow.settings).toMatchObject({
    maxConcurrency: 1,
    retryDefaults: { attempts: 1 },
    errorPolicy: "stop",
  })
  expect(input.workflow.nodes.map((n) => n.type)).toEqual([
    "trigger.manual",
    "cognia-mobile-dev.action.tap",
    "cognia-mobile-dev.action.wait",
    "cognia-mobile-dev.action.screenshot",
  ])
  expect(x.scheduler.events.filter((e) => e.event === "complete").map((e) => e.stepId)).toEqual(
    result.engine?.stepIds,
  )
  expect(x.tapMatch).toHaveBeenCalledWith("chatB", recipe.steps[0].selector, expect.anything())
  expect(x.tapMatch).toHaveBeenCalledTimes(1)
  expect(x.waitFor).toHaveBeenCalledWith("chatB", query, "unique", 10000, expect.anything())
  expect(x.qa.image("chatB", result.runId, 2)).toEqual(img)
  expect(x.qa.busy("chatB")).toBe(false)
  expect(x.controller.status("chatB")).toMatchObject({
    nativeAdmissionConfirmed: true,
    nativeRunIdConfirmed: true,
  })
})
test("bare editor node, wrong run ID or trigger claiming another chat cannot authorize device operations", async () => {
  const x = fixture()
  const d = x.scheduler.nodes.get("cognia-mobile-dev.action.tap")!
  expect(d.retryable).toBe(false)
  const context = {
    runId: "arbitrary",
    workflowId: "wf",
    stepId: "n",
    trigger: {
      workflowId: "wf",
      kind: "trigger.manual",
      payload: { sessionId: "chatB" },
      originAt: 0,
    },
    params: { selectorKind: "label", value: "Submit" },
    upstream: {},
    signal: new AbortController().signal,
    log: () => {},
    resolveSecret: async () => undefined,
  } as StepExecutionContext
  await expect(d.execute(context)).rejects.toThrow("LEASE_REQUIRED")
  expect(x.tapMatch).not.toHaveBeenCalled()
})
test.each([{ skipAll: true }, { noAdmission: true }])(
  "cached/skipped output or lack of persisted admission never manufactures passing live report",
  async (options) => {
    const x = fixture(options),
      saved = await x.qa.save("chatB", recipe)
    const report = await x.controller.runScenario("chatB", saved.id, saved.revision)
    expect(report.status).toBe("failed")
    expect(x.tapMatch).not.toHaveBeenCalled()
    expect(x.qa.busy("chatB")).toBe(false)
  },
)
test("lost tap acknowledgement and even forced scheduler retry dispatch only once, no later assertion", async () => {
  const x = fixture({ retryFailed: true }),
    saved = await x.qa.save("chatB", recipe)
  x.tapMatch.mockRejectedValueOnce(Error("lost acknowledgement"))
  const report = await x.controller.runScenario("chatB", saved.id, saved.revision)
  expect(report.status).toBe("failed")
  expect(report.steps[0].evidence?.delivery).toBe("unknown")
  expect(x.tapMatch).toHaveBeenCalledTimes(1)
  expect(x.waitFor).not.toHaveBeenCalled()
})
test("device epoch replacement between native steps aborts subsequent action", async () => {
  let x: ReturnType<typeof fixture>
  x = fixture({
    beforeStep: (ctx) => {
      if (ctx.stepId === "mobile-step-2") x.epochs.set("chatB", "replacement")
    },
  })
  const saved = await x.qa.save("chatB", recipe),
    report = await x.controller.runScenario("chatB", saved.id, saved.revision)
  expect(report.status).toBe("failed")
  expect(x.tapMatch).toHaveBeenCalledTimes(1)
  expect(x.waitFor).not.toHaveBeenCalled()
})
test("native build workflow executes three distinct nodes and preserves exact build target, without declaring task success from screenshot", async () => {
  const x = fixture(),
    report = await x.controller.runBuildSmoke(
      "chatB",
      "p",
      project.root,
      project.device,
      project.appId,
    )
  expect(report.hostStatus).toBe("succeeded")
  expect(report.verdict).toBe("unverified")
  expect(report.nativeAdmissionConfirmed).toBe(true)
  expect(x.fake.startBuild).toHaveBeenCalledWith("chatB", expect.any(String))
  expect(x.observe).toHaveBeenCalledWith("chatB", expect.any(String))
  expect(x.screenshot).toHaveBeenCalledWith("chatB", false, expect.any(String))
  expect(x.scheduler.runs[0].workflow.nodes.map((n) => n.type)).toEqual([
    "trigger.manual",
    "cognia-mobile-dev.action.build",
    "cognia-mobile-dev.action.observe",
    "cognia-mobile-dev.action.screenshot",
  ])
  expect(x.controller.image("chatB", report.nativeRunId, "mobile-step-3")).toEqual(img)
  expect(() => x.controller.image("chatA", report.nativeRunId, "mobile-step-3")).toThrow()
  expect(x.locked()).toBeUndefined()
})
function editorGraph(): VisualWorkflow {
  return {
    id: "wf_editor",
    schemaVersion: 2,
    name: "Editor smoke",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "manual",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Run", params: {} },
      },
      {
        id: "n1",
        type: "cognia-mobile-dev.action.tap" as never,
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "Tap", params: { selectorKind: "label", value: "Submit" } },
      },
      {
        id: "n2",
        type: "cognia-mobile-dev.action.assert" as never,
        typeVersion: 1,
        position: { x: 400, y: 0 },
        data: {
          label: "Expect",
          params: { selectorKind: "label", value: "Welcome", condition: "unique" },
        },
      },
    ],
    edges: [
      { id: "e1", source: "manual", target: "n1" },
      { id: "e2", source: "n1", target: "n2" },
    ],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60000,
      concurrency: 1,
      retryDefaults: { attempts: 4, backoff: "fixed", baseMs: 0 },
    },
  }
}
test("editor review runs only exact linear graph, refuses pins, changes and dynamic expressions; actual graph ID and step IDs survive", async () => {
  const x = fixture(),
    w = editorGraph(),
    resolveEditor = jest.fn(() => ({ ok: true, editor: { workflowId: w.id, workflow: w } }))
  const controller = new MobileWorkflowController(
    x.fake as unknown as MobileRuntime,
    { ...x.scheduler.workflow, resolveEditor } as unknown as PluginContext["workflow"],
  )
  for (const node of createMobileWorkflowNodes(controller)) x.scheduler.registerNode(node)
  expect(() => readEditorWorkflow({ ...w, pinData: { n1: { value: 1 } } })).toThrow("unpinned")
  const dynamic = JSON.parse(JSON.stringify(w))
  dynamic.nodes[1].data.params.value = "{{ $trigger.payload.value }}"
  expect(() => readEditorWorkflow(dynamic)).toThrow("static")
  const before = controller.previewEditor("chatB", w.id)
  expect(x.tapMatch).not.toHaveBeenCalled()
  w.nodes[1].data.params.value = "Different"
  await expect(controller.runEditor("chatB", before.reviewId)).rejects.toThrow("changed")
  expect(x.scheduler.runs).toHaveLength(0)
  const approved = controller.previewEditor("chatB", w.id)
  const report = await controller.runEditor("chatB", approved.reviewId)
  expect(report.verdict).toBe("passed")
  expect(report.workflowId).toBe(w.id)
  expect(x.scheduler.events.filter((e) => e.event === "complete").map((e) => e.stepId)).toEqual([
    "n1",
    "n2",
  ])
  expect(x.scheduler.runs[0].workflow.settings.retryDefaults.attempts).toBe(1)
  await expect(controller.runEditor("chatB", approved.reviewId)).rejects.toThrow("Review")
})

test("native cancellation before the next scheduled step prevents that dispatch", async () => {
  let x: ReturnType<typeof fixture>
  x = fixture({
    beforeStep: (ctx) => {
      if (ctx.stepId === "mobile-step-2") x.controller.cancel("chatB")
    },
  })
  const saved = await x.qa.save("chatB", recipe),
    report = await x.controller.runScenario("chatB", saved.id, saved.revision)
  expect(report.status).toBe("cancelled")
  expect(x.tapMatch).toHaveBeenCalledTimes(1)
  expect(x.waitFor).not.toHaveBeenCalled()
  expect(x.qa.busy("chatB")).toBe(false)
})
test("native retry schedules only remaining read-only suffix, never the earlier tap", async () => {
  const x = fixture()
  x.waitFor.mockResolvedValueOnce({ satisfied: false, count: 0, attempts: 1 })
  const saved = await x.qa.save("chatB", recipe),
    first = await x.controller.runScenario("chatB", saved.id, saved.revision)
  expect(first.status).toBe("failed")
  const retry = await x.controller.runRetry("chatB", first.runId)
  expect(retry.scope).toBe("read-only-retry")
  expect(retry.status).toBe("passed")
  expect(x.tapMatch).toHaveBeenCalledTimes(1)
  expect(x.scheduler.runs[1].workflow.nodes.map((n) => n.type)).toEqual([
    "trigger.manual",
    "cognia-mobile-dev.action.wait",
    "cognia-mobile-dev.action.screenshot",
  ])
})
test("real runtime selects B throughout native tap/assert while simulated active root switches to A", async () => {
  const { MobileRuntime } = await import("./runtime")
  let activeRoot = "/opened/B"
  const getActiveRoot = jest.fn(() => activeRoot)
  const boot = "11111111-2222-3333-4444-555555555555"
  const execute = jest.fn(async (p: string, o: { args: string[] }) => ({
    success: true,
    code: 0,
    stderr: "",
    stdout: o.args[0] === "devices" ? "emulator-5554\tdevice\nemulator-5556\tdevice" : boot,
  }))
  const get = jest.fn(async (url: string) => ({
    ok: true,
    status: 200,
    data: url.endsWith("/config")
      ? { width: 1000, height: 2000, rotation: 0 }
      : {
          rotation: 0,
          root: {
            class: "android.widget.FrameLayout",
            children: [
              {
                class: "android.widget.Button",
                text: "Submit",
                bounds: { left: 100, top: 100, right: 300, bottom: 200 },
              },
              {
                class: "android.widget.TextView",
                text: "Welcome",
                bounds: { left: 300, top: 300, right: 700, bottom: 400 },
              },
            ],
          },
        },
  }))
  const post = jest.fn(async (_url: string) => ({ ok: true, status: 200, data: { ok: true } }))
  const m = new MobileRuntime({
    shell: { execute },
    network: { get, post },
    browser: {},
    workspace: { getActiveRoot },
  } as never)
  const x = workflowSchedulerFixture({
    beforeStep: () => {
      activeRoot = "/opened/A"
    },
  })
  const controller = new MobileWorkflowController(m, x.workflow)
  m.nativeWorkflow = controller
  for (const d of createMobileWorkflowNodes(controller)) x.registerNode(d)
  await m.bind("chatA", A, "native")
  await m.bind("chatB", B, "native")
  const saved = await m.qa.save("chatB", {
    id: "real",
    name: "switch",
    steps: [
      { kind: "tap", selector: { kind: "label", value: "Submit" } },
      { kind: "assert", selector: query, condition: "unique" },
    ],
  })
  const result = await controller.runScenario("chatB", saved.id, saved.revision)
  expect(result.status).toBe("passed")
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0]?.[0]).toContain("/helper/emulator-5556/")
  expect(get.mock.calls.every((args) => String(args[0]).includes("/helper/emulator-5556/"))).toBe(
    true,
  )
  expect(getActiveRoot).not.toHaveBeenCalled()
  m.dispose()
})
