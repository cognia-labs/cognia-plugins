/** @cognia-host-integration-test */
import { REFACTOR_PIPELINE_TEMPLATE } from "./template"
import { COMMIT_COMMAND } from "./approval"
import { validateWorkflowTemplateRequires } from "@/lib/plugin/registries/workflow-template-registry"
import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { validateGraphIntegrity, validateWorkflow } from "@/lib/workflow/definition/validate"
import { getWorkflow } from "@/lib/db/workflows"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createProductionTemplatePorts } from "@/lib/templates/runtime"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { registerLegacyPluginTemplateCompatibility } from "@/lib/plugin/api/templates-api"
import { TemplateCatalog } from "@/lib/templates/catalog"
import { createWorkflowTemplateAdapter } from "@/lib/templates/adapters"
import {
  workflowToReactFlow,
  reactFlowToWorkflow,
} from "@/lib/workflow/editor/react-flow-converter"
import manifestJson from "../../plugin.json"
import { nodeKind, PLUGIN_ID } from "../ids"
import { CLEAN_TREE_CHECK, REQUEST_CHANGES_VERDICT, REVIEW_DIFF_COMMAND } from "./template"
import { READ_TOOLS, REFACTOR_ROLE_PACK } from "../characters/pack"
import { evaluateConditionGroup } from "@/lib/workflow/runtime/conditions"
import { resolveDeep } from "@/lib/workflow/runtime/expression"
import { reviewerApproved } from "../nodes/agent-turn"
import { outputHandlesFor } from "@/lib/workflow/editor/node-handles"

const AGENT_TURN = nodeKind("agent.turn")
const PIPELINE_STOP = nodeKind("pipeline.stop")
const manualTrigger = {
  workflowId: REFACTOR_PIPELINE_TEMPLATE.id,
  kind: "trigger.manual",
  payload: {},
  originAt: 0,
} as const

function edgesFrom(source: string) {
  return REFACTOR_PIPELINE_TEMPLATE.edges.filter((e) => e.source === source)
}
function edgesTo(target: string) {
  return REFACTOR_PIPELINE_TEMPLATE.edges.filter((e) => e.target === target)
}

