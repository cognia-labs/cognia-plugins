/** @jest-environment jsdom */
/** @cognia-host-integration-test */
import { createHash, webcrypto } from "node:crypto"
Object.defineProperty(globalThis.crypto, "subtle", { configurable: true, value: webcrypto.subtle })
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createSyncAPI, clearSyncForPlugin } from "@/lib/plugin/api/sync-api"
import { purgeDerivedData } from "@/lib/external-services/derived-data-registry"
jest.mock("@/lib/plugin/auth/connection-access", () => ({
  connectionAccess: () => ({
    connected: async (ref: string) => ({
      id: ref,
      status: "connected",
      ownerPluginId: "feishu-calendar",
    }),
    checked: async (task: () => Promise<unknown>) => task(),
  }),
}))
const database = createDbTestFixture({ seeded: false })
beforeAll(database.initialize)
beforeEach(async () => {
  await database.restore()
  for (const id of ["ref-a", "ref-b"])
    await getDb().authConnections.put({ id, status: "connected" } as never)
})
afterEach(() => clearSyncForPlugin("feishu-calendar"))
afterAll(database.dispose)
const targetKey = (accountId = "a", calendarId = "cal") =>
  `calendar:${createHash("sha256")
    .update(JSON.stringify([accountId, calendarId]))
    .digest("hex")}`
const cursor = () => getDb().externalSyncCursors.get(`plugin:feishu-calendar/${targetKey()}`)
const allowRetry = () =>
  getDb().externalSyncCursors.update(`plugin:feishu-calendar/${targetKey()}`, {
    backoffUntil: undefined,
  })
import { createCalendarSync, type CalendarSyncHost } from "./sync"
import { feishuCalendarIntegration } from "./index"
import { createIntegrationAccount, createIntegrationSubscription } from "@/lib/db/integrations"
import { publishIntegrationEvent } from "@/lib/integrations/events"
import {
  registerIntegrationDefinitions,
  __resetIntegrationRegistryForTesting,
} from "@/lib/integrations/registry"

jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  ensureTriggerSubscriptions: async () => undefined,
  explainTriggerMatches: () => [],
}))
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({ dispatchTrigger: jest.fn() }))
jest.mock("@/lib/issues/github-event-refresh", () => ({
  GithubEventIssueRefresher: { relevant: () => false },
}))

function fixture() {
  const values = new Map<string, unknown>()
  const request = jest.fn()
  const published = new Map<string, unknown>()
  const publishEvent = jest.fn(async (event: { id: string }) => {
    const inserted = !published.has(event.id)
    published.set(event.id, event)
    return { inserted }
  })
  const host = {
    sync: createSyncAPI("feishu-calendar", { hasPermission: () => true }),
    auth: {
      connections: {
        get: jest.fn(async () => ({
          ref: "ref-a",
          revision: 1,
          status: "connected",
          issuer: "https://accounts.feishu.cn",
        })),
        list: jest.fn(async () => [
          { ref: "ref-b", revision: 1, status: "connected", issuer: "https://accounts.feishu.cn" },
        ]),
      },
    },
    storage: {
      get: jest.fn(async (key: string) =>
        values.has(key) ? structuredClone(values.get(key)) : undefined
      ),
      set: jest.fn(async (key: string, value: unknown) => {
        values.set(key, structuredClone(value))
      }),
    },
    integrations: {
      authenticatedRequest: request,
      publishEvent,
      listAccounts: jest.fn(async () => [
        { id: "a", enabled: true, connectionId: "ref-a" },
        { id: "b", enabled: false, connectionId: "ref-b" },
      ]),
      checkAccountHealth: jest.fn(async () => ({
        health: "healthy",
        checkedAt: "2026-11-01T00:00:00Z",
      })),
      listSubscriptions: jest.fn(async () => [
        { accountId: "a", enabled: true, resourceKind: "calendar", resourceId: "cal" },
      ]),
    },
  } as unknown as CalendarSyncHost
  const page = (items: unknown[], syncToken = "s1", more?: string) =>
    request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        code: 0,
        data: {
          items,
          has_more: !!more,
          ...(more ? { page_token: more } : { sync_token: syncToken }),
        },
      },
    })
  return { host, values, request, page, publishEvent, published, sync: createCalendarSync(host) }
}

const eventIdOf = (e: { id: string }) =>
  (e as unknown as { payload: { event: { event_id: string } } }).payload.event.event_id

const event = (summary = "Meeting") => ({ event_id: "ev", summary, status: "confirmed" })

it.each(["team@example.com", "team/calendar", "x".repeat(1024)])(
  "hashes remote calendar ids into valid bounded Host keys: %s",
  async (calendarId) => {
    const f = fixture()
    f.page([event()])
    await f.sync.syncCalendar("a", calendarId)
    const rows = await getDb().externalSyncCursors.toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].key).toBe(`plugin:feishu-calendar/${targetKey("a", calendarId)}`)
    expect(targetKey("a", calendarId)).toMatch(/^calendar:[a-f0-9]{64}$/)
    expect([...f.values.keys()]).toEqual([`calendar-sync:${JSON.stringify(["a", calendarId])}`])
  }
)

it("keeps colon-ambiguous account/calendar tuples in separate Host targets", async () => {
  const f = fixture()
  jest.mocked(f.host.integrations.listAccounts).mockResolvedValue([
    { id: "a", enabled: true, connectionId: "ref-a" },
    { id: "a:b", enabled: true, connectionId: "ref-a" },
  ] as never)
  for (const [accountId, calendarId] of [
    ["a", "b:c"],
    ["a:b", "c"],
  ]) {
    f.page([])
    await f.sync.syncCalendar(accountId, calendarId)
  }
  expect((await getDb().externalSyncCursors.toArray()).map((r) => r.key).sort()).toEqual(
    [
      `plugin:feishu-calendar/${targetKey("a", "b:c")}`,
      `plugin:feishu-calendar/${targetKey("a:b", "c")}`,
    ].sort()
  )
})

