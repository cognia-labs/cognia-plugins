import { fixture } from "./fixtures.test-helper"
import { Radar } from "./store"
import { refresh } from "./bot"
test("AC04, AC06, AC07: refresh, reconnect, account rebinding and withdrawal", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  await refresh(r, f.run())
  expect((await r.feed("bot1")).items).toHaveLength(1)
  f.current.issue.title = "Edited"
  f.current.issue.updated_at = "2026-11-20T00:00:00Z"
  await refresh(new Radar(f.ctx), f.run())
  expect((await r.feed("bot1")).items.map((i) => i.title)).toEqual(["Edited"])
  const count = f.requests.mock.calls.length
  await refresh(r, f.run({ event: { triggerId: "poll" } }))
  expect(f.requests).toHaveBeenCalledTimes(count)
  f.current.poll = true
  await refresh(r, f.run({ event: { triggerId: "poll" } }))
  expect(f.requests.mock.calls.length).toBeGreaterThan(count)
  f.current.status = 401
  await refresh(r, f.run())
  expect((await r.feed("bot1")).items).toEqual([])
  expect((await r.feed("bot1")).error).toBe("access")
  f.current.status = 200
  f.current.viewer = { id: 16, login: "lee" }
  await refresh(r, f.run())
  expect((await r.feed("bot1")).repo?.login).toBe("lee")
  f.current.bound = false
  await refresh(r, f.run())
  expect((await r.feed("bot1")).items).toEqual([])
  await f.db.delete()
})

test.each([401, 403, 404])(
  "AC06–07: a %i stops scheduled reads until a manual scan verifies access",
  async (status) => {
    const f = fixture()
    const r = new Radar(f.ctx)
    const poll = () => refresh(new Radar(f.ctx), f.run({ event: { triggerId: "poll" } }))
    try {
      f.current.poll = true
      f.current.status = status
      await poll()
      expect(await r.feed("bot1")).toMatchObject({ error: "access", items: [] })
      expect(f.requests).toHaveBeenCalledTimes(1)
      await poll()
      expect(f.requests).toHaveBeenCalledTimes(1)
      f.requests.mockRejectedValueOnce(new TypeError("network offline"))
      await refresh(r, f.run())
      expect((await r.feed("bot1")).error).toBe("offline")
      await poll()
      expect(f.requests).toHaveBeenCalledTimes(2)
      f.current.status = 200
      await refresh(r, f.run())
      expect((await r.feed("bot1")).items).toHaveLength(1)
      const verified = f.requests.mock.calls.length
      await poll()
      expect(f.requests.mock.calls.length).toBeGreaterThan(verified)
    } finally {
      await f.db.delete()
    }
  }
)

test("AC06: a rate-limited 403 resumes after the requested delay without reauthorization", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  const poll = () => refresh(r, f.run({ event: { triggerId: "poll" } }))
  try {
    f.current.poll = true
    f.requests.mockResolvedValueOnce({ status: 403, headers: { "retry-after": "60" }, data: {} })
    await poll()
    const feed = await r.feed("bot1")
    expect(feed.error).toBe("rate")
    expect(feed.retryAt).toBeGreaterThan(Date.now())
    await poll()
    expect(f.requests).toHaveBeenCalledTimes(1)
    await r.subs.update("bot1", { retryAt: Date.now() - 1 })
    await poll()
    expect((await r.feed("bot1")).items).toHaveLength(1)
  } finally {
    await f.db.delete()
  }
})

test("AC05–07: two windows share a scan, invalidation discards late responses and offline keeps the last timestamp", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  const b = new Radar(f.ctx)
  await refresh(r, f.run())
  const last = (await r.feed("bot1")).lastSuccess
  let start!: () => void, release!: () => void
  const ready = new Promise<void>((resolve) => (start = resolve))
  const gate = new Promise<void>((resolve) => (release = resolve))
  f.requests.mockImplementationOnce(async () => {
    start()
    await gate
    return { status: 200, headers: {}, data: f.current.viewer }
  })
  const old = refresh(r, f.run())
  await ready
  const total = f.requests.mock.calls.length
  await refresh(b, f.run())
  expect(f.requests.mock.calls.length).toBe(total)
  await b.invalidate("bot1")
  release()
  await old
  expect((await b.feed("bot1")).items).toEqual([])
  await refresh(r, f.run())
  f.requests.mockRejectedValueOnce(new TypeError("network offline"))
  await refresh(b, f.run())
  expect(await r.feed("bot1")).toMatchObject({ error: "offline", items: [{ number: 3 }] })
  expect((await r.feed("bot1")).lastSuccess!).toBeGreaterThanOrEqual(last!)
  f.requests.mockResolvedValueOnce({ status: 429, headers: { "retry-after": "30" }, data: null })
  await refresh(r, f.run())
  const n = f.requests.mock.calls.length
  await refresh(b, f.run())
  expect(f.requests.mock.calls).toHaveLength(n)
  expect((await b.feed("bot1")).error).toBe("rate")
  await f.db.delete()
})

test("AC04–06: an old item does not replace new evidence and subsequent reads use a new run binding", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  await refresh(r, f.run({ runId: "first" }))
  f.current.issue.title = "Regressed"
  f.current.issue.updated_at = "2026-11-14T00:00:00Z"
  await refresh(r, f.run({ runId: "second" }))
  expect((await r.feed("bot1")).items).toMatchObject([
    { title: "CSV export", evidence: { complete: false } },
  ])
  expect(new Set(f.requests.mock.calls.map(([slot]) => (slot as { runId: string }).runId))).toEqual(
    new Set(["first", "second"])
  )
  expect(JSON.stringify(await r.feed("bot1"))).not.toMatch(/"first"|"second"/)
  await f.db.delete()
})

