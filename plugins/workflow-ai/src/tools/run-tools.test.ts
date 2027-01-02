/**
 * @jest-environment jsdom
 * @cognia-host-integration-test
 */

/**
 * `run-tools.ts` had no test at all, which is how `wf_cancel_run` shipped
 * unable to cancel anything: the AbortController was registered in
 * `ACTIVE_RUNS` only AFTER `await runOrchestrator(...)` resolved, and deleted
 * on the next line. The map was therefore always empty, so the tool always
 * returned `wasActive: false` — after prompting the user for approval, since
 * it is `requiresApproval: true`.
 */

const runWorkflowMock = jest.fn()

import {
  listEditorStores,
  registerEditorStore,
  unregisterEditorStore,
} from "@/lib/workflow/editor/store-registry"
import { createEditorStore } from "@/lib/workflow/editor/store"
import { createWorkflowAuthorAPI } from "@/lib/plugin/api/workflow-author-api"
import type { PluginToolRegistration, PluginToolContext } from "@cognia/plugin-sdk"
import type { VisualWorkflow } from "@cognia/plugin-sdk"
import { buildRunTools, __resetActiveRunsForTesting } from "./run-tools"
import { configureWorkflowApi } from "../store-bridge"

function workflow(id: string): VisualWorkflow {
  return {
    id,
    schemaVersion: 2,
    name: id,
    nodes: [],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000, maxMs: 30_000 },
    },
    tags: [],
    createdAt: 0,
    updatedAt: 0,
  }
}

const EMPTY_CTX: PluginToolContext = { config: {} }
let startStepId: string

function findTool(tools: PluginToolRegistration[], name: string): PluginToolRegistration {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`Tool not found: ${name}`)
  return tool
}

beforeEach(() => {
  for (const { workflowId } of listEditorStores()) unregisterEditorStore(workflowId)
  __resetActiveRunsForTesting()
  runWorkflowMock.mockReset()
  const workflowApi = createWorkflowAuthorAPI()
  workflowApi.runWorkflow = (...args) => runWorkflowMock(...args)
  configureWorkflowApi(workflowApi as never)
  const store = createEditorStore(workflow("wf_a"))
  startStepId = store.getState().addNode("trigger.manual", { x: 0, y: 0 })
  registerEditorStore("wf_a", store)
})

