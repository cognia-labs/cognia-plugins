/**
 * `pipeline.stop` — end a workflow path as a FAILED run, with a reason.
 *
 * The node catalog has no "fail the run" node, and the pipeline used to end
 * its give-up path on a `flow.set` passthrough — which completes, so a run
 * that stopped because the code would not build reported SUCCESS in the run
 * history. This node throws instead: the step fails, the run fails, and the
 * reason is the error the user reads.
 *
 * Registered through `ctx.workflow.registerNode`; the host prefixes the kind
 * to `cognia-backend-refactor.pipeline.stop`. It touches nothing, so it runs
 * in every shell.
 */

import {
  defineWorkflowNode,
  type StepExecutionContext,
  type StepExecutionResult,
} from "@cognia/plugin-sdk"
import { declaredNode } from "./declaration"

/** Unprefixed kind — the host prefixes the pluginId. */
export const PIPELINE_STOP_KIND = "pipeline.stop"

export class PipelineStoppedError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = "PipelineStoppedError"
  }
}

export async function executePipelineStop(
  ctx: Pick<StepExecutionContext, "params" | "log">
): Promise<StepExecutionResult> {
  const params = (ctx.params ?? {}) as { reason?: unknown }
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : "The pipeline stopped on a path that must not continue."
  ctx.log("error", reason)
  throw new PipelineStoppedError(reason)
}

export function createPipelineStopNode() {
  return defineWorkflowNode({
    ...declaredNode(PIPELINE_STOP_KIND),
    execute: (ctx) => executePipelineStop(ctx),
  })
}