test("AC06–07: disabling a running reader releases the scan without adopting unverified data", async () => {
  const f = fixture(),
    r = new Radar(f.ctx)
  await refresh(r, f.run())
  const last = await r.feed("bot1")
  let start!: () => void, release!: () => void
  const ready = new Promise<void>((resolve) => (start = resolve))
  const gate = new Promise<void>((resolve) => (release = resolve))
  f.requests.mockImplementationOnce(async () => {
    start()
    await gate
    return { status: 200, headers: {}, data: f.current.viewer }
  })
  const active = refresh(r, f.run())
  await ready
  r.signal.abort()
  release()
  await expect(active).rejects.toHaveProperty("name", "AbortError")
  expect(await r.feed("bot1")).toMatchObject({
    error: "interrupted",
    lastSuccess: last.lastSuccess,
  })
  const next = new Radar(f.ctx)
  await refresh(next, f.run())
  const updated = await next.feed("bot1")
  expect(updated.scanId).not.toEqual(last.scanId)
  expect(updated.error).toBeUndefined()
  await f.db.delete()
})

test("AC05–07, AC10: conditional reads keep verified claims, recheck PRs and never share validators across accounts", async () => {
  const f = fixture()
  const radar = new Radar(f.ctx)
  f.current.issue.comments = 1
  const original = f.requests.getMockImplementation()!
  const tags: string[] = []
  let newPr = false
  f.requests.mockImplementation(async (slot, path, init) => {
    const tag = (init.headers as Record<string, string>)["If-None-Match"]
    if (tag) {
      tags.push(tag)
      return { status: 304, headers: {}, data: null }
    }
    if (path.endsWith("/contents/CONTRIBUTING.md")) {
      return {
        status: 200,
        headers: { etag: '"rules"' },
        data: { type: "file", encoding: "base64", content: btoa("Add tests") },
      }
    }
    if (path.includes("/comments?")) {
      return {
        status: 200,
        headers: { etag: '"notes"' },
        data: [{ id: 888, user: { login: "alice", id: 21 }, body: "I will take this" }],
      }
    }
    if (path.includes("/pulls?") && newPr)
      return {
        status: 200,
        headers: {},
        data: [
          {
            number: 8,
            title: "Fix",
            body: "Fixes #3",
            state: "open",
            user: { login: "alice", id: 21 },
          },
        ],
      }
    return original(slot, path, init)
  })
  await refresh(radar, f.run())
  expect(tags).toEqual([])
  const first = await radar.feed("bot1")
  expect(first.items[0].evidence.claims).toEqual([888])
  newPr = true
  f.requests.mockClear()
  await refresh(new Radar(f.ctx), f.run())
  expect(tags).toEqual(['"rules"', '"notes"'])
  expect(await radar.feed("bot1")).toMatchObject({
    coverage: {
      requests: f.requests.mock.calls.length,
      notModified: 2,
      elapsedMs: expect.any(Number),
    },
    repo: { guide: { text: "Add tests" } },
    items: [{ evidence: { claims: [888], competing: [8], complete: true } }],
  })
  f.current.viewer = { id: 21, login: "alice" }
  tags.length = 0
  await refresh(radar, f.run())
  expect(tags).toEqual([])
  expect((await radar.feed("bot1")).items[0].evidence).toMatchObject({
    claims: [],
    competing: [],
    own: [8],
  })
  await f.db.delete()
})

test("AC07: an idle suspension clears a legacy snapshot and re-enabling cannot revive its candidate", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  try {
    await refresh(r, f.run())
    const initial = await r.feed("bot1")
    expect(initial.items).toHaveLength(1)
    await r.subs.update("bot1", { revision: undefined, scope: undefined })
    expect((await r.feed("bot1")).items).toEqual([])
    r.watch()
    await f.notify()
    expect(await r.rows.count()).toBe(0)
    await refresh(r, f.run())
    expect((await r.feed("bot1")).items).toHaveLength(1)
    const requests = f.requests.mock.calls.length
    f.current.enabled = false
    await f.notify()
    f.current.enabled = true
    await f.notify()
    expect(await r.feed("bot1")).toMatchObject({ items: [], error: "access", name: "" })
    expect(f.requests).toHaveBeenCalledTimes(requests)
    await refresh(r, f.run())
    expect((await r.feed("bot1")).items).toHaveLength(1)
  } finally {
    r.signal.abort()
    await f.db.delete()
  }
})

test("AC07: a rotated binding stops a pending scan before the next request", async () => {
  const f = fixture()
  const r = new Radar(f.ctx)
  r.watch()
  try {
    await refresh(r, f.run())
    f.requests.mockClear()
    f.requests.mockImplementationOnce(async () => {
      f.current.revision = "changed"
      await f.notify()
      return { status: 200, headers: {}, data: f.current.viewer }
    })
    await refresh(r, f.run())
    expect(f.requests).toHaveBeenCalledTimes(1)
    expect(await r.rows.count()).toBe(0)
    expect(await r.feed("bot1")).toMatchObject({ items: [], error: "access" })
    await refresh(r, f.run())
    expect(await r.feed("bot1")).toMatchObject({ revision: "changed", items: [{ number: 3 }] })
  } finally {
    r.signal.abort()
    await f.db.delete()
  }
})
