import { definePluginManifest, type PluginNodeDef } from "@cognia/plugin-sdk"
import manifestJson from "../../plugin.json"

const manifest = definePluginManifest(manifestJson)

/**
 * A node's catalog half (label, parameters, retry policy), as plugin.json
 * declares it under `workflows.nodes[]`. The node modules add the executor.
 */
export function declaredNode(kind: string): Omit<PluginNodeDef, "execute"> {
  const declared = manifest.workflows?.nodes?.find((node) => node.kind === kind)
  if (!declared) throw new Error(`plugin.json declares no workflow node "${kind}"`)
  return declared
}