it("persists each publication across a partial page, cursor invalidation and full tombstone reconciliation", async () => {
  const f = fixture()
  f.page([{ event_id: "removed", summary: "Old" }], "base")
  await f.sync.syncCalendar("a", "cal")
  const a = { event_id: "A", summary: "First" }
  const b = { event_id: "B", summary: "Second" }
  f.page([a, b], "unused")
  f.publishEvent
    .mockImplementationOnce(async (e) => {
      f.published.set(e.id, e)
      return { inserted: true }
    })
    .mockRejectedValueOnce(new Error("publish B failed"))
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  expect(await cursor()).toMatchObject({ cursor: "base" })
  const saved = f.values.get('calendar-sync:["a","cal"]') as {
    fingerprints: Record<string, string>
  }
  expect(Object.keys(saved.fingerprints).sort()).toEqual(["A", "removed"])
  await allowRetry()
  f.page([a, b], "rebuilt")
  await f.sync.syncCalendar("a", "cal")
  const accepted = [...f.published.values()] as {
    eventType: string
    payload: { event: { event_id: string } }
  }[]
  expect(f.publishEvent.mock.calls.filter(([e]) => eventIdOf(e) === "A")).toHaveLength(1)
  expect(accepted.filter((e) => e.payload.event.event_id === "B")).toHaveLength(1)
  expect(
    accepted
      .filter((e) => e.eventType === "calendar.event.deleted")
      .map((e) => e.payload.event.event_id)
  ).toEqual(["removed"])
  expect(await cursor()).toMatchObject({ cursor: "rebuilt" })
})

it("dedupes the crash window after publish but before fingerprint persistence across generations", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  f.page([event()], "unused")
  f.publishEvent.mockImplementationOnce(async (e) => {
    f.published.set(e.id, e)
    jest
      .mocked(f.host.storage.set)
      .mockRejectedValueOnce(new Error("crash before fingerprint write"))
    return { inserted: true }
  })
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  const firstGeneration = (await cursor())?.generation?.id
  await allowRetry()
  let rebuiltGeneration: string | undefined
  f.publishEvent.mockImplementationOnce(async (e) => {
    rebuiltGeneration = (await cursor())?.generation?.id
    const inserted = !f.published.has(e.id)
    f.published.set(e.id, e)
    return { inserted }
  })
  f.page([event()], "rebuilt")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
  expect(rebuiltGeneration).not.toBe(firstGeneration)
  expect(f.publishEvent).toHaveBeenCalledTimes(2)
  expect(f.publishEvent.mock.calls[0][0].id).toBe(f.publishEvent.mock.calls[1][0].id)
  expect(f.published.size).toBe(1)
})

it("republishes A after accepted B loses its fingerprint and cursor invalidation rebuilds A", async () => {
  const f = fixture()
  const key = 'calendar-sync:["a","cal"]'
  f.page([event("A")], "base")
  await f.sync.syncCalendar("a", "cal")
  const saved = f.values.get(key) as { fingerprints: Record<string, string> }
  f.publishEvent.mockImplementationOnce(async (e) => {
    f.published.set(e.id, e)
    jest.mocked(f.host.storage.set).mockRejectedValueOnce(new Error("fingerprint write failed"))
    return { inserted: true }
  })
  f.page([event("B")], "lost")
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  expect(f.values.get(key)).toEqual({
    version: 2,
    fingerprints: saved.fingerprints,
    pending: {
      ev: {
        previous: saved.fingerprints.ev,
        target: expect.stringMatching(/^[a-f0-9]{64}$/),
        nonce: expect.any(String),
      },
    },
  })
  const failedGeneration = (await cursor())?.generation?.id
  await allowRetry()
  // Pending work invalidates the incremental cursor via the same Host path as 190008.
  f.page([event("A")], "rebuilt")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ mode: "full", published: 1 })
  expect(f.publishEvent).toHaveBeenCalledTimes(3)
  expect(f.publishEvent.mock.calls.at(-1)![0]).toMatchObject({
    eventType: "calendar.event.updated",
    payload: { event: event("A") },
  })
  expect(new Set(f.publishEvent.mock.calls.map(([e]) => e.id)).size).toBe(3)
  expect(new URL(f.request.mock.calls.at(-1)![1]).searchParams.has("sync_token")).toBe(false)
  expect(await cursor()).toMatchObject({ cursor: "rebuilt" })
  expect((await cursor())?.generation).toBeUndefined()
  expect(failedGeneration).toBeDefined()
  expect(f.values.get(key)).toEqual({ version: 2, fingerprints: saved.fingerprints })
})

it("replays after a crash between the durable pending write and publication", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  jest.mocked(f.host.storage.set).mockImplementationOnce(async (key, value) => {
    f.values.set(key, structuredClone(value))
    throw new Error("process stopped after pending write")
  })
  f.page([event()], "lost")
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  expect(f.publishEvent).not.toHaveBeenCalled()
  expect(f.values.get('calendar-sync:["a","cal"]')).toMatchObject({
    fingerprints: {},
    pending: { ev: {} },
  })
  await allowRetry()
  clearSyncForPlugin("feishu-calendar")
  f.host.sync = createSyncAPI("feishu-calendar", { hasPermission: () => true })
  f.page([event()], "rebuilt")
  expect(await createCalendarSync(f.host).syncCalendar("a", "cal")).toMatchObject({
    mode: "full",
    published: 1,
  })
  expect(f.publishEvent).toHaveBeenCalledTimes(1)
  expect(await cursor()).toMatchObject({ cursor: "rebuilt" })
})

it.each(["cancellation", "tombstone"])(
  "uses one deletion delivery identity when a %s loses its fingerprint and recovery uses the other path",
  async (first) => {
    const f = fixture()
    f.page([event("A")], "base")
    await f.sync.syncCalendar("a", "cal")
    const saved = f.values.get('calendar-sync:["a","cal"]') as {
      fingerprints: Record<string, string>
    }
    f.publishEvent.mockImplementationOnce(async (e) => {
      f.published.set(e.id, e)
      jest.mocked(f.host.storage.set).mockRejectedValueOnce(new Error("deletion fingerprint lost"))
      return { inserted: true }
    })
    if (first === "tombstone") await f.host.sync.reset(targetKey())
    f.page(first === "cancellation" ? [{ event_id: "ev", status: "cancelled" }] : [], "lost")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    await allowRetry()
    expect(
      (f.values.get('calendar-sync:["a","cal"]') as { pending: { ev: { previous: string } } })
        .pending.ev.previous
    ).toBe(saved.fingerprints.ev)
    if (first === "tombstone") await f.host.sync.reset(targetKey())
    f.page(first === "cancellation" ? [] : [{ event_id: "ev", status: "cancelled" }], "rebuilt")
    await f.sync.syncCalendar("a", "cal")
    const deletions = f.publishEvent.mock.calls.map(([e]) => e).slice(1)
    expect(deletions).toHaveLength(2)
    expect(new Set(deletions.map((e) => e.id)).size).toBe(1)
    expect(f.published.size).toBe(2)
    expect(f.values.get('calendar-sync:["a","cal"]')).toEqual({
      version: 2,
      fingerprints: { ev: `deleted:${Math.ceil(Date.now() / 86_400_000) + 30}` },
    })
    expect(await cursor()).toMatchObject({ cursor: "rebuilt" })
  }
)

