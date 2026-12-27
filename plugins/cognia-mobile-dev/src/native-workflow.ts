import {
  defineWorkflowNode,
  type PluginContext,
  type PluginNodeDef,
  type StepExecutionContext,
  type VisualWorkflow,
  type WorkflowNodeKind,
} from "@cognia/plugin-sdk"
import type { Binding, MobileRuntime } from "./runtime"
import type { QaExecution, QaReport, QaStep } from "./qa-scenarios"
import { selector, type Selector } from "./qa"
import { parseEnvironmentOperation } from "./device-environment"
import raw from "../plugin.json"
type NativeKind =
  | "action.build"
  | "action.observe"
  | "action.find"
  | "action.tap"
  | "action.wait"
  | "action.assert"
  | "action.screenshot"
  | "action.environment"
type Condition = "present" | "absent" | "unique"
type Operation = {
  kind: NativeKind
  params: Record<string, unknown>
  label: string
  qaIndex?: number
  nodeId?: string
}
type StepReceipt = {
  stepId: string
  kind: NativeKind
  status: "passed" | "dispatched" | "unverified" | "failed" | "cancelled"
  output?: unknown
  error?: string
}
type NativeReceipt = {
  workflowId: string
  nativeRunId: string
  device: Binding
  hostStatus: string
  verdict: "passed" | "unverified" | "failed" | "cancelled"
  steps: StepReceipt[]
  error?: string
  nativeRunIdConfirmed: boolean
  nativeAdmissionConfirmed: boolean
}
type Lease = {
  id: string
  workflowId: string
  session: string
  device: Binding
  epoch: string
  grant?: string
  project?: NonNullable<ReturnType<MobileRuntime["flows"]["project"]>>
  operations: Operation[]
  ids: string[]
  next: number
  admitted: boolean
  failed: boolean
  ctrl: AbortController
  inFlight?: Promise<unknown>
  receipts: StepReceipt[]
  proof?: { stepId: string; nonce: string }
  checked: boolean
  qa?: QaExecution
  images: Map<string, { mimeType: string; data: string; byteLength: number }>
  observations: Map<string, unknown>
}
type Review = {
  id: string
  workflowId: string
  name: string
  signature: string
  operations: Operation[]
  triggerId: string
  device: Binding
  epoch: string
  project?: NonNullable<ReturnType<MobileRuntime["flows"]["project"]>>
}
const pluginId = "cognia-mobile-dev"
const supported = new Set<NativeKind>([
  "action.build",
  "action.observe",
  "action.find",
  "action.tap",
  "action.wait",
  "action.assert",
  "action.screenshot",
  "action.environment",
])
const key = (kind: NativeKind) => (pluginId + "." + kind) as WorkflowNodeKind
const typed = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x)
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v))
function stable(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]"
  if (typed(v))
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stable(v[k]))
        .join(",") +
      "}"
    )
  return JSON.stringify(v) ?? "null"
}
function plainText(v: unknown) {
  if (typeof v !== "string" || v.includes("{{") || v.includes("}}"))
    throw Error(
      "Use a static literal mobile selector; graph expressions are not supported for live-device actions",
    )
  return v
}
function exactKeys(p: Record<string, unknown>, keys: string[]) {
  if (Object.keys(p).some((k) => !keys.includes(k))) throw Error("Unsupported node parameters")
}
function readCondition(value: unknown): Condition {
  if (value !== "present" && value !== "absent" && value !== "unique")
    throw Error("Choose a supported condition")
  return value
}
function operation(kind: NativeKind, params: unknown, label?: string): Operation {
  if (!supported.has(kind) || !typed(params)) throw Error("Unsupported mobile workflow node")
  const p = params
  if (kind === "action.build" || kind === "action.observe" || kind === "action.screenshot") {
    exactKeys(p, [])
    return { kind, params: {}, label: label ?? kind }
  }
  if (kind === "action.environment") {
    exactKeys(p, ["operation"])
    const parsed = parseEnvironmentOperation(p.operation)
    return { kind, params: { operation: copy(parsed) }, label: label ?? kind }
  }
  const condition = kind === "action.assert" || kind === "action.wait"
  exactKeys(p, [
    "selectorKind",
    "value",
    ...(condition ? ["condition"] : []),
    ...(kind === "action.wait" ? ["timeoutMs"] : []),
  ])
  const q = selector(p.selectorKind, plainText(p.value))
  const normalized: Record<string, unknown> = { selectorKind: q.kind, value: q.value }
  if (condition) normalized.condition = readCondition(p.condition)
  if (kind === "action.wait") {
    const timeout = p.timeoutMs ?? 12000
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1000 ||
      timeout > 45000
    )
      throw Error("Condition timeout must be 1–45 seconds")
    normalized.timeoutMs = timeout
  }
  return { kind, params: normalized, label: label ?? kind }
}
const conditionMet = (c: Condition, n: number) =>
  c === "unique" ? n === 1 : c === "present" ? n > 0 : n === 0
