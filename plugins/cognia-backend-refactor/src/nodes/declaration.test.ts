import manifestJson from "../../plugin.json"
import { REFACTOR_ROLES } from "../characters/pack"
import { AGENT_TURN_DEFAULT_TIMEOUT_SEC, AGENT_TURN_KIND, createAgentTurnNode } from "./agent-turn"
import { declaredNode } from "./declaration"
import { createPipelineStopNode, PIPELINE_STOP_KIND } from "./stop"

describe("workflow nodes declared in plugin.json", () => {
  // A published workflow app may only use nodes its plugins declare, so a node
  // that is registered but not declared cannot be shipped in one.
  it("declares exactly the nodes the plugin registers", () => {
    const registered = [
      createAgentTurnNode({ tauri: true, runCharacterTurn: jest.fn() }),
      createPipelineStopNode(),
    ]
    expect(registered.map(({ execute: _execute, ...catalog }) => catalog)).toEqual(
      manifestJson.workflows.nodes
    )
    expect(registered.map((node) => node.kind)).toEqual([AGENT_TURN_KIND, PIPELINE_STOP_KIND])
  })

  it("offers every role the pack ships and documents the real default timeout", () => {
    const { properties } = declaredNode(AGENT_TURN_KIND).paramsSchema as {
      properties: { role: { enum: string[] }; timeoutSec: { description: string } }
    }
    expect(properties.role.enum).toEqual([...REFACTOR_ROLES])
    expect(properties.timeoutSec.description).toContain(String(AGENT_TURN_DEFAULT_TIMEOUT_SEC))
  })

  it("refuses a kind plugin.json does not declare", () => {
    expect(() => declaredNode("agent.missing")).toThrow(/declares no workflow node/)
  })
})