describe("REFACTOR_PIPELINE_TEMPLATE shape", () => {
  const nodeIds = new Set(REFACTOR_PIPELINE_TEMPLATE.nodes.map((n) => n.id))

  it("is an advanced automation template", () => {
    expect(REFACTOR_PIPELINE_TEMPLATE.category).toBe("automation")
    expect(REFACTOR_PIPELINE_TEMPLATE.complexity).toBe("advanced")
  })

  it("references only declared node ids on every edge endpoint", () => {
    for (const e of REFACTOR_PIPELINE_TEMPLATE.edges) {
      expect(nodeIds.has(e.source)).toBe(true)
      expect(nodeIds.has(e.target)).toBe(true)
    }
  })

  it("branches gate1 into success → ok1 and failure → fix1", () => {
    const fromGate1 = edgesFrom("gate1")
    expect(fromGate1.find((e) => e.sourceHandle === "success")?.target).toBe("ok1")
    expect(fromGate1.find((e) => e.sourceHandle === "failure")?.target).toBe("fix1")
  })

  it("runs one bounded fix attempt that re-verifies via gate2", () => {
    expect(edgesFrom("fix1").map((e) => e.target)).toEqual(["gate2"])
    const fromGate2 = edgesFrom("gate2")
    expect(fromGate2.find((e) => e.sourceHandle === "success")?.target).toBe("ok2")
    expect(fromGate2.find((e) => e.sourceHandle === "failure")?.target).toBe("stopGate")
  })

  it("converges both verified paths on the shared tail through okN passthroughs", () => {
    // test must NOT be a direct branch target (a gate failure would skip it);
    // it converges via the ok1/ok2 flow.set passthroughs.
    expect(
      edgesTo("test")
        .map((e) => e.source)
        .sort()
    ).toEqual(["ok1", "ok2"])
    const okKinds = REFACTOR_PIPELINE_TEMPLATE.nodes
      .filter((n) => n.id === "ok1" || n.id === "ok2")
      .map((n) => n.type)
    expect(okKinds).toEqual(["flow.set", "flow.set"])
  })

  it("ends every give-up path on a stop node that FAILS the run", () => {
    // The old give-up leaf was a flow.set, which completes — so a run that
    // could not build was recorded as a success.
    const stops = REFACTOR_PIPELINE_TEMPLATE.nodes.filter((n) => n.type === PIPELINE_STOP)
    expect(stops.map((n) => n.id).sort()).toEqual(
      ["stopChanges", "stopDirty", "stopGate", "stopRejected", "stopSnapshot", "stopSummary"].sort()
    )
    for (const n of stops) {
      expect(edgesFrom(n.id)).toHaveLength(0)
      expect(String((n.data.params as { reason?: string }).reason).length).toBeGreaterThan(20)
    }
    expect(REFACTOR_PIPELINE_TEMPLATE.nodes.some((n) => n.id === "failnote")).toBe(false)
    expect(REFACTOR_PIPELINE_TEMPLATE.edges.some((e) => e.target === "trigger")).toBe(false)
  })

  it("refuses to start on a dirty working tree", () => {
    expect(edgesFrom("trigger").map((e) => e.target)).toEqual(["clean"])
    const clean = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "clean")
    expect(clean?.data.params).toMatchObject({ command: CLEAN_TREE_CHECK, onFailure: "branch" })
    const fromClean = edgesFrom("clean")
    expect(fromClean.find((e) => e.sourceHandle === "success")?.target).toBe("analyze")
    expect(fromClean.find((e) => e.sourceHandle === "failure")?.target).toBe("stopDirty")
  })

  it("hands the read-only reviewer the diff, since it holds no Bash to run git", () => {
    expect(edgesFrom("cover").map((e) => e.target)).toEqual(["diff"])
    expect(edgesFrom("diff").map((e) => e.target)).toEqual(["review"])
    const diff = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "diff")
    expect(diff?.data.params).toMatchObject({ command: REVIEW_DIFF_COMMAND, onFailure: "throw" })
    const review = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "review")
    expect(String(review?.data.params?.prompt)).toContain("{{ $node['diff'].output }}")
    for (const role of ["analyst", "architect", "reviewer"]) {
      const character = REFACTOR_ROLE_PACK.characters.find((c) => c.localId === role)
      expect(character?.allowedTools).toEqual(READ_TOOLS)
    }
    expect(READ_TOOLS).not.toContain("Bash")
  })

  it("only reaches docs + commit when the reviewer's verdict is APPROVE", () => {
    expect(edgesFrom("review").map((e) => e.target)).toEqual(["verdict"])
    const verdict = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "verdict")!
    expect(verdict.type).toBe("flow.branch")
    expect(verdict.typeVersion).toBe(2)
    const fromVerdict = edgesFrom("verdict")
    expect(fromVerdict.find((e) => e.sourceHandle === "true")?.target).toBe("doc")
    expect(fromVerdict.find((e) => e.sourceHandle === "false")?.target).toBe("stopChanges")
    // The handles the edges use are the ones the editor/orchestrator emit.
    expect(outputHandlesFor({ kind: "flow.branch", params: {} })?.map((h) => h.id)).toEqual([
      "true",
      "false",
    ])
  })

  it("evaluates the verdict condition fail-closed", () => {
    const verdict = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "verdict")!
    const group = (
      verdict.data.params as { conditions: Parameters<typeof evaluateConditionGroup>[0] }
    ).conditions
    const decide = (text: string) =>
      evaluateConditionGroup(
        resolveDeep(group, {
          upstream: { review: { text, approved: reviewerApproved(text) } },
          trigger: manualTrigger,
          params: {},
          staticData: {},
        })
      )
    expect(decide("Looks good.\nVERDICT: APPROVE")).toBe(true)
    expect(decide(`Blocking: nil deref.\n${REQUEST_CHANGES_VERDICT}`)).toBe(false)
    expect(decide("I would approve this.")).toBe(false)
    expect(decide("VERDICT: APPROVE\nVERDICT: REQUEST CHANGES")).toBe(false)
    expect(decide("verdict: approve")).toBe(false)
    expect(decide("VERDICT: APPROVED")).toBe(false)
    expect(decide("I cannot give VERDICT: APPROVE yet.")).toBe(false)
    expect(decide("VERDICT: APPROVE\nFurther changes are needed.")).toBe(false)
    expect(decide("VERDICT: APPROVE\nVERDICT: APPROVE")).toBe(false)
  })

  it("interpolates a complete captured fingerprint only after the Host accepts all three object ids", () => {
    const byId = Object.fromEntries(REFACTOR_PIPELINE_TEMPLATE.nodes.map((node) => [node.id, node]))
    const { conditions } = byId.checkSnapshot.data.params as {
      conditions: Parameters<typeof evaluateConditionGroup>[0]
    }
    const resolve = <T>(input: T, output: string, outputTruncated = false) =>
      resolveDeep(input, {
        upstream: { snapshot: { output, outputTruncated } },
        trigger: manualTrigger,
        params: {},
        staticData: {},
      })
    for (const size of [40, 64]) {
      const ids = ["a", "b", "c"].map((c) => c.repeat(size)).join(" ")
      expect(evaluateConditionGroup(resolve(conditions, ids))).toBe(true)
      expect(evaluateConditionGroup(resolve(conditions, ids, true))).toBe(false)
      expect(resolve(COMMIT_COMMAND, ids)).toContain(`refactor '${ids}'`)
      for (const bad of ["", ids.slice(1), `${ids} extra`, `${ids}`.replace(" ", "\\n")]) {
        expect(evaluateConditionGroup(resolve(conditions, bad))).toBe(false)
      }
    }
  })

  it("puts a human approval, showing the files, between the reviewer and the commit", () => {
    expect(edgesFrom("doc").map((e) => e.target)).toEqual(["snapshot"])
    expect(edgesFrom("snapshot").map((e) => e.target)).toEqual(["checkSnapshot"])
    expect(edgesFrom("checkSnapshot").find((e) => e.sourceHandle === "true")?.target).toBe(
      "summary"
    )
    expect(edgesFrom("checkSnapshot").find((e) => e.sourceHandle === "false")?.target).toBe(
      "stopSnapshot"
    )
    expect(edgesFrom("summary").map((e) => e.target)).toEqual(["checkSummary"])
    expect(edgesFrom("checkSummary").find((e) => e.sourceHandle === "true")?.target).toBe(
      "approve"
    )
    expect(edgesFrom("checkSummary").find((e) => e.sourceHandle === "false")?.target).toBe(
      "stopSummary"
    )
    expect(edgesTo("approve").map((e) => e.source)).toEqual(["checkSummary"])
    const approve = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "approve")!
    expect(approve.type).toBe("action.approval.request")
    expect(String((approve.data.params as { message?: string }).message)).toContain(
      "$node['summary'].output"
    )
    expect((approve.data.params as { onTimeout?: string }).onTimeout).toBe("reject")
    const fromApprove = edgesFrom("approve")
    expect(fromApprove.find((e) => e.sourceHandle === "approved")?.target).toBe("commit")
    expect(fromApprove.find((e) => e.sourceHandle === "rejected")?.target).toBe("stopRejected")
    expect(edgesTo("commit").map((e) => e.source)).toEqual(["approve"])
  })

  it("stages only what the run changed, never `git add -A`", () => {
    const commit = REFACTOR_PIPELINE_TEMPLATE.nodes.find((n) => n.id === "commit")!
    const command = String((commit.data.params as { command?: string }).command)
    expect(command).toBe(COMMIT_COMMAND)
    expect(command).not.toMatch(/git add (-A|--all|\.)(\s|$)/)
    expect(command).toContain("git --literal-pathspecs add --pathspec-from-file=")
    expect(command).toContain("GIT_INDEX_FILE")
    expect(command).toContain("$node['snapshot'].output")
    expect(command).toContain("--exclude-standard")
  })

  it("drives every agent step through the plugin's agent.turn node, scoped to repoPath", () => {
    const turns = REFACTOR_PIPELINE_TEMPLATE.nodes.filter((n) => n.type === AGENT_TURN)
    expect(turns.length).toBeGreaterThanOrEqual(6)
    for (const n of turns) {
      const params = n.data.params as { role?: string; cwd?: string }
      expect(params.role).toBeDefined()
      expect(params.cwd).toBe("{{ $vars.repoPath }}")
    }
  })

  it("requires both plugin node kinds it uses", () => {
    expect(REFACTOR_PIPELINE_TEMPLATE.requires?.pluginNodeKinds).toEqual([
      AGENT_TURN,
      PIPELINE_STOP,
    ])
  })

  it("is a graph the host validator accepts (legal DAG, no illegal cycle)", () => {
    const { nodes, edges, settings = {} } = REFACTOR_PIPELINE_TEMPLATE
    const result = validateGraphIntegrity({ nodes, edges, settings } as unknown as Parameters<
      typeof validateGraphIntegrity
    >[0])
    expect(result.errors).toEqual([])
  })
})