it("settles an unseen pending creation with a tombstone even without a saved fingerprint", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  f.publishEvent.mockImplementationOnce(async (e) => {
    f.published.set(e.id, e)
    jest.mocked(f.host.storage.set).mockRejectedValueOnce(new Error("creation fingerprint lost"))
    return { inserted: true }
  })
  f.page([event()], "lost")
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  await allowRetry()
  f.page([], "rebuilt")
  await f.sync.syncCalendar("a", "cal")
  expect(f.publishEvent.mock.calls.at(-1)![0]).toMatchObject({
    eventType: "calendar.event.deleted",
    payload: { event: { event_id: "ev" } },
  })
  expect(f.values.get('calendar-sync:["a","cal"]')).toEqual({
    version: 2,
    fingerprints: { ev: expect.stringMatching(/^deleted:/) },
  })
})

it("loads a fingerprint state without pending publications", async () => {
  const f = fixture()
  f.page([event()], "base")
  await f.sync.syncCalendar("a", "cal")
  const key = 'calendar-sync:["a","cal"]'
  const saved = f.values.get(key) as { fingerprints: Record<string, string> }
  f.values.set(key, { version: 2, fingerprints: saved.fingerprints })
  await getDb().externalSyncCursors.clear()
  f.page([event()], "rebuilt")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ mode: "full", published: 0 })
  expect(f.publishEvent).toHaveBeenCalledTimes(1)
  expect(f.values.get(key)).toEqual({ version: 2, fingerprints: saved.fingerprints })
})

it("replays a pre-upgrade pending delivery using the original v2 identity", async () => {
  const f = fixture()
  const item = event()
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(item, Object.keys(item).sort()))
    .digest("hex")
  const digest = createHash("sha256")
    .update(JSON.stringify(["a", "cal", "ev", "created", "", fingerprint]))
    .digest("hex")
  const id = `feishu-calendar:${digest}`
  f.values.set('calendar-sync:["a","cal"]', { version: 2, fingerprints: {}, pending: { ev: {} } })
  f.published.set(id, item)
  f.page([item])
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
  expect(f.publishEvent).toHaveBeenCalledWith(expect.objectContaining({ id, deliveryId: id }))
  expect(f.published.size).toBe(1)
})

