import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import { createTestPluginContext } from "@cognia/plugin-sdk/testing"
import definition, { createTools, manifest, MobilePanel } from "./index"
import raw from "../plugin.json"
test("manifest and session panel are valid and every declared tool is registered", async () => {
  expect(validatePluginManifest(raw).valid).toBe(true)
  expect(manifest).toBe(raw)
  expect(typeof MobilePanel).toBe("function")
  const { ctx, callsTo, dispose } = createTestPluginContext({ pluginId: raw.id })
  await definition.activate(ctx)
  expect(callsTo("agent.registerTool")).toHaveLength(raw.tools.length)
  expect(callsTo("workflow.registerNode")).toHaveLength(raw.workflows.nodes.length)
  await dispose()
})

test("archive export passes the active chat and tool cancellation through to persistence", async () => {
  const exportReport = jest.fn(async () => ({ artifactId: "a" }))
  const tools = createTools({
    artifacts: { exportReport },
  } as unknown as Parameters<typeof createTools>[0])
  const tool = tools.find((entry) => entry.name === "mobile_qa_archive_export")!
  const signal = new AbortController().signal
  await tool.execute({ runId: "run", includeImages: true }, { sessionId: "chat", signal } as never)
  expect(exportReport).toHaveBeenCalledWith("chat", "run", true, signal)
})
