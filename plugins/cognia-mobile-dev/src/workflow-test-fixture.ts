import type { PluginContext, PluginNodeDef, StepExecutionContext } from "@cognia/plugin-sdk"
type RunWorkflowInput = Parameters<PluginContext["workflow"]["runWorkflow"]>[0]
/** Contract-level scheduler fixture. It does not import Host internals and
 * never invokes a mobile adapter until a registered node is scheduled. The
 * Host-specific check separately exercises its production scheduler. */
export function workflowSchedulerFixture(
  options: {
    beforeStep?: (ctx: StepExecutionContext) => void | Promise<void>
    retryFailed?: boolean
    skipAll?: boolean
    noAdmission?: boolean
  } = {},
) {
  const nodes = new Map<string, PluginNodeDef>(),
    events: Array<{ runId: string; stepId: string; event: "start" | "complete" | "error" }> = []
  const runs: RunWorkflowInput[] = []
  const registerNode = jest.fn((d: PluginNodeDef) => {
    const kind = "cognia-mobile-dev." + d.kind
    nodes.set(kind, d)
    return () => nodes.delete(kind)
  })
  const runWorkflow = jest.fn(async (input: RunWorkflowInput) => {
    runs.push(input)
    const { workflow, trigger, signal } = input,
      runId = input.runId!
    if (!options.noAdmission) input.onPersisted?.(runId)
    if (options.skipAll) return { runId, status: "succeeded" as const }
    const outputs: Record<string, unknown> = {}
    const ordered: typeof workflow.nodes = []
    const triggerNode = workflow.nodes.find((n) => n.id === trigger.triggerId)!
    let current = workflow.edges.find((e) => e.source === triggerNode.id)?.target
    while (current) {
      const row = workflow.nodes.find((n) => n.id === current)!
      ordered.push(row)
      current = workflow.edges.find((e) => e.source === current)?.target
    }
    for (const node of ordered) {
      if (signal?.aborted) return { runId, status: "cancelled" as const }
      const d = nodes.get(node.type)
      if (!d)
        return {
          runId,
          status: "failed" as const,
          error: { message: "No registered executor for " + node.type },
        }
      const ctx: StepExecutionContext = {
        runId,
        workflowId: workflow.id,
        stepId: node.id,
        params: node.data.params,
        upstream: { ...outputs },
        trigger,
        signal: signal ?? new AbortController().signal,
        resolveSecret: async () => undefined,
        log: () => {},
      }
      await options.beforeStep?.(ctx)
      events.push({ runId, stepId: node.id, event: "start" })
      try {
        const result = await d.execute(ctx)
        outputs[node.id] = result.output
        events.push({ runId, stepId: node.id, event: "complete" })
      } catch (e) {
        events.push({ runId, stepId: node.id, event: "error" })
        if (options.retryFailed) {
          try {
            await d.execute(ctx)
            throw Error("Repeated delivery unexpectedly accepted")
          } catch {
            /* Controller refuses; test asserts adapter count. */
          }
        }
        return {
          runId,
          status: signal?.aborted ? ("cancelled" as const) : ("failed" as const),
          error: { message: e instanceof Error ? e.message : String(e), nodeId: node.id },
        }
      }
    }
    return { runId, status: "succeeded" as const, output: outputs[ordered.at(-1)?.id ?? ""] }
  })
  return {
    nodes,
    events,
    runs,
    registerNode,
    runWorkflow,
    workflow: { registerNode, runWorkflow } as unknown as PluginContext["workflow"],
  }
}