describe("Feishu calendar incremental sync", () => {
  it.each(["ConsumerGrantRequired", "ConnectionRevisionChanged", "ConnectionUnavailableError"])(
    "keeps the completed cursor when %s stops a read and does not prompt in background",
    async (name) => {
      const f = fixture()
      f.page([], "old-cursor")
      const sync = f.sync
      await sync.syncCalendar("a", "cal")
      f.request.mockRejectedValueOnce(Object.assign(new Error("Host refused read"), { name }))
      const result = await sync.syncSubscriptions()
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toMatch(
        /consumer-grant-required|connection-revision-changed|connection-unavailable/
      )
      expect(await cursor()).toMatchObject({ cursor: "old-cursor" })
      expect(f.host.integrations.checkAccountHealth).toHaveBeenCalledWith("a")
      expect(f.host.auth.connections.get).toHaveBeenCalledWith({
        service: "auth.feishu",
        scopes: ["calendar:calendar:readonly"],
      })
    }
  )

  it("retains its cursor when the connection revision changes during event publication", async () => {
    const f = fixture()
    f.page([], "old-cursor")
    const sync = f.sync
    await sync.syncCalendar("a", "cal")
    f.page([event()], "must-not-commit")
    f.publishEvent.mockImplementationOnce(async () => {
      jest.mocked(f.host.auth.connections.get).mockResolvedValue({
        ref: "ref-a",
        status: "connected",
        revision: 2,
        issuer: "https://accounts.feishu.cn",
      } as never)
      return { inserted: true }
    })
    await expect(sync.syncCalendar("a", "cal")).rejects.toMatchObject({
      name: "ConnectionRevisionChanged",
    })
    expect(await cursor()).toMatchObject({ cursor: "old-cursor" })
  })

  it("retains its cursor when the read grant is revoked during event publication", async () => {
    const f = fixture()
    f.page([], "old-cursor")
    const sync = f.sync
    await sync.syncCalendar("a", "cal")
    f.page([event()], "must-not-commit")
    f.publishEvent.mockImplementationOnce(async () => {
      jest.mocked(f.host.integrations.checkAccountHealth).mockResolvedValue({
        health: "degraded",
        code: "consumer-grant-required",
        checkedAt: "2026-11-01T00:00:00Z",
      })
      return { inserted: true }
    })
    await expect(sync.syncCalendar("a", "cal")).rejects.toMatchObject({
      name: "ConsumerGrantRequired",
    })
    expect(await cursor()).toMatchObject({ cursor: "old-cursor" })
  })

  it("paginates a full scan and persists the terminal sync token for the next scan", async () => {
    const f = fixture()
    f.page([event()], "", "p2")
    f.page([{ event_id: "ev2", summary: "Second" }], "s1")
    const first = await f.sync.syncCalendar("a", "cal")
    expect(first).toMatchObject({ pages: 2, published: 2, mode: "full" })
    expect(new URL(f.request.mock.calls[0][1]).searchParams.get("anchor_time")).toBe("0")
    expect(new URL(f.request.mock.calls[1][1]).searchParams.get("page_token")).toBe("p2")
    f.page([event("Updated")], "s2")
    await f.sync.syncCalendar("a", "cal")
    expect(new URL(f.request.mock.calls[2][1]).searchParams.get("sync_token")).toBe("s1")
    expect(f.publishEvent.mock.calls.at(-1)?.[0]).toMatchObject({
      eventType: "calendar.event.updated",
    })
  })

  it("does not advance a cursor after partial publish and replays with stable delivery ids", async () => {
    const f = fixture()
    f.page([event(), { event_id: "ev2", summary: "Second" }])
    f.publishEvent.mockImplementationOnce(async (e) => {
      f.published.set(e.id, e)
      return { inserted: true }
    })
    f.publishEvent.mockRejectedValueOnce(new Error("database unavailable"))
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    await allowRetry()
    f.page([event(), { event_id: "ev2", summary: "Second" }])
    await f.sync.syncCalendar("a", "cal")
    expect(f.publishEvent.mock.calls.filter(([e]) => eventIdOf(e) === "ev")).toHaveLength(1)
    expect(f.published.size).toBe(2)
    expect(new URL(f.request.mock.calls[1][1]).searchParams.has("sync_token")).toBe(false)
  })

  it("resets expired tokens and reconciles removals only after a complete full scan", async () => {
    const f = fixture()
    f.page([event()])
    await f.sync.syncCalendar("a", "cal")
    f.request.mockResolvedValueOnce({
      status: 400,
      headers: {},
      data: { code: 190008, msg: "expired" },
    })
    f.page([], "s2")
    await f.sync.syncCalendar("a", "cal")
    expect(new URL(f.request.mock.calls.at(-1)?.[1]).searchParams.has("sync_token")).toBe(false)
    expect(f.publishEvent.mock.calls.at(-1)?.[0]).toMatchObject({
      eventType: "calendar.event.deleted",
      payload: { event: { event_id: "ev" } },
    })
  })

  it("does not emit unchanged data, but does emit a later return to an earlier value", async () => {
    const f = fixture()
    const sync = f.sync
    for (const [title, token] of [
      ["A", "s1"],
      ["A", "s2"],
      ["B", "s3"],
      ["A", "s4"],
    ]) {
      f.page([event(title)], token)
      await sync.syncCalendar("a", "cal")
    }
    expect(f.publishEvent).toHaveBeenCalledTimes(3)
    expect(new Set(f.publishEvent.mock.calls.map(([e]) => e.id)).size).toBe(3)
  })

  it("publishes cancellation tombstones and isolates account/calendar checkpoints", async () => {
    const f = fixture()
    const sync = f.sync
    f.page([event()])
    await sync.syncCalendar("a", "cal")
    f.page([{ event_id: "ev", status: "cancelled" }], "s2")
    await sync.syncCalendar("a", "cal")
    expect(f.publishEvent.mock.calls.at(-1)?.[0]).toMatchObject({
      eventType: "calendar.event.deleted",
      resource: { kind: "calendar", id: "cal" },
    })
    f.page([event()])
    await sync.syncCalendar("b", "cal")
    expect(new URL(f.request.mock.calls.at(-1)?.[1]).searchParams.has("sync_token")).toBe(false)
  })

  it("refuses a missing terminal token and repeated page token without committing", async () => {
    const f = fixture()
    f.page([], "")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow(/sync.token/i)
    await f.host.sync.reset(targetKey())
    f.page([], "", "p")
    f.page([], "", "p")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow(/page.token/i)
  })

  it("does not publish the same cancellation twice during a full reset or a repeated delta", async () => {
    const f = fixture()
    const sync = f.sync
    f.page([event()])
    await sync.syncCalendar("a", "cal")
    f.request.mockResolvedValueOnce({ status: 400, headers: {}, data: { code: 190008 } })
    f.page([{ event_id: "ev", status: "cancelled" }], "s2")
    await sync.syncCalendar("a", "cal")
    f.page([{ event_id: "ev", status: "cancelled" }], "s3")
    await sync.syncCalendar("a", "cal")
    expect(f.publishEvent).toHaveBeenCalledTimes(2)
  })

  it("stops on cancellation before persisting a successful checkpoint", async () => {
    const f = fixture()
    const controller = new AbortController()
    controller.abort()
    await expect(f.sync.syncCalendar("a", "cal", controller.signal)).rejects.toThrow()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.values.size).toBe(0)
  })

  it("coalesces overlapping scans and discovers only enabled calendar subscriptions", async () => {
    const f = fixture()
    f.page([event()])
    const sync = f.sync
    await Promise.all([sync.syncCalendar("a", "cal"), sync.syncCalendar("a", "cal")])
    expect(f.request).toHaveBeenCalledTimes(1)
    f.page([], "s2")
    await sync.syncSubscriptions()
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it("enumerates account-wide subscriptions and deduplicates overlapping calendars", async () => {
    const f = fixture()
    ;(f.host.integrations.listSubscriptions as jest.Mock).mockResolvedValue([
      { enabled: true },
      { enabled: true, resourceKind: "calendar", resourceId: "cal" },
      { enabled: false, resourceKind: "calendar", resourceId: "disabled" },
    ])
    f.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        code: 0,
        data: { calendar_list: [{ calendar_id: "cal" }], has_more: true, page_token: "p2" },
      },
    })
    f.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { code: 0, data: { calendar_list: [{ calendar_id: "second" }], has_more: false } },
    })
    f.page([])
    f.page([])
    const result = await f.sync.syncSubscriptions()
    expect(result.errors).toEqual([])
    expect(result.results.map((r) => r.calendarId)).toEqual(["cal", "second"])
    expect(f.request).toHaveBeenCalledTimes(4)
  })

  it("still syncs explicitly subscribed calendars when account-wide discovery fails", async () => {
    const f = fixture()
    ;(f.host.integrations.listSubscriptions as jest.Mock).mockResolvedValue([
      { enabled: true },
      { enabled: true, resourceKind: "calendar", resourceId: "cal" },
    ])
    f.request.mockRejectedValueOnce(new Error("calendar list unavailable"))
    f.page([event()])
    const result = await f.sync.syncSubscriptions()
    expect(result.results.map((r) => r.calendarId)).toEqual(["cal"])
    expect(result.errors).toEqual(["Calendar discovery failed for account a: calendar-unavailable"])
    expect(f.publishEvent).toHaveBeenCalledTimes(1)
  })

  it("lets one caller of a coalesced scan leave without cancelling the others", async () => {
    const f = fixture()
    const first = new AbortController()
    f.request.mockImplementationOnce(async () => {
      first.abort()
      return {
        status: 200,
        headers: {},
        data: { code: 0, data: { items: [event()], has_more: false, sync_token: "s1" } },
      }
    })
    const leaving = f.sync.syncCalendar("a", "cal", first.signal)
    const staying = f.sync.syncCalendar("a", "cal", new AbortController().signal)
    await expect(leaving).rejects.toThrow("cancelled")
    await expect(staying).resolves.toMatchObject({ calendarId: "cal", published: 1 })
    expect(f.request).toHaveBeenCalledTimes(1)
    expect(await cursor()).toMatchObject({ cursor: "s1" })
  })

  it("cancels the shared scan once every caller has left, and starts afresh for a new caller", async () => {
    const f = fixture()
    f.page([], "base")
    await f.sync.syncCalendar("a", "cal")
    const first = new AbortController()
    const second = new AbortController()
    f.request.mockImplementationOnce(async () => {
      first.abort()
      second.abort()
      return {
        status: 200,
        headers: {},
        data: { code: 0, data: { items: [event()], has_more: false, sync_token: "dropped" } },
      }
    })
    const a = f.sync.syncCalendar("a", "cal", first.signal)
    const b = f.sync.syncCalendar("a", "cal", second.signal)
    await expect(a).rejects.toThrow("cancelled")
    await expect(b).rejects.toThrow("cancelled")
    // The abandoned transport stops before it commits anything.
    await allowRetry()
    f.page([], "fresh")
    await expect(f.sync.syncCalendar("a", "cal")).resolves.toMatchObject({ calendarId: "cal" })
    expect(f.publishEvent).not.toHaveBeenCalled()
    expect(await cursor()).toMatchObject({ cursor: "fresh" })
  })

  it("cancels a coalesced scan for every caller when the plugin is disposed", async () => {
    const f = fixture()
    const lifecycle = new AbortController()
    const sync = createCalendarSync(f.host, lifecycle.signal)
    f.request.mockImplementationOnce(async () => {
      lifecycle.abort()
      return {
        status: 200,
        headers: {},
        data: { code: 0, data: { items: [event()], has_more: false, sync_token: "s1" } },
      }
    })
    const withoutSignal = sync.syncCalendar("a", "cal")
    const withSignal = sync.syncCalendar("a", "cal", new AbortController().signal)
    await expect(withoutSignal).rejects.toThrow()
    await expect(withSignal).rejects.toThrow()
    expect(f.publishEvent).not.toHaveBeenCalled()
  })

  it("aborts an in-flight scan on plugin disposal and keeps the previous checkpoint", async () => {
    const f = fixture()
    const lifecycle = new AbortController()
    const sync = createCalendarSync(f.host, lifecycle.signal)
    f.page([event()], "s1")
    await sync.syncCalendar("a", "cal")
    f.request.mockImplementationOnce(async () => {
      lifecycle.abort()
      return {
        status: 200,
        headers: {},
        data: { code: 0, data: { items: [event("changed")], has_more: false, sync_token: "s2" } },
      }
    })
    await expect(sync.syncCalendar("a", "cal")).rejects.toThrow()
    expect(await cursor()).toMatchObject({ cursor: "s1" })
    expect(f.publishEvent).toHaveBeenCalledTimes(1)
  })

  it("keeps identical event ids in different calendars in separate Inbox threads", async () => {
    const f = fixture()
    const sync = f.sync
    f.page([event()])
    await sync.syncCalendar("a", "first")
    f.page([event()])
    await sync.syncCalendar("a", "second")
    const payloads = f.publishEvent.mock.calls.map(
      ([e]) => (e as unknown as { payload: { threadKey: string } }).payload
    )
    expect(payloads[0].threadKey).not.toEqual(payloads[1].threadKey)
  })
})

