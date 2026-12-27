import type { Binding } from "./runtime"
import { selector, type Selector } from "./qa"

export type QaCondition = "present" | "absent" | "unique"
export type QaStep =
  | { kind: "assert"; selector: Selector; condition: QaCondition }
  | { kind: "wait"; selector: Selector; condition: QaCondition; timeoutMs?: number }
  | { kind: "tap"; selector: Selector }
  | { kind: "screenshot" }
export type QaScenario = { id: string; name: string; revision: number; steps: QaStep[] }
export type QaImage = { mimeType: string; data: string; byteLength: number }
type Epoch = string | number
type Store = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<unknown>
}
type Runtime = {
  status(session: string): Binding | undefined
  bindingGeneration?(session: string): Epoch | undefined
  find(
    session: string,
    q: Selector,
    signal?: AbortSignal,
  ): Promise<{ count: number; device: string }>
  waitFor(
    session: string,
    q: Selector,
    want: QaCondition,
    ms: number,
    signal?: AbortSignal,
  ): Promise<{ satisfied: boolean; attempts: number; count?: number; lastCount?: number | null }>
  tapMatch(
    session: string,
    q: Selector,
    signal?: AbortSignal,
  ): Promise<{ dispatched: boolean; verified: boolean; method: string }>
  screenshot(session: string): Promise<QaImage>
}
export type QaEvidence = {
  count?: number | null
  attempts?: number
  condition?: QaCondition
  selector?: Selector
  method?: string
  mimeType?: string
  byteLength?: number
  artifact?: { runId: string; stepIndex: number; deviceId: string; capturedAt: number }
  delivery?: "accepted" | "unknown"
}
export type QaStepReport = {
  index: number
  kind: QaStep["kind"]
  step: QaStep
  status: "not-run" | "passed" | "dispatched" | "failed" | "cancelled" | "blocked"
  message: string
  startedAt?: number
  finishedAt?: number
  evidence?: QaEvidence
}
export type QaReport = {
  runId: string
  scenarioId: string
  scenarioName: string
  revision: number
  device: Binding
  scope: "scenario" | "read-only-retry"
  retryOf?: string
  startedAt: number
  finishedAt: number
  status: "passed" | "failed" | "cancelled" | "unverified"
  steps: QaStepReport[]
  engine?: {
    kind: "cognia-native"
    workflowId: string
    runId: string
    status: string
    stepIds: string[]
    error?: string
  }
}
export type QaExecution = {
  recipe: QaScenario
  device: Binding
  epoch?: Epoch
  runId: string
  signal: AbortSignal
  planned: Array<{ index: number; step: QaStep }>
  executeStep(index: number, signal?: AbortSignal): Promise<QaStepReport>
  finish(engine?: QaReport["engine"]): Promise<QaReport>
}
type SavedRun = {
  report: QaReport
  recipe: QaScenario
  epoch?: Epoch
  images: Map<number, QaImage>
}
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
function only(v: Record<string, unknown>, keys: string[]) {
  if (Object.keys(v).some((k) => !keys.includes(k))) throw Error("Unknown scenario field")
}
function nonempty(s: unknown, field: string): string {
  if (typeof s !== "string" || !s.trim() || /[\u0000-\u001f\u007f]/u.test(s))
    throw Error("Invalid " + field)
  return s
}
function parseStep(v: unknown): QaStep {
  if (!record(v)) throw Error("Expected a structured QA step")
  if (v.kind === "screenshot") {
    only(v, ["kind"])
    return { kind: "screenshot" }
  }
  if (v.kind !== "wait" && v.kind !== "tap" && v.kind !== "assert")
    throw Error("Unsupported QA step")
  if (!record(v.selector)) throw Error("Specify an exact selector")
  only(v.selector, ["kind", "value"])
  const s = selector(v.selector.kind, v.selector.value)
  if (v.kind === "tap") {
    only(v, ["kind", "selector"])
    return { kind: "tap", selector: s }
  }
  only(
    v,
    v.kind === "wait"
      ? ["kind", "selector", "condition", "timeoutMs"]
      : ["kind", "selector", "condition"],
  )
  const c = v.condition
  if (c !== "present" && c !== "absent" && c !== "unique") throw Error("Unknown QA condition")
  if (v.kind === "assert") return { kind: "assert", selector: s, condition: c }
  const ms = v.timeoutMs
  if (
    ms !== undefined &&
    (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1000 || ms > 45000)
  )
    throw Error("Condition timeout must be 1–45 seconds")
  return {
    kind: "wait",
    selector: s,
    condition: c,
    ...(typeof ms === "number" ? { timeoutMs: ms } : {}),
  }
}
export function parseQaScenario(v: unknown): Omit<QaScenario, "revision"> & { revision?: number } {
  if (!record(v)) throw Error("Expected a QA scenario")
  only(v, ["id", "name", "steps", "revision"])
  if (!Array.isArray(v.steps) || !v.steps.length) throw Error("Specify at least one scenario step")
  const rev = v.revision
  if (rev !== undefined && (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1))
    throw Error("Invalid scenario revision")
  return {
    id: nonempty(v.id, "scenario id"),
    name: nonempty(v.name, "scenario name"),
    steps: Array.from(v.steps, parseStep),
    ...(typeof rev === "number" ? { revision: rev } : {}),
  }
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const equal = (a: Binding, b: Binding | undefined) =>
  b !== undefined && a.id === b.id && a.platform === b.platform && a.port === b.port
function countOk(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}
const matches = (c: QaCondition, n: number) =>
  c === "absent" ? n === 0 : c === "unique" ? n === 1 : n > 0
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Session-local scenario definitions may be persisted. Screenshots and run evidence
 * stay private to that chat in memory; explicitly retrieving a frame is a separate action. */
export class QaScenarios {
  private volatile = new Map<string, { generation: number; items: QaScenario[] }>()
  private writes = new Map<string, Promise<unknown>>()
  private history = new Map<string, Map<string, SavedRun>>()
  private active = new Map<string, AbortController>()
  private sequence = 0
  private closed = false
  constructor(
    private runtime: Runtime,
    private storage?: Store,
  ) {}
  private key(s: string) {
    if (this.closed) throw Error("QA scenarios inactive")
    return "mobile-dev/qa-scenarios/v1/" + encodeURIComponent(nonempty(s, "chat session"))
  }
  private async read(s: string): Promise<{ generation: number; items: QaScenario[] }> {
    const key = this.key(s)
    if (!this.storage) return clone(this.volatile.get(s) ?? { generation: 0, items: [] })
    const raw = await this.storage.get(key)
    if (raw == null) return { generation: 0, items: [] }
    if (!record(raw) || raw.version !== 1 || !Array.isArray(raw.items))
      throw Error("Unsupported scenario store; no changes made")
    const ids = new Set<string>()
    const items = raw.items.map((val: unknown) => {
      const v = parseQaScenario(val)
      if (v.revision === undefined || ids.has(v.id))
        throw Error("Invalid stored scenario; no changes made")
      ids.add(v.id)
      return { ...v, revision: v.revision }
    })
    const last = items.reduce((n, item) => Math.max(n, item.revision), 0)
    const generation = raw.generation ?? last
    if (!countOk(generation) || generation < last)
      throw Error("Invalid stored scenario generation; no changes made")
    return { generation, items }
  }
  private async write(s: string, items: QaScenario[], generation: number) {
    const key = this.key(s)
    if (this.storage) await this.storage.set(key, { version: 1, generation, items })
    else this.volatile.set(s, { generation, items: clone(items) })
  }
  private serialize<T>(s: string, fn: () => Promise<T>): Promise<T> {
    this.key(s)
    const next = (this.writes.get(s) ?? Promise.resolve()).catch(() => undefined).then(fn)
    this.writes.set(s, next)
    const done = () => {
      if (this.writes.get(s) === next) this.writes.delete(s)
    }
    void next.then(done, done)
    return next
  }
  list(s: string) {
    return this.serialize(s, async () => (await this.read(s)).items)
  }
  save(s: string, draft: unknown) {
    const v = parseQaScenario(draft)
    return this.serialize(s, async () => {
      const { items, generation } = await this.read(s),
        i = items.findIndex((x) => x.id === v.id)
      if (v.revision !== undefined && items[i]?.revision !== v.revision)
        throw Error("Scenario was edited; reload before replacing it")
      if (!Number.isSafeInteger(generation + 1)) throw Error("Scenario revision exhausted")
      const updated: QaScenario = { ...v, revision: generation + 1 }
      if (i === -1) items.push(updated)
      else items[i] = updated
      await this.write(s, items, updated.revision)
      return clone(updated)
    })
  }
  remove(s: string, id: string) {
    return this.serialize(s, async () => {
      const { items, generation } = await this.read(s),
        keep = items.filter((x) => x.id !== id)
      if (keep.length === items.length) return false
      await this.write(s, keep, generation)
      return true
    })
  }
  reports(s: string): QaReport[] {
    return [...(this.history.get(s)?.values() ?? [])].map((r) => clone(r.report))
  }
  image(s: string, runId: string, index: number): QaImage {
    const image = this.history.get(s)?.get(runId)?.images.get(index)
    if (!image) throw Error("No screenshot from that step in this chat")
    return { ...image }
  }
  forget(s: string, runId: string): boolean {
    return this.history.get(s)?.delete(runId) ?? false
  }
  busy(s: string): boolean {
    return this.active.has(s)
  }
  cancel(s: string): boolean {
    const c = this.active.get(s)
    if (!c) return false
    c.abort()
    return true
  }
  dispose() {
    this.closed = true
    for (const ctrl of this.active.values()) ctrl.abort()
    this.volatile.clear()
    this.history.clear()
  }
  /** Direct diagnostic path remains available. Both schedulers share the same cursor. */
  run(s: string, id: string, signal?: AbortSignal, expectedRevision?: number) {
    return this.execute(s, id, undefined, signal, expectedRevision)
  }
  retry(s: string, runId: string, signal?: AbortSignal) {
    const prior = this.history.get(s)?.get(runId)
    if (!prior || prior.report.status !== "failed") throw Error("Choose a failed run in this chat")
    return this.execute(s, prior.recipe.id, prior, signal)
  }
  /** Reserve immutable recipe and exact binding; no device actions happen here.
   * The native Workflow engine, not this class, calls each step for native runs. */
  beginNative(s: string, id: string, revision: number, signal?: AbortSignal): Promise<QaExecution> {
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw Error("Native scenario requires an approved revision")
    return this.openExecution(s, id, undefined, signal, revision)
  }
  beginNativeRetry(s: string, runId: string, signal?: AbortSignal): Promise<QaExecution> {
    const prior = this.history.get(s)?.get(runId)
    if (!prior || prior.report.status !== "failed") throw Error("Choose a failed run in this chat")
    return this.openExecution(s, prior.recipe.id, prior, signal)
  }
  private async execute(
    s: string,
    id: string,
    prior?: SavedRun,
    signal?: AbortSignal,
    expectedRevision?: number,
  ): Promise<QaReport> {
    const cursor = await this.openExecution(s, id, prior, signal, expectedRevision)
    try {
      for (const p of cursor.planned) {
        const row = await cursor.executeStep(p.index)
        if (row.status === "failed" || row.status === "cancelled") break
      }
    } catch (e) {
      await cursor.finish()
      throw e
    }
    return cursor.finish()
  }
  private async openExecution(
    s: string,
    id: string,
    prior?: SavedRun,
    signal?: AbortSignal,
    expectedRevision?: number,
  ): Promise<QaExecution> {
    this.key(s)
    if (this.active.has(s)) throw Error("Another QA scenario is running in this chat")
    const bound = this.runtime.status(s)
    if (!bound) throw Error("Bind a virtual device in this chat first")
    const device = { ...bound },
      epoch = this.runtime.bindingGeneration?.(s)
    if (
      prior &&
      (!equal(device, prior.report.device) || epoch === undefined || epoch !== prior.epoch)
    )
      throw Error("Retry requires the original device binding; select a fresh run after rebinding")
    const ctrl = new AbortController(),
      cancel = () => ctrl.abort()
    this.active.set(s, ctrl)
    if (signal?.aborted) ctrl.abort()
    else signal?.addEventListener("abort", cancel, { once: true })
    const guard = () => {
      if (ctrl.signal.aborted || this.closed) throw Error("QA run cancelled")
      if (!equal(device, this.runtime.status(s)) || epoch !== this.runtime.bindingGeneration?.(s))
        throw Error("The selected virtual device binding changed")
    }
    const release = () => {
      signal?.removeEventListener("abort", cancel)
      if (this.active.get(s) === ctrl) this.active.delete(s)
    }
    try {
      const stored = prior?.recipe ?? (await this.list(s)).find((x) => x.id === id)
      if (!stored) throw Error("No such scenario in this chat")
      if (expectedRevision !== undefined && expectedRevision !== stored.revision)
        throw Error("Scenario revision changed; review steps and run again")
      const recipe = clone(stored)
      const from = prior ? prior.report.steps.findIndex((x) => x.status === "failed") : 0
      if (from < 0 || (prior && recipe.steps[from].kind === "tap"))
        throw Error("Tap delivery is uncertain; inspect the device, do not replay the action")
      const until = prior
        ? recipe.steps.findIndex((step, i) => i >= from && step.kind === "tap")
        : -1
      const end = until < 0 ? recipe.steps.length : until
      const planned = recipe.steps.slice(from, end).map((step, i) => ({ step, index: from + i }))
      const startedAt = Date.now(),
        runId = "qa-" + startedAt.toString(36) + "-" + (++this.sequence).toString(36)
      const r: QaReport = {
        runId,
        scenarioId: recipe.id,
        scenarioName: recipe.name,
        revision: recipe.revision,
        device,
        scope: prior ? "read-only-retry" : "scenario",
        ...(prior ? { retryOf: prior.report.runId } : {}),
        startedAt,
        finishedAt: startedAt,
        status: "unverified",
        steps: recipe.steps.map((step, index) => ({
          index,
          step,
          kind: step.kind,
          status: "not-run",
          message: index < from ? "Earlier step not replayed" : "Not executed",
        })),
      }
      const images = new Map<number, QaImage>()
      let checked = false,
        next = 0,
        inFlight: Promise<QaStepReport> | undefined,
        closed = false,
        final: Promise<QaReport> | undefined
      const one = async (i: number, stepSignal?: AbortSignal) => {
        const step = recipe.steps[i],
          out = r.steps[i]
        let attemptedTap = false
        const stop = () => ctrl.abort()
        if (stepSignal?.aborted) stop()
        else stepSignal?.addEventListener("abort", stop, { once: true })
        out.startedAt = Date.now()
        try {
          guard()
          if (step.kind === "tap") {
            attemptedTap = true
            const receipt = await this.runtime.tapMatch(s, step.selector, ctrl.signal)
            if (receipt.dispatched !== true)
              throw Error("No dispatch receipt; inspect device before retry")
            guard()
            out.status = "dispatched"
            out.message = "Tap accepted; application outcome not yet verified"
            out.evidence = { selector: step.selector, delivery: "accepted", method: receipt.method }
            checked = false
          } else if (step.kind === "screenshot") {
            const img = await this.runtime.screenshot(s)
            guard()
            if (!img.data || !countOk(img.byteLength) || img.byteLength === 0)
              throw Error("No screenshot bytes returned")
            const capturedAt = Date.now()
            images.set(i, img)
            out.status = "passed"
            out.message = "Screenshot captured; not a visual assertion"
            out.evidence = {
              mimeType: img.mimeType,
              byteLength: img.byteLength,
              artifact: { runId, stepIndex: i, deviceId: device.id, capturedAt },
            }
          } else {
            let n: number | null, attempts: number, satisfied: boolean
            if (step.kind === "wait") {
              const v = await this.runtime.waitFor(
                s,
                step.selector,
                step.condition,
                step.timeoutMs ?? 10000,
                ctrl.signal,
              )
              guard()
              n = v.count ?? v.lastCount ?? null
              attempts = v.attempts
              satisfied =
                v.satisfied === true &&
                countOk(n) &&
                matches(step.condition, n) &&
                countOk(attempts) &&
                attempts > 0
            } else {
              const v = await this.runtime.find(s, step.selector, ctrl.signal)
              guard()
              if (v.device !== device.id || !countOk(v.count))
                throw Error("Invalid or wrong-device observation")
              n = v.count
              attempts = 1
              satisfied = matches(step.condition, n)
            }
            out.evidence = {
              condition: step.condition,
              selector: step.selector,
              count: n,
              attempts,
            }
            if (!satisfied)
              throw Error(
                step.kind === "wait"
                  ? "Condition not observed before timeout"
                  : "Assertion did not match the observed count",
              )
            out.status = "passed"
            out.message = "Condition observed on the bound device"
            checked = true
          }
        } catch (e) {
          const cancelled = ctrl.signal.aborted || this.closed
          out.status = cancelled ? "cancelled" : "failed"
          out.message = errorText(e)
          if (attemptedTap && step.kind === "tap")
            out.evidence = { selector: step.selector, delivery: "unknown" }
          r.status = cancelled ? "cancelled" : "failed"
        } finally {
          out.finishedAt = Date.now()
          stepSignal?.removeEventListener("abort", stop)
        }
        return clone(out)
      }
      const executeStep = (i: number, stepSignal?: AbortSignal): Promise<QaStepReport> => {
        if (
          closed ||
          inFlight ||
          r.status === "failed" ||
          r.status === "cancelled" ||
          planned[next]?.index !== i
        )
          throw Error("QA step is not the next authorized step; no action sent")
        next++
        const task = one(i, stepSignal)
        inFlight = task
        return task.finally(() => {
          if (inFlight === task) inFlight = undefined
        })
      }
      const finish = (engine?: QaReport["engine"]) => {
        if (final) return final
        closed = true
        if (engine && engine.status !== "succeeded") ctrl.abort()
        final = (async () => {
          try {
            if (inFlight) await inFlight.catch(() => {})
            if (engine) {
              r.engine = clone(engine)
              if (engine.status === "cancelled" && r.status !== "failed") r.status = "cancelled"
              else if (engine.status !== "succeeded" && r.status === "unverified")
                r.status = "failed"
              // Refuse a native succeeded result if the actual live node receipts are missing:
              // pin data, skipped nodes, a bad scheduler mock, or cached outputs are not observations.
              if (
                engine.status === "succeeded" &&
                (next !== planned.length ||
                  planned.some((p) => !["passed", "dispatched"].includes(r.steps[p.index].status)))
              ) {
                if (r.status === "unverified") r.status = "failed"
                r.engine.error ??= "Native scheduler returned without every approved live step"
              }
            }
            if (until >= 0 && r.status === "unverified" && next === planned.length) {
              r.steps[until].status = "blocked"
              r.steps[until].message = "Read-only retry stopped before an action"
            }
            if (r.status === "unverified" && ctrl.signal.aborted) r.status = "cancelled"
            if (
              r.status === "unverified" &&
              checked &&
              next === planned.length &&
              !r.steps.some((v) => v.status === "blocked")
            )
              r.status = "passed"
            r.finishedAt = Date.now()
            if (!this.closed) {
              const history = this.history.get(s) ?? new Map<string, SavedRun>()
              history.set(runId, { report: r, recipe, epoch, images })
              this.history.set(s, history)
            }
            return clone(r)
          } finally {
            release()
          }
        })()
        return final
      }
      return {
        recipe: clone(recipe),
        device: { ...device },
        epoch,
        runId,
        signal: ctrl.signal,
        planned: clone(planned),
        executeStep,
        finish,
      }
    } catch (e) {
      release()
      throw e
    }
  }
  compare(s: string, firstRunId: string, secondRunId: string) {
    const a = this.history.get(s)?.get(firstRunId),
      b = this.history.get(s)?.get(secondRunId)
    if (!a || !b) throw Error("Select two completed runs in this chat")
    if (
      a.report.scope !== "scenario" ||
      b.report.scope !== "scenario" ||
      JSON.stringify(a.recipe) !== JSON.stringify(b.recipe)
    )
      throw Error("Compare complete runs of the same scenario revision")
    if (
      a.report.device.id === b.report.device.id &&
      a.report.device.platform === b.report.device.platform
    )
      throw Error("Select independently bound distinct devices")
    const left = a.report,
      right = b.report
    return clone({
      left: { runId: left.runId, device: left.device, status: left.status },
      right: { runId: right.runId, device: right.device, status: right.status },
      steps: left.steps.map((row, i) => ({
        index: i,
        kind: row.kind,
        left: row,
        right: right.steps[i],
      })),
    })
  }
}