describe("REFACTOR_PIPELINE_TEMPLATE requires resolution", () => {
  const db = createDbTestFixture()
  const language = useSettingsStore.getState().language
  beforeAll(db.initialize)
  beforeEach(db.restore)
  afterAll(db.dispose)

  const entries = manifestJson.workflows.nodes.map((node) => ({
    ...node,
    kind: nodeKind(node.kind),
    pluginId: PLUGIN_ID,
  })) as unknown as Array<Parameters<typeof addPluginCatalogEntry>[0]>

  afterEach(() => {
    useSettingsStore.setState({ language })
    for (const entry of entries) removePluginCatalogEntry(entry.kind, entry.typeVersion)
  })

  async function install() {
    for (const entry of entries) addPluginCatalogEntry(entry)
    const catalog = new TemplateCatalog()
    await registerLegacyPluginTemplateCompatibility({
      pluginId: PLUGIN_ID,
      workflows: [REFACTOR_PIPELINE_TEMPLATE],
      catalog,
    })
    const definition = catalog.get(`${PLUGIN_ID}:${REFACTOR_PIPELINE_TEMPLATE.id}`)!
    const adapter = createWorkflowTemplateAdapter(createProductionTemplatePorts().workflow)
    const plan = await adapter.preflight({ definition, bindings: {}, platform: "desktop" })
    const result = await adapter.instantiate({ definition, plan, idempotencyKey: "go" })
    const row = await getWorkflow(result.resources[0].id)
    if (!row) throw new Error("Workflow was not installed")
    return row
  }

  it.each(["en", "zh-CN"] as const)(
    "saves an editable %s approval with the complete proposal",
    async (language) => {
      useSettingsStore.setState({ language })
      const row = await install()
      const approve = row.nodes.find((node) => node.id === "approve")!
      expect(approve.data.params).not.toHaveProperty("approvalDefaults")
      const repoPath = "/workspace/示例 app"
      const snapshot = ["a", "b", "c"].map((letter) => letter.repeat(40)).join(" ")
      const patch = "diff --git a/a.go b/a.go\n- before\n+ {{ $vars.repoPath }}\n"
      const check = row.nodes.find((node) => node.id === "checkSummary")!
      expect(check.type).toBe("flow.branch")
      const { conditions } = check.data.params as {
        conditions: Parameters<typeof evaluateConditionGroup>[0]
      }
      const canAsk = (summary: { output: string; outputTruncated?: boolean }) =>
        evaluateConditionGroup(
          resolveDeep(conditions, {
            upstream: { summary },
            trigger: manualTrigger,
            params: {},
            staticData: {},
          })
        )
      expect(canAsk({ output: patch, outputTruncated: false })).toBe(true)
      expect(canAsk({ output: patch, outputTruncated: true })).toBe(false)
      expect(canAsk({ output: patch })).toBe(false)
      expect(canAsk({ output: "", outputTruncated: false })).toBe(false)
      const resolved = resolveDeep(approve.data.params, {
        upstream: { snapshot: { output: snapshot }, summary: { output: patch } },
        trigger: manualTrigger,
        params: {},
        staticData: {},
        variables: { repoPath },
      })
      const copy = manifestJson.i18n.locales[language]
      expect(resolved).toEqual({
        title: copy["approval.title"],
        message: `${copy["approval.repo"]} ${repoPath}\n${copy["approval.identifiers"]}\n${snapshot}\n\n${patch}`,
        timeoutMs: 86_400_000,
        onTimeout: "reject",
      })
    }
  )

  it("validates on installation and after the editor round trip", async () => {
    const row = await install()
    const rf = workflowToReactFlow(row)
    const saved = reactFlowToWorkflow(row, rf.nodes, rf.edges, rf.viewport)
    expect([validateWorkflow(row), validateWorkflow(saved)]).toMatchObject([
      { ok: true },
      { ok: true },
    ])
  })

  it("reserves time for the advertised approval window in addition to execution", async () => {
    const row = await install()
    const approve = row.nodes.find((node) => node.id === "approve")!
    expect(approve.data.params).toMatchObject({ timeoutMs: 86_400_000, onTimeout: "reject" })
    expect(row.settings.timeoutMs).toBeGreaterThanOrEqual(86_400_000 + 7 * 600_000)
    expect(row.settings.riskGating).toBe(true)
  })

  it("warns when the plugin's nodes are not in the catalog", () => {
    const result = validateWorkflowTemplateRequires(REFACTOR_PIPELINE_TEMPLATE)
    expect(result.ok).toBe(false)
    expect(result.warnings.some((w) => w.code === "missing-plugin-node")).toBe(true)
  })

  it("resolves once both plugin nodes are registered in the catalog", () => {
    for (const entry of entries) addPluginCatalogEntry(entry)
    const result = validateWorkflowTemplateRequires(REFACTOR_PIPELINE_TEMPLATE)
    expect(result.warnings).toEqual([])
    expect(result.ok).toBe(true)
  })
})