it("resumes the failed incremental page using the Host checkpoint", async () => {
  const f = fixture()
  f.page([event()], "base")
  await f.sync.syncCalendar("a", "cal")
  f.page([event("updated")], "", "page-two")
  f.request.mockRejectedValueOnce(new Error("private response"))
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
  expect(await cursor()).toMatchObject({
    cursor: "base",
    generation: { mode: "incremental", page: "page-two" },
  })
  await allowRetry()
  f.page([{ event_id: "ev2", summary: "second" }], "next")
  await f.sync.syncCalendar("a", "cal")
  expect(new URL(f.request.mock.calls.at(-1)![1]).searchParams.get("page_token")).toBe("page-two")
  expect(await cursor()).toMatchObject({ cursor: "next" })
})

it("ignores a checkpoint in an older shape and rebuilds it from a full scan", async () => {
  const f = fixture()
  f.page([event()], "first")
  await f.sync.syncCalendar("a", "cal")
  const storageKey = [...f.values.keys()][0]
  const saved = f.values.get(storageKey) as { fingerprints: Record<string, string> }
  f.values.set(storageKey, {
    version: 1,
    fingerprints: saved.fingerprints,
    syncToken: "old-token",
    pending: { id: "old-generation", mode: "incremental", startedAt: "2026-11-01T00:00:00Z" },
  })
  await getDb().externalSyncCursors.clear()
  f.page([event()], "fresh")
  await f.sync.syncCalendar("a", "cal")
  expect(new URL(f.request.mock.calls.at(-1)![1]).searchParams.has("sync_token")).toBe(false)
  // Nothing from the older checkpoint is read: the event counts as new.
  expect(f.publishEvent).toHaveBeenCalledTimes(2)
  expect(f.publishEvent.mock.calls[1][0]).toMatchObject({ eventType: "calendar.event.created" })
  expect(f.values.get(storageKey)).toEqual({ version: 2, fingerprints: saved.fingerprints })
  expect(await cursor()).toMatchObject({ cursor: "fresh" })
})

