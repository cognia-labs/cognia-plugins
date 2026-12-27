import { QaScenarios, parseQaScenario } from "./qa-scenarios"
import type { Binding } from "./runtime"

const q = { kind: "label", value: "Submit" } as const
const assertion = { kind: "assert", selector: q, condition: "unique" }
const tap = { kind: "tap", selector: q }
const frame = { kind: "screenshot" }
const wait = { kind: "wait", selector: q, condition: "present", timeoutMs: 1000 }
const draft = (...steps: unknown[]) => ({ id: "checkout", name: "Checkout", steps })
function setup() {
  const state = {
    d: { platform: "android", id: "emulator-5554", name: "Test", port: 3201 } as Binding,
    epoch: 1,
  }
  const rt = {
    status: jest.fn(() => ({ ...state.d })),
    bindingGeneration: jest.fn(() => state.epoch),
    find: jest.fn(async () => ({ count: 1, device: state.d.id })),
    waitFor: jest.fn(async () => ({ satisfied: true, count: 1, attempts: 2 })),
    tapMatch: jest.fn(async () => ({ dispatched: true, verified: false, method: "test-dispatch" })),
    screenshot: jest.fn(async () => ({ data: "cG5n", mimeType: "image/png", byteLength: 3 })),
  }
  const entries = new Map<string, unknown>()
  const storage = {
    get: jest.fn(async (k: string) => entries.get(k)),
    set: jest.fn(async (k: string, v: unknown) => {
      entries.set(k, JSON.parse(JSON.stringify(v)))
    }),
  }
  const qa = new QaScenarios(rt, storage)
  const save = (...steps: unknown[]) => qa.save("chat", draft(...steps))
  const run = (signal?: AbortSignal) => qa.run("chat", "checkout", signal)
  return { rt, state, entries, storage, qa, save, run }
}
test("saves session-scoped recipes, reopens, edits optimistically, removes without touching other chats", async () => {
  const { qa, rt, storage, save } = setup()
  const initial = await save(tap, wait)
  await qa.save("other", draft(frame))
  const reopened = new QaScenarios(rt, storage)
  expect(await reopened.list("chat")).toEqual([initial])
  const revised = await reopened.save("chat", { ...initial, steps: [tap, assertion] })
  expect(revised.revision).toBe(2)
  await expect(reopened.save("chat", initial)).rejects.toThrow(/edited/)
  expect(await reopened.remove("chat", revised.id)).toBe(true)
  expect(await reopened.list("chat")).toEqual([])
  expect((await qa.list("other"))[0].steps).toEqual([frame])
})
test("serializes concurrent saves and never repairs corrupt storage by overwriting it", async () => {
  const { qa, entries, storage } = setup()
  await Promise.all(["first", "second"].map((id) => qa.save("chat", { ...draft(frame), id })))
  expect((await qa.list("chat")).map((x) => x.id)).toEqual(["first", "second"])
  entries.set([...entries.keys()][0], { version: 10 })
  await expect(qa.save("chat", draft(frame))).rejects.toThrow(/store/)
  expect(storage.set).toHaveBeenCalledTimes(2)
})
test.each([
  draft(),
  draft({ kind: "shell", command: "anything" }),
  draft({ ...tap, serial: "other" }),
  draft({ ...assertion, selector: { kind: "regex", value: ".+" } }),
  draft({ ...wait, timeoutMs: 0 }),
  draft({ ...assertion, timeoutMs: 10 }),
  draft({ ...wait, condition: "whatever" }),
])("refuses malformed recipes before dispatch", (invalid) => {
  expect(() => parseQaScenario(invalid)).toThrow()
})
test("dispatch then assert then screenshot records exact receipts, screenshots aren't persisted or exposed to other chats", async () => {
  const { qa, storage, save, run, state } = setup()
  await save(tap, wait, assertion, frame)
  const r = await run()
  expect(r.status).toBe("passed")
  expect(r.steps.map((x) => x.status)).toEqual(["dispatched", "passed", "passed", "passed"])
  expect(r.steps[0].evidence).toMatchObject({ delivery: "accepted" })
  expect(r.steps[1].evidence).toMatchObject({ attempts: 2, count: 1 })
  expect(r.steps[3].evidence?.artifact).toEqual({
    runId: r.runId,
    stepIndex: 3,
    deviceId: state.d.id,
    capturedAt: expect.any(Number),
  })
  expect(qa.image("chat", r.runId, 3).byteLength).toBe(3)
  expect(() => qa.image("other", r.runId, 3)).toThrow()
  expect(JSON.stringify(qa.reports("chat"))).not.toContain("cG5n")
  expect(storage.set).toHaveBeenCalledTimes(1)
  expect(qa.forget("chat", r.runId)).toBe(true)
  expect(() => qa.image("chat", r.runId, 3)).toThrow()
})
test("a receipt or image is not an assertion; a later tap invalidates earlier success", async () => {
  const { save, run } = setup()
  await save(assertion, tap, frame)
  expect((await run()).status).toBe("unverified")
})
test("false wait stops before mutation and preserves observed count", async () => {
  const { rt, save, run } = setup()
  rt.waitFor.mockResolvedValueOnce({ satisfied: false, count: 0, attempts: 3 })
  await save(wait, tap)
  const r = await run()
  expect(r.status).toBe("failed")
  expect(r.steps[0].evidence).toMatchObject({ count: 0, attempts: 3 })
  expect(r.steps[1].status).toBe("not-run")
  expect(rt.tapMatch).not.toHaveBeenCalled()
})
test("unreadable/wrong-device evidence cannot pass absent", async () => {
  const { rt, save, run } = setup()
  await save({ ...assertion, condition: "absent" }, tap)
  rt.find.mockRejectedValueOnce(Error("Cannot observe"))
  expect((await run()).status).toBe("failed")
  rt.find.mockResolvedValueOnce({ count: 0, device: "other" })
  expect((await run()).status).toBe("failed")
  expect(rt.tapMatch).not.toHaveBeenCalled()
})
test("cancel an in-flight read, block concurrent run, no subsequent taps", async () => {
  const { rt, qa, save, run } = setup()
  let started!: () => void, resume!: (value: { count: number; device: string }) => void
  const inFind = new Promise<void>((r) => {
    started = r
  })
  rt.find.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resume = r
        started()
      }),
  )
  await save(assertion, tap)
  const pending = run()
  await inFind
  expect(qa.busy("chat")).toBe(true)
  await expect(run()).rejects.toThrow(/running/)
  expect(qa.cancel("chat")).toBe(true)
  resume({ count: 1, device: "emulator-5554" })
  expect((await pending).status).toBe("cancelled")
  expect(rt.tapMatch).not.toHaveBeenCalled()
  expect(qa.busy("chat")).toBe(false)
})
test("same serial released and rebound while capturing discards stale image, stops later tap", async () => {
  const { rt, state, qa, save, run } = setup()
  rt.screenshot.mockImplementationOnce(async () => {
    state.epoch++
    return { data: "cG5n", mimeType: "image/png", byteLength: 3 }
  })
  await save(frame, tap)
  const r = await run()
  expect(r.status).toBe("failed")
  expect(() => qa.image("chat", r.runId, 0)).toThrow()
  expect(rt.tapMatch).not.toHaveBeenCalled()
})
test("retry reads failed assertion again, never replays prior successful taps or later actions", async () => {
  const { rt, qa, save, run } = setup()
  rt.find.mockResolvedValueOnce({ count: 0, device: "emulator-5554" })
  await save(tap, assertion, frame, tap, assertion)
  const original = await run()
  expect(original.status).toBe("failed")
  const check = await qa.retry("chat", original.runId)
  expect(check.scope).toBe("read-only-retry")
  expect(check.retryOf).toBe(original.runId)
  expect(check.status).toBe("unverified")
  expect(check.steps.map((x) => x.status)).toEqual([
    "not-run",
    "passed",
    "passed",
    "blocked",
    "not-run",
  ])
  expect(rt.tapMatch).toHaveBeenCalledTimes(1)
})
test("retry after release/rebind, and failed ambiguous taps, cannot dispatch", async () => {
  const { state, rt, qa, save, run } = setup()
  rt.tapMatch.mockRejectedValueOnce(Error("RPC timeout"))
  await save(tap, assertion)
  const r = await run()
  expect(r.steps[0].evidence?.delivery).toBe("unknown")
  await expect(qa.retry("chat", r.runId)).rejects.toThrow(/uncertain/)
  state.epoch++
  await expect(qa.retry("chat", r.runId)).rejects.toThrow(/binding/)
  expect(rt.tapMatch).toHaveBeenCalledTimes(1)
})
test("retry uses original revision without masking that it only rechecked the failed suffix", async () => {
  const { rt, qa, save, run } = setup()
  rt.find.mockRejectedValueOnce(Error("offline"))
  await save(tap, assertion)
  const original = await run()
  await save(tap, tap)
  const retry = await qa.retry("chat", original.runId)
  expect(retry).toMatchObject({ status: "passed", scope: "read-only-retry", revision: 1 })
  expect(rt.tapMatch).toHaveBeenCalledTimes(1)
})
test("a selected pair only compares stored evidence, never runs actions on another device", async () => {
  const { rt, state, qa, save, run } = setup()
  await save(assertion)
  const first = await run()
  expect(() => qa.compare("chat", first.runId, first.runId)).toThrow(/distinct/)
  state.d.id = "emulator-5556"
  state.epoch++
  rt.find.mockResolvedValueOnce({ count: 2, device: state.d.id })
  const second = await run()
  const diff = qa.compare("chat", first.runId, second.runId)
  expect(diff.steps[0].left.evidence?.count).toBe(1)
  expect(diff.steps[0].right.evidence?.count).toBe(2)
  expect(() => qa.compare("elsewhere", first.runId, second.runId)).toThrow()
  expect(rt.find).toHaveBeenCalledTimes(2)
  await save(frame)
  const next = await run()
  expect(() => qa.compare("chat", first.runId, next.runId)).toThrow(/revision/)
})
test("already aborted runs do not dispatch; disposal discards images and history", async () => {
  const { rt, qa, save, run } = setup()
  await save(tap, frame)
  const c = new AbortController()
  c.abort()
  expect((await run(c.signal)).status).toBe("cancelled")
  expect(rt.tapMatch).not.toHaveBeenCalled()
  qa.dispose()
  expect(qa.reports("chat")).toEqual([])
  await expect(run()).rejects.toThrow(/inactive/)
})

test("pinned approval cannot run newer steps even after deleting and recreating a scenario", async () => {
  const { qa, rt, save } = setup()
  const approved = await save(assertion)
  await qa.remove("chat", approved.id)
  const recreated = await save(tap, assertion)
  expect(recreated.revision).toBeGreaterThan(approved.revision)
  await expect(qa.run("chat", approved.id, undefined, approved.revision)).rejects.toThrow(
    /revision/,
  )
  expect(rt.tapMatch).not.toHaveBeenCalled()
  expect((await qa.run("chat", recreated.id, undefined, recreated.revision)).status).toBe("passed")
})
