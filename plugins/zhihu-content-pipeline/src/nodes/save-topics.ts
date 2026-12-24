/**
 * `save-topics` — a custom workflow node that persists the ranking step's
 * candidate list into the plugin's `topics` Dexie table.
 *
 * Declared in plugin.json (`workflows.nodes[]`), which holds its label and
 * parameters; this module adds the executor.
 *
 * Registered via `ctx.workflow.registerNode` (the host auto-prefixes the kind
 * to `zhihu-content-pipeline.save-topics` and adds the editor palette entry —
 * NO core node-kind union edit). The executor closes over the `PluginDexieAPI`
 * handle captured in `activate()` because `StepExecutionContext` carries no
 * `ctx.dexie`. This is the front workflow's terminal step: candidates land in
 * the table, the run ends, and the review panel surfaces them for the 选题 gate.
 */

import { definePluginManifest, defineWorkflowNode } from "@cognia/plugin-sdk"
import type { PluginNodeDef } from "@cognia/plugin-sdk"
import type { PluginDexieAPI } from "@cognia/plugin-sdk"
import type { StepExecutionContext, StepExecutionResult } from "@cognia/plugin-sdk"
import manifestJson from "../../plugin.json"
import { createPipelineDb, parseCandidatesStrict } from "../db/tables"

const manifest = definePluginManifest(manifestJson)

/** Unprefixed kind — the host prefixes the pluginId. */
export const SAVE_TOPICS_KIND = "save-topics"

interface SaveTopicsParams {
  /** The ranking step's output (JSON array / wrapper / fenced block / object). */
  candidates?: unknown
  /** Provenance label stored on each row (e.g. "zhihu-hot"). */
  source?: string
}

/** Build the node bound to a live Dexie handle. */
export function makeSaveTopicsNode(dexie: PluginDexieAPI): PluginNodeDef {
  const db = createPipelineDb(dexie)

  async function execute(ctx: StepExecutionContext): Promise<StepExecutionResult> {
    const params = (ctx.params ?? {}) as SaveTopicsParams
    const source =
      typeof params.source === "string" && params.source.trim() ? params.source.trim() : "pipeline"
    const { candidates, unparseable } = parseCandidatesStrict(params.candidates)
    if (unparseable) {
      // Upstream produced output we could not read. Reporting `saved: 0` as a
      // SUCCESS is what let the daily cron run green while writing nothing —
      // most often because `ai.prompt` fell back to its stub echo. Fail the
      // step so the run surfaces it.
      throw new Error(
        "save-topics: upstream produced output that is not candidate JSON — " +
          'check that the ranking node ran a real model (mode: "routed") and returned a JSON array.'
      )
    }
    if (candidates.length === 0) {
      ctx.log("warn", "save-topics: upstream returned no candidates — nothing saved")
      return { output: { saved: 0, topicIds: [] } }
    }
    const rows = await db.saveTopics(candidates, source)
    ctx.log("info", `save-topics: saved ${rows.length} candidate topic(s)`)
    return { output: { saved: rows.length, topicIds: rows.map((r) => r.id) } }
  }

  const declared = manifest.workflows?.nodes?.find((node) => node.kind === SAVE_TOPICS_KIND)
  if (!declared) throw new Error(`plugin.json declares no workflow node "${SAVE_TOPICS_KIND}"`)
  return defineWorkflowNode({ ...declared, execute })
}