it("publishes nothing when a write-ahead entry does not persist", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  // ctx.storage logs and swallows quota failures: the write "succeeds".
  jest.mocked(f.host.storage.set).mockImplementationOnce(async () => undefined)
  f.page([event("Changed")], "next")
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow()
  expect(f.publishEvent).not.toHaveBeenCalled()
  expect(await cursor()).toMatchObject({ cursor: "base" })
})

it.each([
  [429, undefined],
  [200, 99991400],
])("retains the cursor and obeys backoff for HTTP %s / code %s", async (status, code) => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  f.request.mockResolvedValueOnce({
    status,
    headers: { "retry-after": "60" },
    data: { code: code ?? 99991400 },
  })
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("rate-limited")
  expect(await cursor()).toMatchObject({ cursor: "base", lastErrorCode: "rate-limited" })
  const calls = f.request.mock.calls.length
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("rate-limited")
  expect(f.request).toHaveBeenCalledTimes(calls)
})

it("dedupes unchanged fingerprints after a 190008 full rebuild", async () => {
  const f = fixture()
  f.page([event()], "base")
  await f.sync.syncCalendar("a", "cal")
  f.request.mockResolvedValueOnce({ status: 400, headers: {}, data: { code: 190008 } })
  f.page([event()], "rebuilt")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ mode: "full", published: 0 })
  expect(f.publishEvent).toHaveBeenCalledTimes(1)
  expect(await cursor()).toMatchObject({ cursor: "rebuilt" })
})

it("recovers polling after consumer access cleanup without reusing its old cursor", async () => {
  const f = fixture()
  f.page([event()], "old")
  await f.sync.syncCalendar("a", "cal")
  expect(
    await purgeDerivedData({
      kind: "consumer",
      ref: "ref-a" as never,
      consumerPluginId: "feishu-calendar",
    })
  ).toMatchObject({ failed: [] })
  expect(await cursor()).toBeUndefined()
  f.page([event()], "fresh")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ mode: "full", published: 0 })
  expect(f.publishEvent).toHaveBeenCalledTimes(1)
  expect(await cursor()).toMatchObject({ cursor: "fresh" })
})

it("reports why the Host cancelled a run when access is revoked mid-scan", async () => {
  const f = fixture()
  f.request.mockImplementationOnce(async () => {
    jest.mocked(f.host.integrations.checkAccountHealth).mockResolvedValue({
      health: "unhealthy",
      code: "consumer-grant-required",
      checkedAt: "2026-11-01T00:00:00Z",
    } as never)
    await purgeDerivedData({
      kind: "consumer",
      ref: "ref-a" as never,
      consumerPluginId: "feishu-calendar",
    })
    return {
      status: 200,
      headers: {},
      data: { code: 0, data: { items: [event()], has_more: false, sync_token: "late" } },
    }
  })
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toMatchObject({
    name: "ConsumerGrantRequired",
  })
  expect(f.publishEvent).not.toHaveBeenCalled()
  expect(await cursor()).toBeUndefined()
})

it("rejects an account switching connection references at the same revision in complete", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  f.page([event()], "must-not-commit")
  f.publishEvent.mockImplementationOnce(async () => {
    jest
      .mocked(f.host.integrations.listAccounts)
      .mockResolvedValue([{ id: "a", enabled: true, connectionId: "ref-b" }] as never)
    jest
      .mocked(f.host.auth.connections.get)
      .mockResolvedValue({ ref: "ref-b", revision: 1, status: "connected" } as never)
    return { inserted: true }
  })
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toMatchObject({
    name: "ConnectionRevisionChanged",
  })
  expect(await cursor()).toMatchObject({ cursor: "base" })
})

it("delivers every settled A-to-B transition after A-to-B-to-A-to-B", async () => {
  const f = fixture()
  for (const title of ["A", "B", "A", "B"]) {
    f.page([event(title)])
    await f.sync.syncCalendar("a", "cal")
  }
  expect(f.publishEvent).toHaveBeenCalledTimes(4)
  expect(f.publishEvent.mock.calls[1][0].id).not.toBe(f.publishEvent.mock.calls[3][0].id)
  expect(f.published.size).toBe(4)
})

it("delivers repeated deletion and restoration of the same event", async () => {
  const f = fixture()
  const cancelled = { event_id: "ev", status: "cancelled" }
  for (const value of [event(), cancelled, event(), cancelled, event()]) {
    f.page([value])
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 1 })
  }
  expect(f.published.size).toBe(5)
})

it("rotates the pending delivery when the remote target changes during recovery", async () => {
  const f = fixture()
  f.page([event("A")])
  await f.sync.syncCalendar("a", "cal")
  for (const title of ["B", "A"]) {
    f.page([event(title)])
    f.publishEvent.mockImplementationOnce(async (e) => {
      f.published.set(e.id, e)
      jest.mocked(f.host.storage.set).mockRejectedValueOnce(new Error("fingerprint lost"))
      return { inserted: true }
    })
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    await allowRetry()
  }
  f.page([event("B")])
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 1 })
  expect(f.published.size).toBe(4)
})

it("gives blank and missing event summaries stable distinct Inbox titles", async () => {
  const f = fixture()
  const events = [
    { event_id: "blank", summary: "  " },
    { event_id: "empty", summary: "" },
    { event_id: "missing" },
  ]
  f.page(events)
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 3 })
  expect(f.publishEvent.mock.calls.map(([e]) => e)).toMatchObject(
    events.map((e) => ({
      payload: {
        title: e.event_id,
        threadKey: JSON.stringify(["cal", e.event_id]),
        change: "created",
      },
    }))
  )
  const pluginId = "feishu-calendar"
  const { id, label, resourceKinds, eventTypes, inboxProjections } = feishuCalendarIntegration
  registerIntegrationDefinitions({
    pluginId,
    definitions: [
      { id, label, resourceKinds, eventTypes, inboxProjections, actions: [], authStrategies: [] },
    ],
    handlers: {},
  })
  try {
    const account = await createIntegrationAccount(pluginId, {
      integrationId: id,
      providerId: "feishu",
      authSessionId: "test",
      remoteAccountId: "a",
      label: "Calendar",
    })
    await createIntegrationSubscription(pluginId, {
      integrationId: id,
      accountId: account.id,
      resourceKind: "calendar",
      resourceId: "cal",
      eventTypes: ["calendar.event.created"],
      inboxProjectionId: "calendar-event",
    })
    for (const [envelope] of f.publishEvent.mock.calls) {
      const event = { ...envelope, accountId: account.id } as Parameters<
        typeof publishIntegrationEvent
      >[1]
      expect((await publishIntegrationEvent(pluginId, event)).inbox.admitted).toBe(1)
      expect((await publishIntegrationEvent(pluginId, event)).inserted).toBe(false)
    }
    expect(await getDb().messages.count()).toBe(3)
    expect((await getDb().sessions.toArray()).map((s) => s.title).sort()).toEqual([
      "blank",
      "empty",
      "missing",
    ])
  } finally {
    __resetIntegrationRegistryForTesting()
  }
  f.page(events, "s2")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
})