describe("wf_run_workflow + wf_cancel_run", () => {
  it.each(["wf_run_workflow", "wf_run_from_step"])(
    "routes long approvals to the editor before %s can run",
    async (name) => {
      const model = workflow("long")
      model.settings.timeoutMs = 86400000
      model.nodes = [
        {
          id: "approve",
          type: "action.approval.request",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Review", params: { timeoutMs: 3600000 } },
        },
      ]
      registerEditorStore("long", createEditorStore(model))
      const result = await findTool(buildRunTools(), name).execute(
        { workflowId: "long", stepId: "approve" },
        EMPTY_CTX
      )
      expect(result).toMatchObject({
        ok: false,
        error: { code: "workflow-editor-required", message: expect.stringMatching(/editor/i) },
      })
      expect(runWorkflowMock).not.toHaveBeenCalled()
    }
  )

  it("permits a short run from a step downstream of an earlier long approval", async () => {
    const model = workflow("rerun")
    model.nodes = [
      {
        id: "approve",
        type: "action.approval.request",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Review", params: { timeoutMs: 3600000 } },
      },
      {
        id: "end",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 100, y: 0 },
        data: { label: "End", params: {} },
      },
    ]
    model.edges = [{ id: "edge", source: "approve", target: "end" }]
    registerEditorStore("rerun", createEditorStore(model))
    runWorkflowMock.mockResolvedValueOnce({ runId: "short", status: "succeeded" })
    const result = await findTool(buildRunTools(), "wf_run_from_step").execute(
      { workflowId: "rerun", stepId: "end" },
      EMPTY_CTX
    )
    expect(result).toMatchObject({ ok: true, status: "succeeded" })
    expect(runWorkflowMock).toHaveBeenCalledTimes(1)
  })

  it("mints the run id up front and passes it to the orchestrator", async () => {
    runWorkflowMock.mockImplementation(async (input: { runId?: string }) => ({
      runId: input.runId,
      status: "succeeded",
    }))
    const tool = findTool(buildRunTools(), "wf_run_workflow")
    const result = (await tool.execute({}, EMPTY_CTX)) as { ok: boolean; runId: string }
    expect(result.ok).toBe(true)
    expect(result.runId).toMatch(/^run_[A-Za-z0-9]{12}$/)
    expect(runWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: result.runId, signal: expect.anything() })
    )
  })

  // Hold the orchestrator open so the run is genuinely active while
  // `wf_cancel_run` is invoked. Both run tools registered the controller only
  // after the await once, so there was never anything to cancel.
  it.each(["wf_run_workflow", "wf_run_from_step"])(
    "cancels a %s run that is still in flight",
    async (toolName) => {
      let capturedSignal: AbortSignal | undefined
      let capturedRunId: string | undefined
      let release: (() => void) | undefined
      runWorkflowMock.mockImplementation(
        async (input: { runId: string; signal: AbortSignal }) =>
          new Promise((resolve) => {
            capturedSignal = input.signal
            capturedRunId = input.runId
            release = () => resolve({ runId: input.runId, status: "cancelled" })
          })
      )

      const tools = buildRunTools()
      const runPromise = findTool(tools, toolName).execute({ stepId: startStepId }, EMPTY_CTX)
      // Let the orchestrator mock capture its inputs.
      await Promise.resolve()
      expect(capturedRunId).toMatch(/^run_[A-Za-z0-9]{12}$/)

      const cancel = (await findTool(tools, "wf_cancel_run").execute(
        { runId: capturedRunId },
        EMPTY_CTX
      )) as { ok: boolean; wasActive: boolean }
      expect(cancel).toEqual({ ok: true, runId: capturedRunId, wasActive: true })
      expect(capturedSignal?.aborted).toBe(true)

      release?.()
      expect(await runPromise).toMatchObject({ ok: true, runId: capturedRunId })
    }
  )

  it("starts a partial run at the requested step", async () => {
    runWorkflowMock.mockImplementation(async (input: { runId?: string }) => ({
      runId: input.runId,
      status: "succeeded",
    }))
    const tool = findTool(buildRunTools(), "wf_run_from_step")
    expect(await tool.execute({ stepId: startStepId }, EMPTY_CTX)).toMatchObject({
      ok: true,
      startedFrom: startStepId,
    })
    expect(runWorkflowMock).toHaveBeenCalledWith(expect.objectContaining({ startStepId }))

    expect(await tool.execute({ stepId: "missing" }, EMPTY_CTX)).toMatchObject({
      ok: false,
      error: { code: "node-not-found" },
    })
    expect(runWorkflowMock).toHaveBeenCalledTimes(1)
  })

  it("stops the run when the tool call itself is aborted", async () => {
    runWorkflowMock.mockImplementation(
      async (input: { runId: string; signal: AbortSignal }) =>
        new Promise((resolve) =>
          input.signal.addEventListener("abort", () =>
            resolve({ runId: input.runId, status: "cancelled" })
          )
        )
    )
    const call = new AbortController()
    const running = findTool(buildRunTools(), "wf_run_from_step").execute(
      { stepId: startStepId },
      { ...EMPTY_CTX, signal: call.signal }
    )
    call.abort()
    expect(await running).toMatchObject({ ok: true, status: "cancelled" })
  })

  it("reports wasActive:false for an unknown run id", async () => {
    const result = (await findTool(buildRunTools(), "wf_cancel_run").execute(
      { runId: "run_doesnotexist" },
      EMPTY_CTX
    )) as { ok: boolean; wasActive: boolean }
    expect(result).toEqual({ ok: true, runId: "run_doesnotexist", wasActive: false })
  })

  it("drops the controller once the run settles", async () => {
    runWorkflowMock.mockImplementation(async (input: { runId: string }) => ({
      runId: input.runId,
      status: "succeeded",
    }))
    const tools = buildRunTools()
    const result = (await findTool(tools, "wf_run_workflow").execute({}, EMPTY_CTX)) as {
      runId: string
    }
    const cancel = (await findTool(tools, "wf_cancel_run").execute(
      { runId: result.runId },
      EMPTY_CTX
    )) as { wasActive: boolean }
    expect(cancel.wasActive).toBe(false)
  })

  it("drops the controller even when the run throws", async () => {
    runWorkflowMock.mockRejectedValue(new Error("boom"))
    const tools = buildRunTools()
    const result = (await findTool(tools, "wf_run_workflow").execute({}, EMPTY_CTX)) as {
      ok: boolean
    }
    expect(result.ok).toBe(false)
    // The finally-block cleanup means no controller is left behind for any id.
    const cancel = (await findTool(tools, "wf_cancel_run").execute(
      { runId: "run_anything000" },
      EMPTY_CTX
    )) as { wasActive: boolean }
    expect(cancel.wasActive).toBe(false)
  })
})
