import { OwnedSnapshots } from "./device-lifecycle"
import type { Binding } from "./runtime"

const b: Binding = { platform: "android", id: "emulator-5554", name: "AVD", port: 3200 }
const verify = jest.fn(async () => {})
function fixture() {
  let rows: Array<{ id: string; tag: string; size: string; date: string }> = []
  let fail = false
  let absentUnknown = false
  const post = jest.fn(async (_url: string, body: Record<string, unknown>) => {
    const ack = (result: unknown) => ({ ok: true, status: 200, data: { ok: true, result } })
    if (body.op === "list")
      return ack({ snapshots: rows, raw: absentUnknown ? "unknown" : "ID TAG VM SIZE" })
    if (body.op === "save") {
      rows.push({ id: "1", tag: String(body.name), size: "5M", date: "2026-12-24" })
      return ack({ op: "save", name: body.name })
    }
    if (fail) throw Error("lost acknowledgment")
    if (body.op === "delete") rows = rows.filter((r) => r.tag !== body.name)
    return ack({ op: body.op, name: body.name, reachable: true })
  })
  const host = { network: { post }, shell: { execute: jest.fn() } } as never
  const state = new OwnedSnapshots(host)
  const save = () => state.save("s", b, "e", { kind: "save-snapshot" }, verify)
  return {
    state,
    post,
    save,
    change: () => {
      rows[0].date = "other"
    },
    fail: () => {
      fail = true
    },
    absentUnknown: () => {
      absentUnknown = true
    },
  }
}
test("only a matching saved listing grants ownership; exact serial and epoch enforced", async () => {
  const f = fixture()
  const r = await f.save()
  expect(r.owned).toBe(true)
  const tag = r.snapshotName!
  expect((await f.state.list("s", b, "e")).snapshots[0].owned).toBe(true)
  expect((await f.state.list("other", b, "e")).snapshots[0].owned).toBe(false)
  await expect(f.state.mutate("s", b, "different", "delete", tag, verify)).rejects.toThrow(
    /current binding/,
  )
  await expect(
    f.state.mutate("s", { ...b, id: "emulator-5556" }, "e", "delete", tag, verify),
  ).rejects.toThrow(/current binding/)
  await expect(f.state.mutate("s", b, "e", "delete", "cognia-not-owned", verify)).rejects.toThrow(
    /current binding/,
  )
  expect(f.post.mock.calls.filter((c) => c[1].op === "delete")).toHaveLength(0)
})
test("fresh deletion confirmation requires actual known empty listing", async () => {
  const f = fixture()
  const tag = (await f.save()).snapshotName!
  const r = await f.state.mutate("s", b, "e", "delete", tag, verify)
  expect(r).toMatchObject({ requiresRebind: false, absenceVerified: true, status: "acknowledged" })
  expect(f.post).toHaveBeenCalledWith(
    "http://127.0.0.1:3200/helper/emulator-5554/action",
    { action: "snapshot", op: "delete", name: tag },
    expect.anything(),
  )
  await expect(f.state.mutate("s", b, "e", "delete", tag, verify)).rejects.toThrow(
    /current binding/,
  )
})
test("ambiguous empty result does not claim absence", async () => {
  const f = fixture()
  const tag = (await f.save()).snapshotName!
  f.absentUnknown()
  expect((await f.state.mutate("s", b, "e", "delete", tag, verify)).absenceVerified).toBe(false)
})
test("changed metadata fails before dispatch", async () => {
  const f = fixture()
  const tag = (await f.save()).snapshotName!
  f.change()
  await expect(f.state.mutate("s", b, "e", "delete", tag, verify)).rejects.toThrow(/changed/)
  expect(f.post.mock.calls.filter((c) => c[1].op === "delete")).toHaveLength(0)
})
test("load marks mandatory invalidation before dispatch, drops ownership and does not retry", async () => {
  const f = fixture()
  const tag = (await f.save()).snapshotName!
  await expect(f.state.mutate("s", b, "e", "load", tag, verify)).rejects.toThrow(/invalidation/)
  const invalidate = jest.fn()
  f.fail()
  await expect(f.state.mutate("s", b, "e", "load", tag, verify, invalidate)).rejects.toThrow(
    /not confirmed/,
  )
  expect(invalidate).toHaveBeenCalledTimes(1)
  expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
    f.post.mock.invocationCallOrder.at(-1)!,
  )
  await expect(f.state.mutate("s", b, "e", "load", tag, verify, invalidate)).rejects.toThrow(
    /current binding/,
  )
  expect(f.post.mock.calls.filter((c) => c[1].op === "load")).toHaveLength(1)
})
test("verified load still requires new binding and is not app evidence", async () => {
  const f = fixture()
  const tag = (await f.save()).snapshotName!
  expect(await f.state.mutate("s", b, "e", "load", tag, verify, () => {})).toMatchObject({
    requiresRebind: true,
    reachable: true,
    appVerified: false,
  })
  expect((await f.state.list("s", b, "e")).snapshots[0].owned).toBe(false)
})
