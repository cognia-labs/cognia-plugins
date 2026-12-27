import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import { createTestPluginContext } from "@cognia/plugin-sdk/testing"
import definition, { manifest, MobilePanel } from "./index"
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
