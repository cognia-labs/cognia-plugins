import { calendarCheckpoint, CalendarCheckpointUnavailable, type SyncState } from "./checkpoint"

function fixture(count = 20000) {
  const original: SyncState = {
    version: 2,
    fingerprints: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`ev${i}`, "0".repeat(64)])
    ),
  }
  const values = new Map<string, unknown>([["calendar", original]])
  const signal = new AbortController().signal
  const get = jest.fn(async (key: string) => structuredClone(values.get(key)))
  const set = jest.fn(async (key: string, value: unknown) => {
    values.set(key, structuredClone(value))
  })
  const checkpoint = calendarCheckpoint(
    { get, set } as Parameters<typeof calendarCheckpoint>[0],
    "calendar"
  )
  const load = async (ids?: string[]) =>
    checkpoint.load((await checkpoint.header(true))!, ids, signal)
  return { checkpoint, signal, load, get, set, values, original }
}

it("rereads and writes only one affected segment after upgrading a 20k calendar", async () => {
  const f = fixture()
  const upgraded = await f.load()
  expect(upgraded.fingerprints).toEqual(f.original.fingerprints)
  f.get.mockClear()
  f.set.mockClear()
  const page = await f.load(["ev0"])
  expect(f.get).toHaveBeenCalledTimes(2)
  expect(page.fingerprints.ev0).toBe("0".repeat(64))
  await f.checkpoint.save(
    { ...page, pending: { ev0: { previous: page.fingerprints.ev0, nonce: "job" } } },
    f.signal
  )
  page.fingerprints.ev0 = "1".repeat(64)
  await f.checkpoint.save(page, f.signal, ["ev0"])
  expect(f.set).toHaveBeenCalledTimes(3)
  expect(f.set.mock.calls.reduce((n, [, v]) => n + JSON.stringify(v).length * 2, 0)).toBeLessThan(
    300000
  )
  const reloaded = await f.load()
  expect(reloaded.fingerprints).toEqual({ ...f.original.fingerprints, ev0: "1".repeat(64) })
  expect(reloaded.pending).toBeUndefined()
})

it("resumes a migration between segment groups without losing pending identities", async () => {
  const f = fixture(1500)
  f.original.pending = { ev0: { previous: f.original.fingerprints.ev0, nonce: "original" } }
  const store = f.set.getMockImplementation()!
  f.set.mockImplementation(async (key, value) => {
    await store(key, value)
    if (key === "calendar:part:12") throw new Error("process stopped")
  })
  await expect(f.load()).rejects.toThrow("process stopped")
  f.set.mockImplementation(store)
  const restored = await f.load()
  expect(restored.fingerprints).toEqual(f.original.fingerprints)
  expect(restored.pending).toEqual(f.original.pending)
})

it("never substitutes an empty map for an unreadable segment", async () => {
  const f = fixture(1500)
  await f.load()
  f.values.delete("calendar:part:0")
  f.set.mockClear()
  await expect(f.load()).rejects.toBeInstanceOf(CalendarCheckpointUnavailable)
  expect(f.set).not.toHaveBeenCalled()
})

it("surfaces storage read errors during a full scan and preserves the cause", async () => {
  const f = fixture(1)
  const cause = new Error("Disk unavailable")
  f.get.mockRejectedValueOnce(cause)
  await expect(f.checkpoint.header(false)).rejects.toMatchObject({
    name: "CalendarCheckpointUnavailable",
    cause,
  })
  expect(f.set).not.toHaveBeenCalled()
})

it("retains an expired marker long enough to classify a delayed cancellation in this page", async () => {
  const f = fixture(1)
  f.original.fingerprints.ev0 = "deleted:1"
  expect((await f.load(["ev0"])).fingerprints.ev0).toBe("deleted:1")
  expect((await f.load([])).fingerprints.ev0).toBeUndefined()
})

it("migrates live rows near the shared quota and preserves their exact digests across retries", async () => {
  const f = fixture(0)
  f.original.fingerprints = Object.fromEntries(
    Array.from({ length: 22500 }, (_, i) => [
      `event-${String(i).padStart(30, "0")}`,
      i.toString(16).padStart(64, "f"),
    ])
  )
  const id = Object.keys(f.original.fingerprints)[100]
  f.original.pending = { [id]: { previous: f.original.fingerprints[id], nonce: "live" } }
  const bytes = (k: string, v: unknown) => 2 * (50 + k.length + JSON.stringify(v).length)
  const quota = 5 * 1024 * 1024
  let used = bytes("calendar", f.original)
  expect(used).toBeGreaterThan(4_700_000)
  const save = f.set.getMockImplementation()!
  f.set.mockImplementation(async (k, v) => {
    const size = used - (f.values.has(k) ? bytes(k, f.values.get(k)) : 0) + bytes(k, v)
    if (size > quota) throw new Error(`quota ${size}`)
    used = size
    await save(k, v)
  })
  expect((await f.load([id])).fingerprints[id]).toEqual(f.original.fingerprints[id])
  const all = await f.load()
  expect(all.fingerprints).toEqual(f.original.fingerprints)
  expect(all.pending).toEqual(f.original.pending)
  all.fingerprints[id] = "a".repeat(64)
  await f.checkpoint.save(all, f.signal, [id])
  expect((await f.load([id])).fingerprints[id]).toEqual("a".repeat(64))
  expect(used).toBeLessThan(quota)
})