it.each([
  undefined,
  { version: 1 },
  { version: 2, fingerprints: [] },
  { version: 2, fingerprints: { bad: 3 } },
])("stops before an incremental request if the baseline is unavailable (%p)", async (missing) => {
  const f = fixture()
  f.page([{ event_id: "a" }, { event_id: "b" }], "base")
  await f.sync.syncCalendar("a", "cal")
  const key = 'calendar-sync:["a","cal"]'
  const previous = f.values.get(key)
  jest.mocked(f.host.storage.get).mockResolvedValueOnce(missing)
  f.page([{ event_id: "b", summary: "changed" }], "next")
  await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow(/checkpoint.*(restore|reset)/i)
  expect(f.request).toHaveBeenCalledTimes(1)
  expect(f.values.get(key)).toEqual(previous)
  expect(await cursor()).toMatchObject({ cursor: "base" })
  await allowRetry()
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 1 })
  expect(f.publishEvent.mock.calls.at(-1)?.[0]).toMatchObject({
    eventType: "calendar.event.updated",
  })
  expect(Object.keys((f.values.get(key) as { fingerprints: object }).fingerprints).sort()).toEqual([
    "a",
    "b",
  ])
})

it("names the missing checkpoint in scheduled sync diagnostics", async () => {
  const f = fixture()
  f.page([event()], "base")
  await f.sync.syncCalendar("a", "cal")
  f.values.clear()
  expect((await f.sync.syncSubscriptions()).errors).toEqual([
    "Calendar synchronization failed for account a, calendar cal: calendar-checkpoint-unavailable",
  ])
  expect((await cursor())?.cursor).toBe("base")
})

it("persists an empty baseline before committing a cursor", async () => {
  const f = fixture()
  f.page([], "base")
  await f.sync.syncCalendar("a", "cal")
  expect(f.values.get('calendar-sync:["a","cal"]')).toEqual({ version: 2, fingerprints: {} })
  f.page([event()], "next")
  expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ mode: "incremental", published: 1 })
})