function fromQa(step: QaStep, index: number): Operation {
  const kind = ("action." + step.kind) as NativeKind
  const params =
    step.kind === "screenshot"
      ? {}
      : step.kind === "tap"
        ? { selectorKind: step.selector.kind, value: step.selector.value }
        : {
            selectorKind: step.selector.kind,
            value: step.selector.value,
            condition: step.condition,
            ...(step.kind === "wait" ? { timeoutMs: step.timeoutMs ?? 10000 } : {}),
          }
  return { ...operation(kind, params, "QA " + (index + 1) + " · " + step.kind), qaIndex: index }
}
function same(a: Binding, b: Binding | undefined) {
  return !!b && a.id === b.id && a.platform === b.platform && a.port === b.port
}
function fail(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
/** A deliberately small authoring boundary for live devices: only a straight
 * chain of known mobile nodes and one manual trigger. No dynamic expressions,
 * pin/cache values, disabled nodes, loops, arbitrary tools, or retry overrides. */
export function readEditorWorkflow(w: VisualWorkflow): {
  operations: Operation[]
  triggerId: string
  signature: string
} {
  if (
    w.schemaVersion !== 2 ||
    !w.id ||
    w.nodes.length < 2 ||
    (w.pinData && Object.keys(w.pinData).length)
  )
    throw Error("Use a live, unpinned linear mobile workflow")
  const ids = new Set(w.nodes.map((n) => n.id))
  if (ids.size !== w.nodes.length) throw Error("Graph has duplicate node IDs")
  const manual = w.nodes.filter((n) => n.type === "trigger.manual")
  if (manual.length !== 1) throw Error("Use exactly one manual trigger")
  for (const n of w.nodes) {
    if (
      n.parentId ||
      n.data.disabled ||
      (n.data.credentialRefs && Object.keys(n.data.credentialRefs).length) ||
      n.typeVersion !== 1
    )
      throw Error(
        "Containers, disabled nodes, credentials and unsupported node versions are not allowed",
      )
    if (
      (n.type !== "trigger.manual" &&
        !supported.has(String(n.type).slice(pluginId.length + 1) as NativeKind)) ||
      (n.type !== "trigger.manual" && !n.type.startsWith(pluginId + "."))
    )
      throw Error("Only this plugin's live mobile workflow nodes can be bound here")
  }
  const outgoing = new Map<string, string>(),
    incoming = new Set<string>()
  for (const e of w.edges) {
    if (
      !ids.has(e.source) ||
      !ids.has(e.target) ||
      e.source === e.target ||
      outgoing.has(e.source) ||
      incoming.has(e.target) ||
      (e.data?.kind && e.data.kind !== "default") ||
      e.sourceHandle === "error"
    )
      throw Error("Only a linear non-branching mobile workflow is supported")
    outgoing.set(e.source, e.target)
    incoming.add(e.target)
  }
  if (incoming.has(manual[0].id)) throw Error("Manual trigger must start the chain")
  const visited = new Set<string>([manual[0].id]),
    ops: Operation[] = []
  let next = outgoing.get(manual[0].id)
  while (next) {
    if (visited.has(next)) throw Error("Workflow loop is not authorized")
    visited.add(next)
    const n = w.nodes.find((row) => row.id === next)!
    const kind = n.type.slice(pluginId.length + 1) as NativeKind
    ops.push({ ...operation(kind, n.data.params, n.data.label), nodeId: n.id })
    next = outgoing.get(next)
  }
  if (visited.size !== ids.size || !ops.length)
    throw Error("Every mobile node must be on the single manual chain")
  return {
    operations: ops,
    triggerId: manual[0].id,
    signature: stable({ id: w.id, triggerId: manual[0].id, ops }),
  }
}
function makeGraph(lease: Lease, name: string, triggerId: string): VisualWorkflow {
  const now = Date.now(),
    nodes: VisualWorkflow["nodes"] = [
      {
        id: triggerId,
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Manual run", params: {} },
      },
    ]
  const edges: VisualWorkflow["edges"] = []
  lease.operations.forEach((op, i) => {
    const id = lease.ids[i]
    nodes.push({
      id,
      type: key(op.kind),
      typeVersion: 1,
      position: { x: 280 * (i + 1), y: 0 },
      data: {
        label: op.label,
        params: copy(op.params),
        errorHandling: {
          retry: { maxRetries: 0, retryIntervalMs: 0, backoff: "fixed" },
          onError: "fail",
        },
      },
    })
    edges.push({
      id: "mobile-edge-" + i,
      source: i === 0 ? triggerId : lease.ids[i - 1],
      target: id,
      data: { kind: "default" },
    })
  })
  const timeoutMs = lease.operations.reduce(
    (sum, op) =>
      sum +
      (op.kind === "action.build" ? 1800000 : op.kind === "action.environment" ? 300000 : 120000),
    60000,
  )
  if (timeoutMs > 24 * 60 * 60_000)
    throw Error("Graph exceeds the Host Workflow wall-clock limit; split it explicitly")
  return {
    id: lease.workflowId,
    schemaVersion: 2,
    name: name.slice(0, 120) || "Mobile Dev native run",
    createdAt: now,
    updatedAt: now,
    nodes,
    edges,
    settings: {
      errorPolicy: "stop",
      riskGating: true,
      timeoutMs,
      concurrency: 1,
      maxConcurrency: 1,
      retryDefaults: { attempts: 1, baseMs: 0, backoff: "fixed" },
      onFailure: { runCatchNodes: false, notify: false },
    },
  }
}
export class MobileWorkflowController {
  private leases = new Map<string, Lease>()
  private bySession = new Map<string, Lease>()
  private previous = new Map<
    string,
    { report: NativeReceipt; images: Lease["images"]; observations: Lease["observations"] }
  >()
  private reviews = new Map<string, Review>()
  private closed = false
  constructor(
    private runtime: MobileRuntime,
    private host: PluginContext["workflow"],
    private navigate?: () => unknown,
  ) {}
  openLibrary() {
    return this.navigate?.()
  }
  private binding(s: string) {
    const d = this.runtime.status(s),
      epoch = this.runtime.bindingGeneration(s)
    if (this.closed || !d || !epoch) throw Error("Bind this chat's exact virtual device first")
    return { device: { ...d }, epoch }
  }
  private available(s: string) {
    if (this.closed || this.bySession.has(s) || this.runtime.nativeReserved(s))
      throw Error("Another native Workflow is active")
  }
  status(s: string) {
    const a = this.bySession.get(s)
    if (a)
      return {
        nativeRunId: a.id,
        workflowId: a.workflowId,
        device: a.device,
        active: true,
        hostStatus: a.admitted ? "running" : "requested",
        nativeAdmissionConfirmed: a.admitted,
        executed: a.receipts.length,
        total: a.operations.length,
        steps: copy(a.receipts),
      }
    const r = this.previous.get(s)?.report
    return r ? copy(r) : null
  }
  cancel(s: string, runId?: string) {
    const a = this.bySession.get(s)
    if (!a || (runId && a.id !== runId)) return false
    a.ctrl.abort()
    if (a.qa) this.runtime.qa.cancel(s)
    return true
  }
  image(s: string, runId: string, stepId: string) {
    const p = this.previous.get(s),
      a = this.bySession.get(s)
    const image = (
      a?.id === runId ? a.images : p?.report.nativeRunId === runId ? p.images : undefined
    )?.get(stepId)
    if (!image) throw Error("No screenshot from this exact workflow run and step")
    return { ...image }
  }
  observation(s: string, runId: string, stepId: string) {
    const p = this.previous.get(s),
      a = this.bySession.get(s)
    const evidence = (
      a?.id === runId
        ? a.observations
        : p?.report.nativeRunId === runId
          ? p.observations
          : undefined
    )?.get(stepId)
    if (evidence === undefined) throw Error("No observation from this exact workflow run and step")
    return copy(evidence)
  }
  dispose() {
    this.closed = true
    for (const a of this.leases.values()) {
      a.ctrl.abort()
      if (a.qa) this.runtime.qa.cancel(a.session)
    }
    this.reviews.clear()
    this.previous.clear()
  }
  previewEditor(s: string, id: string) {
    this.available(s)
    const d = this.binding(s)
    if (!id.trim()) throw Error("Enter the exact open Workflow editor ID")
    const resolution = this.host.resolveEditor(id.trim())
    if (!resolution.ok || resolution.editor.workflowId !== id.trim())
      throw Error("The exact Workflow editor is not open")
    const graph = readEditorWorkflow(resolution.editor.workflow),
      project = this.runtime.flows.project(s)
    if (
      graph.operations.some((v) => v.kind === "action.build") &&
      (!project || project.device !== d.device.id)
    )
      throw Error("Confirm the native build project in this chat first")
    const review: Review = {
      id: crypto.randomUUID(),
      workflowId: resolution.editor.workflowId,
      name: resolution.editor.workflow.name,
      signature: graph.signature,
      operations: graph.operations,
      triggerId: graph.triggerId,
      ...d,
      project,
    }
    this.reviews.set(s, review)
    return copy({
      reviewId: review.id,
      workflowId: review.workflowId,
      name: review.name,
      device: review.device,
      project: review.project,
      steps: review.operations,
    })
  }
  async runEditor(s: string, reviewId: string, signal?: AbortSignal) {
    this.available(s)
    const review = this.reviews.get(s)
    if (!review || review.id !== reviewId)
      throw Error("Review this exact graph for this chat first")
    const d = this.binding(s),
      p = this.runtime.flows.project(s)
    if (
      !same(review.device, d.device) ||
      review.epoch !== d.epoch ||
      (review.operations.some((v) => v.kind === "action.build") &&
        review.project?.bindingId !== p?.bindingId)
    )
      throw Error("Device or native build project changed since review")
    const resolution = this.host.resolveEditor(review.workflowId)
    if (
      !resolution.ok ||
      readEditorWorkflow(resolution.editor.workflow).signature !== review.signature
    )
      throw Error("Editor workflow changed; review the graph again")
    this.reviews.delete(s)
    const result = await this.runPlan(s, review.operations, review.name, {
      workflowId: review.workflowId,
      triggerId: review.triggerId,
      project: review.project,
      signal,
    })
    return result.report
  }
  async runBuildSmoke(
    s: string,
    bindingId: string,
    root: string,
    device: string,
    appId: string,
    signal?: AbortSignal,
  ) {
    this.available(s)
    const p = this.runtime.flows.project(s)
    if (
      !p ||
      p.bindingId !== bindingId ||
      p.root !== root ||
      p.device !== device ||
      p.appId !== appId
    )
      throw Error("Review exact native project binding before running Workflow")
    const ops: Operation[] = [
      operation("action.build", {}, "Build and launch"),
      operation("action.observe", {}, "Observe live UI"),
      operation("action.screenshot", {}, "Capture screen"),
    ]
    return (await this.runPlan(s, ops, "Mobile Build & Inspect", { project: p, signal })).report
  }
  async runScenario(
    s: string,
    id: string,
    revision: number,
    signal?: AbortSignal,
  ): Promise<QaReport> {
    this.available(s)
    const cursor = await this.runtime.qa.beginNative(s, id, revision, signal)
    return this.runQa(s, cursor, signal)
  }
  async runRetry(s: string, id: string, signal?: AbortSignal): Promise<QaReport> {
    this.available(s)
    const cursor = await this.runtime.qa.beginNativeRetry(s, id, signal)
    return this.runQa(s, cursor, signal)
  }
  private async runQa(s: string, cursor: QaExecution, signal?: AbortSignal) {
    try {
      const ops = cursor.planned.map((row) => fromQa(row.step, row.index))
      const result = await this.runPlan(s, ops, "Mobile QA · " + cursor.recipe.name, {
        qa: cursor,
        signal,
      })
      if (!result.qa) throw Error("Native QA report missing")
      return result.qa
    } catch (e) {
      // If preparation failed before a native run was admitted, no node executes.
      await cursor.finish({
        kind: "cognia-native",
        workflowId: "not-admitted",
        runId: "not-admitted",
        status: "failed",
        stepIds: [],
        error: fail(e),
      })
      throw e
    }
  }
  private async runPlan(
    s: string,
    ops: Operation[],
    name: string,
    opt: {
      qa?: QaExecution
      project?: Review["project"]
      signal?: AbortSignal
      workflowId?: string
      triggerId?: string
    },
  ) {
    this.available(s)
    const stamp = this.binding(s)
    if (opt.qa && (!same(opt.qa.device, stamp.device) || opt.qa.epoch !== stamp.epoch))
      throw Error("QA device changed before native admission")
    if (!ops.length) throw Error("No live workflow steps")
    const id = "run_mobile_" + crypto.randomUUID().replace(/-/g, ""),
      workflowId = opt.workflowId ?? "wf_mobile_" + crypto.randomUUID(),
      ctrl = new AbortController()
    const grant = opt.qa ? undefined : crypto.randomUUID()
    if (grant) this.runtime.reserveNativeWorkflow(s, grant)
    const lease: Lease = {
      id,
      workflowId,
      session: s,
      ...stamp,
      grant,
      project: opt.project,
      operations: copy(ops),
      ids: ops.map((op, i) => op.nodeId ?? "mobile-step-" + (i + 1)),
      next: 0,
      admitted: false,
      failed: false,
      ctrl,
      receipts: [],
      checked: false,
      qa: opt.qa,
      images: new Map(),
      observations: new Map(),
    }
    // A different chat / editor / recovery can know the public IDs but cannot
    // create this in-memory approval. Its exact approved step is one-use only.
    this.leases.set(id, lease)
    this.bySession.set(s, lease)
    const abort = () => ctrl.abort()
    const signals = [opt.signal, opt.qa?.signal].filter((x): x is AbortSignal => !!x)
    for (const signal of signals) {
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
    }
    try {
      let hostStatus = "failed",
        nativeRunIdConfirmed = false,
        error: string | undefined,
        qa: QaReport | undefined
      try {
        const triggerId = opt.triggerId ?? "mobile-trigger",
          workflow = makeGraph(lease, name, triggerId)
        const result = await this.host.runWorkflow({
          workflow,
          trigger: {
            workflowId,
            kind: "trigger.manual",
            triggerId,
            payload: { origin: "cognia-mobile-dev" },
            originAt: Date.now(),
          },
          runId: id,
          signal: ctrl.signal,
          honorPinData: false,
          onPersisted: (confirmed) => {
            if (confirmed === id) lease.admitted = true
            else ctrl.abort()
          },
        })
        nativeRunIdConfirmed = result?.runId === id
        if (!nativeRunIdConfirmed)
          throw Error("Host did not confirm the exact native Workflow run ID")
        hostStatus = result.status
        error = result.error?.message
      } catch (e) {
        error = fail(e)
        hostStatus = ctrl.signal.aborted ? "cancelled" : "failed"
      }
      if (hostStatus !== "succeeded") ctrl.abort()
      // A host timeout can return before a dispatched action has settled. Keep
      // the session lease until the actual pending adapter call is done.
      if (lease.inFlight) await lease.inFlight.catch(() => {})
      const complete =
        lease.admitted &&
        lease.next === ops.length &&
        !lease.failed &&
        lease.receipts.length === ops.length
      let verdict: NativeReceipt["verdict"] =
        hostStatus === "cancelled"
          ? "cancelled"
          : hostStatus !== "succeeded" || !nativeRunIdConfirmed || !complete
            ? "failed"
            : lease.checked
              ? "passed"
              : "unverified"
      if (hostStatus === "succeeded" && !complete)
        error ??=
          "Native scheduler did not execute every approved live node; cached/skipped output is not a receipt"
      if (opt.qa) {
        qa = await opt.qa.finish({
          kind: "cognia-native",
          workflowId,
          runId: id,
          status: hostStatus,
          stepIds: lease.ids,
          error,
        })
        verdict = qa.status
        if (!complete && hostStatus === "succeeded") verdict = "failed"
      }
      const report: NativeReceipt = {
        workflowId,
        nativeRunId: id,
        device: stamp.device,
        hostStatus,
        verdict,
        steps: copy(lease.receipts),
        error,
        nativeRunIdConfirmed,
        nativeAdmissionConfirmed: lease.admitted,
      }
      if (!this.closed)
        this.previous.set(s, {
          report: copy(report),
          images: lease.images,
          observations: lease.observations,
        })
      return { report, qa }
    } finally {
      this.leases.delete(id)
      if (this.bySession.get(s) === lease) this.bySession.delete(s)
      for (const signal of signals) signal.removeEventListener("abort", abort)
      if (grant) this.runtime.releaseNativeWorkflow(s, grant)
    }
  }
  private verify(lease: Lease) {
    if (
      this.closed ||
      lease.ctrl.signal.aborted ||
      lease.failed ||
      !same(lease.device, this.runtime.status(lease.session)) ||
      lease.epoch !== this.runtime.bindingGeneration(lease.session)
    )
      throw Error("Live mobile workflow authorization expired or device changed")
    if (
      lease.operations.some((op) => op.kind === "action.build") &&
      lease.project?.bindingId !== this.runtime.flows.project(lease.session)?.bindingId
    )
      throw Error("Native build target changed; no operation dispatched")
  }
  async execute(kind: NativeKind, ctx: StepExecutionContext) {
    const lease = this.leases.get(ctx.runId)
    if (
      !lease ||
      !lease.admitted ||
      lease.workflowId !== ctx.workflowId ||
      ctx.trigger.workflowId !== lease.workflowId
    )
      throw Error(
        "MOBILE_WORKFLOW_LEASE_REQUIRED: review and run this graph in the bound Mobile Dev panel",
      )
    this.verify(lease)
    const index = lease.next,
      op = lease.operations[index],
      id = lease.ids[index]
    if (
      lease.inFlight ||
      !op ||
      kind !== op.kind ||
      id !== ctx.stepId ||
      ctx.iteration ||
      (ctx.stepKey && ctx.stepKey !== id) ||
      stable(ctx.params) !== stable(op.params)
    )
      throw Error("Native mobile node is not the exact next approved step")
    if (lease.proof) {
      const pred = ctx.upstream[lease.proof.stepId]
      if (!typed(pred) || pred.mobileReceipt !== lease.proof.nonce)
        throw Error("Previous live mobile node receipt missing")
    }
    const stop = () => lease.ctrl.abort()
    if (ctx.signal.aborted) stop()
    else ctx.signal.addEventListener("abort", stop, { once: true })
    const task = (async () => {
      try {
        this.verify(lease)
        let output: unknown,
          status: StepReceipt["status"] = "passed"
        if (lease.qa) {
          const row = await lease.qa.executeStep(op.qaIndex!, ctx.signal)
          status =
            row.status === "dispatched"
              ? "dispatched"
              : row.status === "passed"
                ? "passed"
                : row.status === "cancelled"
                  ? "cancelled"
                  : "failed"
          output = {
            qaRunId: lease.qa.runId,
            index: row.index,
            status: row.status,
            message: row.message,
            evidence: row.evidence,
          }
          if (status === "failed" || status === "cancelled") throw Error(row.message)
        } else ({ output, status } = await this.perform(lease, op, ctx))
        this.verify(lease)
        const receipt = { stepId: id, kind, status, output }
        lease.receipts.push(receipt)
        lease.next++
        lease.proof = { stepId: id, nonce: crypto.randomUUID() }
        // Only typed receipts go into native Workflow history; raw images/AX are
        // held by the same chat and explicitly retrieved through separate tools.
        return { output: { ...receipt, mobileReceipt: lease.proof.nonce } }
      } catch (e) {
        lease.failed = true
        lease.receipts.push({
          stepId: id,
          kind,
          status: lease.ctrl.signal.aborted ? "cancelled" : "failed",
          error: fail(e),
        })
        throw e
      } finally {
        ctx.signal.removeEventListener("abort", stop)
      }
    })()
    lease.inFlight = task
    try {
      return await task
    } finally {
      if (lease.inFlight === task) lease.inFlight = undefined
    }
  }
  private async perform(
    l: Lease,
    op: Operation,
    ctx: StepExecutionContext,
  ): Promise<{ output: unknown; status: StepReceipt["status"] }> {
    const s = l.session,
      token = l.grant!
    if (!token) throw Error("Missing private mobile run grant")
    const signal = l.ctrl.signal
    switch (op.kind) {
      case "action.build": {
        const id = this.runtime.startBuild(s, token)
        l.checked = false
        const cancel = () => {
          if (
            this.runtime.flows.snapshot(s, false)?.id === id &&
            this.runtime.flows.snapshot(s, false)?.state === "running"
          )
            this.runtime.flows.cancel(s)
        }
        if (signal.aborted) cancel()
        else signal.addEventListener("abort", cancel, { once: true })
        try {
          await this.runtime.flows.wait(s)
          const job = this.runtime.flows.snapshot(s, false)
          if (!job || job.id !== id || !["verified", "launched-unverified"].includes(job.state))
            throw Error(job?.evidence ?? "Native build/launch failed")
          return {
            output: {
              buildRunId: id,
              appId: job.appId,
              state: job.state,
              artifact: job.artifact,
              evidence: job.evidence,
            },
            status: job.state === "verified" ? "passed" : "unverified",
          }
        } finally {
          signal.removeEventListener("abort", cancel)
        }
      }
      case "action.observe": {
        const value = await this.runtime.observe(s, token)
        if (value.device.id !== l.device.id) throw Error("Wrong device observation")
        l.observations.set(ctx.stepId, value)
        return {
          output: { device: l.device.id, evidence: "live tree captured; retrieve separately" },
          status: "passed",
        }
      }
      case "action.screenshot": {
        const img = await this.runtime.screenshot(s, false, token)
        if (!img.data || img.byteLength <= 0) throw Error("No image bytes")
        l.images.set(ctx.stepId, img)
        return {
          output: { device: l.device.id, mimeType: img.mimeType, byteLength: img.byteLength },
          status: "passed",
        }
      }
      case "action.environment": {
        l.checked = false
        const output = await this.runtime.applyEnvironment(s, op.params.operation, signal, token)
        return { output, status: "unverified" }
      }
      case "action.tap": {
        l.checked = false
        const q = selector(op.params.selectorKind, op.params.value)
        const r = await this.runtime.tapMatch(s, q, signal, false, token)
        if (!r.dispatched) throw Error("Tap not confirmed; no retry")
        return { output: r, status: "dispatched" }
      }
      case "action.find": {
        const q = selector(op.params.selectorKind, op.params.value),
          r = await this.runtime.find(s, q, signal, false, token)
        if (r.device !== l.device.id) throw Error("Wrong device observation")
        l.observations.set(ctx.stepId, r)
        return { output: { device: r.device, count: r.count }, status: "passed" }
      }
      case "action.assert":
      case "action.wait": {
        const q = selector(op.params.selectorKind, op.params.value),
          condition = readCondition(op.params.condition)
        const value =
          op.kind === "action.wait"
            ? await this.runtime.waitFor(
                s,
                q,
                condition,
                Number(op.params.timeoutMs),
                signal,
                false,
                token,
              )
            : await this.runtime.find(s, q, signal, false, token)
        const n = value.count
        if (
          typeof n !== "number" ||
          !Number.isSafeInteger(n) ||
          n < 0 ||
          !conditionMet(condition, n) ||
          (op.kind === "action.wait" && !("satisfied" in value && value.satisfied === true))
        )
          throw Error("Live mobile condition not observed")
        l.checked = true
        return { output: { condition, count: n, selector: q }, status: "passed" }
      }
    }
  }
}
export function createMobileWorkflowNodes(controller: MobileWorkflowController): PluginNodeDef[] {
  const defs = raw.workflows.nodes as unknown as Array<Omit<PluginNodeDef, "execute">>
  return defs.map((d) =>
    defineWorkflowNode({ ...d, execute: (ctx) => controller.execute(d.kind as NativeKind, ctx) }),
  )
}