describe("REFACTOR_PIPELINE_TEMPLATE upstream references", () => {
  const byId = Object.fromEntries(REFACTOR_PIPELINE_TEMPLATE.nodes.map((n) => [n.id, n]))

  // The runtime stores a node's RAW executor output at `upstream[id]`
  // (orchestrator.ts `stepOutputs.set(stepId, result.output)`; expression.ts
  // `scope.upstream[head.id]`). A `.out.` wrapper resolves to undefined, and
  // `interpolate` renders undefined as "" — so a stale `.out.` path silently
  // feeds an EMPTY prompt to a multi-minute agent turn and the run still
  // reports success. Pin the shapes each producer actually emits:
  //   agent.turn            -> { text, messageId, characterId, role, sessionId }
  //   action.system.terminal -> { exitCode, output, outputTruncated, sessionId, command }
  it("never uses a `.out.` wrapper in any prompt expression", () => {
    for (const node of REFACTOR_PIPELINE_TEMPLATE.nodes) {
      const params = JSON.stringify(node.data?.params ?? {})
      expect(params).not.toContain(".out.")
    }
  })

  it("reads agent.turn text and terminal output off the raw upstream shape", () => {
    expect(String(byId.plan.data.params?.prompt)).toContain("$node['analyze'].text")
    expect(String(byId.refactor.data.params?.prompt)).toContain("$node['plan'].text")
    expect(String(byId.fix1.data.params?.prompt)).toContain("$node['gate1'].output")
  })
})