describe("checkpoint writes", () => {
  const key = 'calendar-sync:["a","cal"]'
  const many = (count: number, summary = "A") =>
    Array.from({ length: count }, (_, i) => ({ ...event(summary), event_id: `ev${i}` }))
  const writes = (f: ReturnType<typeof fixture>) => jest.mocked(f.host.storage.set).mock.calls
  type Checkpoint = {
    fingerprints: Record<string, string>
    pending?: Record<string, { nonce?: string }>
  }
  const saved = (f: ReturnType<typeof fixture>) => f.values.get(key) as Checkpoint

  it.each([1, 50, 500])("settles a page of %i new events in two writes", async (count) => {
    const f = fixture()
    f.page(many(count))
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: count })
    expect(writes(f)).toHaveLength(2)
    expect(Object.keys(saved(f).fingerprints)).toHaveLength(count)
    expect(saved(f).pending).toBeUndefined()
  })

  it("compacts legacy deletion markers under the shared quota and updates only touched segments", async () => {
    const f = fixture()
    const deletedId = (i: number) => `event-${String(i).padStart(30, "0")}`
    const deleted = Array.from({ length: 22500 }, (_, i) => [
      deletedId(i),
      `deleted:${"1".repeat(64)}`,
    ])
    f.values.set(key, { version: 2, fingerprints: Object.fromEntries(deleted) })
    const bytes = (k: string, v: unknown) => 2 * (50 + k.length + JSON.stringify(v).length)
    const usage = () => [...f.values].reduce((n, [k, v]) => n + bytes(k, v), 0)
    const quota = 5 * 1024 * 1024
    expect(usage()).toBeLessThan(quota)
    jest.mocked(f.host.storage.set).mockImplementation(async (k, v) => {
      const old = f.values.has(k) ? bytes(k, f.values.get(k)) : 0
      if (usage() - old + bytes(k, v) > quota) throw new Error("Plugin storage limit exceeded")
      f.values.set(k, structuredClone(v))
    })
    const added = many(500).map((item, i) => ({
      ...item,
      event_id: `new-event-${String(i).padStart(26, "0")}`,
    }))
    f.page(added)
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 500 })
    expect(writes(f).length).toBeLessThan(100)
    expect(usage()).toBeLessThan(quota)
    jest.mocked(f.host.storage.set).mockClear()
    const changed = { ...added[0], summary: "B" }
    const late = { event_id: deletedId(0), status: "cancelled" }
    f.page([late, changed], "s2")
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 1 })
    expect(f.publishEvent.mock.calls.at(-1)?.[0]).toMatchObject({
      eventType: "calendar.event.updated",
    })
    expect(writes(f).reduce((n, [k, v]) => n + bytes(k, v), 0)).toBeLessThan(300_000)
    f.page([late, changed], "s3")
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
    const now = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000)
    try {
      f.page([changed], "s4")
      expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
      expect(usage()).toBeLessThan(200_000)
    } finally {
      now.mockRestore()
    }
  })

  it("replays the original delivery if a segment was persisted before settlement stopped", async () => {
    const f = fixture()
    f.page(many(500), "", "p2")
    f.page(
      many(500).map((e) => ({ ...e, event_id: `b-${e.event_id}` })),
      "",
      "p3"
    )
    f.page(
      many(100).map((e) => ({ ...e, event_id: `c-${e.event_id}` })),
      "base"
    )
    await f.sync.syncCalendar("a", "cal")
    expect(f.values.size).toBeGreaterThan(1)
    const all = f.publishEvent.mock.calls.map(
      ([item]) => (item as unknown as { payload: { event: object } }).payload.event
    )
    const changed = { ...all[0], summary: "B" }
    f.publishEvent.mockClear()
    let stopped = false
    jest.mocked(f.host.storage.set).mockImplementation(async (k, v) => {
      f.values.set(k, structuredClone(v))
      if (k !== key && !stopped) {
        stopped = true
        throw new Error("interrupted before journal commit")
      }
    })
    f.page([changed], "lost")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    expect(stopped).toBe(true)
    expect(await cursor()).toMatchObject({ cursor: "base" })
    expect(f.publishEvent).toHaveBeenCalledTimes(1)
    await allowRetry()
    f.page([changed, ...all.slice(1, 500)], "", "p2")
    f.page(all.slice(500, 1000), "", "p3")
    f.page(all.slice(1000), "rebuilt")
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
    expect(f.publishEvent).toHaveBeenCalledTimes(2)
    expect(f.publishEvent.mock.calls[0][0].id).toBe(f.publishEvent.mock.calls[1][0].id)
    expect(f.published.size).toBe(1101)
    expect(saved(f).pending).toBeUndefined()
  })

  it("writes nothing for an unchanged page", async () => {
    const f = fixture()
    f.page(many(3))
    await f.sync.syncCalendar("a", "cal")
    jest.mocked(f.host.storage.set).mockClear()
    f.page(many(3), "s2")
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 0 })
    expect(writes(f)).toHaveLength(0)
  })

  it("bounds the write-ahead entries of a calendar-wide tombstone run", async () => {
    const f = fixture()
    f.page(many(500), "", "p2")
    f.page(
      many(101).map((item) => ({ ...item, event_id: `more-${item.event_id}` })),
      "s1"
    )
    await f.sync.syncCalendar("a", "cal")
    jest.mocked(f.host.storage.set).mockClear()
    await f.host.sync.reset(targetKey())
    f.page([], "s2")
    expect(await f.sync.syncCalendar("a", "cal")).toMatchObject({ published: 601 })
    expect(
      writes(f).map(([, value]) => Object.keys((value as Checkpoint).pending ?? {}).length)
    ).toEqual([500, 0, 101, 0])
  })

  // One page of three is: write-ahead, three publications, settlement. A step
  // is interrupted before or after it took effect.
  it.each(
    ["write-ahead", "publish 0", "publish 1", "publish 2", "settle"].flatMap((step) => [
      [step, "before"],
      [step, "after"],
    ])
  )("neither loses nor repeats a change when %s stops %s taking effect", async (step, when) => {
    const f = fixture()
    f.page(many(3, "A"), "base")
    await f.sync.syncCalendar("a", "cal")
    f.published.clear()
    f.publishEvent.mockClear()

    let dead = false
    let set = 0
    let publish = 0
    const run = async <T>(name: string, effect: () => T | Promise<T>): Promise<T> => {
      if (dead) throw new Error("process stopped")
      if (name === step) dead = true
      if (name === step && when === "before") throw new Error("process stopped")
      const result = await effect()
      if (name === step) throw new Error("process stopped")
      return result
    }
    const store = async (k: string, value: unknown) => {
      f.values.set(k, structuredClone(value))
    }
    const accept = async (e: { id: string }) => {
      const inserted = !f.published.has(e.id)
      f.published.set(e.id, e)
      return { inserted }
    }
    jest
      .mocked(f.host.storage.set)
      .mockImplementation((k, value) =>
        run(set++ === 0 ? "write-ahead" : "settle", () => store(k, value))
      )
    f.publishEvent.mockImplementation((e) => run(`publish ${publish++}`, () => accept(e)))
    f.page(many(3, "B"), "lost")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    expect(dead).toBe(true)

    // A new process reads only what reached the disk.
    jest.mocked(f.host.storage.set).mockImplementation(store)
    f.publishEvent.mockImplementation(accept)
    clearSyncForPlugin("feishu-calendar")
    f.host.sync = createSyncAPI("feishu-calendar", { hasPermission: () => true })
    const restarted = createCalendarSync(f.host)
    await allowRetry()
    f.page(many(3, "B"), "rebuilt")
    await restarted.syncCalendar("a", "cal")
    expect([...f.published.values()].map((e) => eventIdOf(e as { id: string })).sort()).toEqual([
      "ev0",
      "ev1",
      "ev2",
    ])
    expect(saved(f).pending).toBeUndefined()

    // The next independent change is a new delivery for every event.
    f.page(many(3, "A"), "s3")
    expect(await restarted.syncCalendar("a", "cal")).toMatchObject({ published: 3 })
    expect(f.published.size).toBe(6)
  })

  it("keeps only the doubtful delivery pending when a publication fails mid-page", async () => {
    const f = fixture()
    f.page([], "base")
    await f.sync.syncCalendar("a", "cal")
    f.publishEvent.mockResolvedValueOnce({ inserted: true })
    f.publishEvent.mockRejectedValueOnce(new Error("database unavailable"))
    f.page(many(3), "lost")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    expect(Object.keys(saved(f).fingerprints)).toEqual(["ev0"])
    expect(Object.keys(saved(f).pending!)).toEqual(["ev1"])
    const attempted = f.publishEvent.mock.calls.at(-1)![0].id

    // The retry stops before it reaches ev1 again: ev1 keeps its nonce.
    const doubtful = saved(f).pending!.ev1
    f.publishEvent.mockRejectedValueOnce(new Error("database unavailable"))
    await allowRetry()
    f.page([{ ...event("New"), event_id: "ev0" }, ...many(3).slice(1)], "lost")
    await expect(f.sync.syncCalendar("a", "cal")).rejects.toThrow("sync-failed")
    expect(Object.keys(saved(f).pending!).sort()).toEqual(["ev0", "ev1"])
    expect(saved(f).pending!.ev1).toEqual(doubtful)

    await allowRetry()
    f.page(many(3), "rebuilt")
    await f.sync.syncCalendar("a", "cal")
    const retried = f.publishEvent.mock.calls.filter(([e]) => eventIdOf(e) === "ev1")
    expect(retried.map(([e]) => e.id)).toEqual([attempted, attempted])
  })
})
