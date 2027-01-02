import { monitor } from "./monitor"
import { fixture, issue, NOW, pr, SHA } from "./devin-bot.test-helpers"
import { workId } from "./github"

function polling(mode: "implement" | "review" | "repair" = "implement") {
  const f = fixture(mode)
  f.run.event.triggerId = "poll"
  f.run.event.source = "schedule"
  return f
}

it("recovers completed CI without dispatching a new review or model run", async () => {
  const f = recovering()
  const normal = f.mocks.request.getMockImplementation()!
  f.mocks.request.mockImplementation((binding, url) =>
    url.includes("/actions/runs?")
      ? Promise.resolve({
          status: 200,
          headers: {},
          data: {
            workflow_runs: [{ id: 22, head_sha: SHA, status: "completed", conclusion: "success" }],
          },
        })
      : normal(binding, url)
  )
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.memory.get(f.key)).toMatchObject({ attempts: 0, ciStatus: "completed" })
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
  expect(f.mocks.agent).not.toHaveBeenCalled()
  expect(f.mocks.action).not.toHaveBeenCalled()
})

it.each(["workflow", "check"])(
  "latest successful %s supersedes historical pending executions",
  async (kind) => {
    const f = recovering()
    const normal = f.mocks.request.getMockImplementation()!
    f.mocks.request.mockImplementation((binding, url) => {
      if (url.includes("/actions/runs?"))
        return Promise.resolve({
          status: 200,
          headers: {},
          data: {
            workflow_runs:
              kind === "workflow"
                ? [
                    {
                      id: 1,
                      workflow_id: 5,
                      head_sha: SHA,
                      status: "in_progress",
                      conclusion: null,
                    },
                    {
                      id: 2,
                      workflow_id: 5,
                      head_sha: SHA,
                      status: "completed",
                      conclusion: "success",
                    },
                  ]
                : [],
          },
        })
      if (url.includes("/check-runs"))
        return Promise.resolve({
          status: 200,
          headers: {},
          data: {
            check_runs:
              kind === "check"
                ? [
                    {
                      id: 1,
                      name: "test",
                      app: { id: 5 },
                      head_sha: SHA,
                      status: "in_progress",
                      conclusion: null,
                    },
                    {
                      id: 2,
                      name: "test",
                      app: { id: 5 },
                      head_sha: SHA,
                      status: "completed",
                      conclusion: "success",
                    },
                  ]
                : [],
          },
        })
      return normal(binding, url)
    })
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.memory.get(f.key)).toMatchObject({ ciStatus: "completed" })
    expect(f.mocks.enqueue).not.toHaveBeenCalled()
  }
)

function recovering(mode: "implement" | "repair" = "implement") {
  const f = polling("repair")
  const source = {
    ...f.work,
    number: 7,
    kind: mode === "implement" ? ("issue" as const) : ("pr" as const),
    mode,
  }
  const publication = {
    sourceRunId: "published-run",
    repository: f.config.repository,
    branch: f.item.head!.ref,
    headSha: SHA,
    snapshotId: "snapshot",
    sourcePayload: source,
  }
  f.item.body = `Summary\n<!-- cognia-github-devin:${workId(source)} -->`
  const installation = f.mocks.getInstallation.getMockImplementation()!
  const publications = [publication]
  f.mocks.getInstallation.mockImplementation(async () => ({
    ...(await installation()),
    publications,
  }))
  return {
    ...f,
    source,
    publication,
    publications,
    key: `published:v1:install:${f.config.repository.toLowerCase()}:8`,
  }
}

it.each(["poll", "self-ci"])(
  "recovers exact published PR correlation after storage loss through %s",
  async (source) => {
    const f = recovering()
    f.item.created_at = new Date(NOW - 60_000).toISOString()
    if (source === "self-ci") {
      f.run.event.source = "integration"
      f.run.event.type = "check_run.completed"
      f.run.event.provenance.selfProduced = true
      f.run.event.payload = {
        repository: { full_name: f.config.repository },
        check_run: { head_sha: SHA, pull_requests: [{ number: 8 }] },
      }
    }
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.memory.get(f.key)).toMatchObject({
      attempts: 0,
      sourceRunId: "published-run",
      parentNumber: 7,
      headSha: SHA,
      ciStatus: "failed",
    })
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
    expect(f.mocks.enqueue).toHaveBeenCalledWith(
      "run",
      expect.objectContaining({
        payload: expect.objectContaining({ mode: "repair", revision: SHA }),
      })
    )
    f.memo.clear()
    await monitor(f.context, f.run, f.config, () => NOW + 60_001)
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
  }
)

it.each([
  "repository",
  "branch",
  "sha",
  "fork",
  "marker",
  "payload",
  "review",
  "ambiguous",
  "issue",
  "no-head",
])("does not recover unverified publication %s", async (condition) => {
  const f = recovering()
  if (condition === "repository") f.publication.repository = "other/repository"
  if (condition === "branch") f.publication.branch = "other"
  if (condition === "sha") f.publication.headSha = "b".repeat(40)
  if (condition === "fork") f.item.head!.repo = null
  if (condition === "marker") f.item.body = "<!-- cognia-github-devin:unrelated -->"
  if (condition === "payload") f.publication.sourcePayload = { ...f.source, number: -1 }
  if (condition === "review")
    Object.assign(f.publication.sourcePayload, { kind: "pr", mode: "review" })
  if (condition === "ambiguous")
    f.publications.push({ ...f.publication, sourceRunId: "different-run" })
  if (condition === "issue" || condition === "no-head") {
    delete f.item.head
    if (condition === "no-head") f.item.pull_request = { url: "https://api.github.com/pulls/8" }
  }
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.memory.has(f.key)).toBe(false)
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
})

it.each(["external", "known", "recovered", "unresolved", "cycle"])(
  "recovers a repair publication with bounded %s parent lineage",
  async (condition) => {
    const f = recovering("repair")
    const parent = structuredClone(pr)
    parent.number = 7
    parent.head!.ref = "parent"
    const parentWork = {
      ...f.source,
      kind: "issue" as const,
      mode: "implement" as const,
      number: 6,
    }
    if (condition !== "external") parent.body = `<!-- cognia-github-devin:${workId(parentWork)} -->`
    if (condition === "known")
      f.memory.set(`published:v1:install:${f.config.repository.toLowerCase()}:7`, { attempts: 1 })
    if (condition === "recovered")
      f.publications.push({
        ...f.publication,
        branch: "parent",
        sourceRunId: "parent-run",
        sourcePayload: parentWork,
      })
    if (condition === "cycle") {
      Object.assign(f.source, { number: 8 })
      f.item.body = `<!-- cognia-github-devin:${workId(f.source)} -->`
    }
    const normal = f.mocks.request.getMockImplementation()!
    f.mocks.request.mockImplementation((binding, url) =>
      url.endsWith("/pulls/7")
        ? Promise.resolve({ status: 200, headers: {}, data: parent })
        : normal(binding, url)
    )
    await monitor(f.context, f.run, f.config, () => NOW)
    const attempts = condition === "external" || condition === "recovered" ? 1 : 2
    expect(f.memory.get(f.key)).toMatchObject({ attempts, sourceRunId: "published-run" })
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(attempts === 1 ? 1 : 0)
  }
)
it.each(["pending", "completed", "failed"])(
  "records meaningful published-head CI %s transitions once",
  async (ciStatus) => {
    const f = polling(ciStatus === "failed" ? "repair" : "review")
    f.item.body = "<!-- cognia-github-devin:owned -->"
    const key = `published:v1:install:${f.config.repository.toLowerCase()}:8`
    f.memory.set(key, { attempts: 0, headSha: SHA, sourceRunId: "parent" })
    if (ciStatus === "completed") {
      const normal = f.mocks.request.getMockImplementation()!
      f.mocks.request.mockImplementation((binding, url) =>
        url.includes("/check-runs")
          ? Promise.resolve({
              status: 200,
              headers: {},
              data: {
                check_runs: [
                  {
                    id: 1,
                    name: "test",
                    head_sha: SHA,
                    status: "completed",
                    conclusion: "success",
                  },
                ],
              },
            })
          : normal(binding, url)
      )
    }
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.memory.get(key)).toMatchObject({ ciStatus, sourceRunId: "parent" })
    expect(f.run.log).toHaveBeenCalledTimes(1)
    f.memo.clear()
    await monitor(f.context, f.run, f.config, () => NOW + 60_001)
    expect(f.run.log).toHaveBeenCalledTimes(1)
  }
)
it.each(["matched", "wrong-sha", "missing-run", "moved-head", "unrelated-event"])(
  "allows only correlated self-produced CI: %s",
  async (condition) => {
    const f = polling("repair")
    f.item.body = "<!-- cognia-github-devin:owned -->"
    f.run.event.source = "integration"
    f.run.event.type =
      condition === "unrelated-event" ? "pull_request.opened" : "check_run.completed"
    f.run.event.provenance.selfProduced = true
    f.run.event.payload = {
      repository: { full_name: f.config.repository },
      check_run: { head_sha: SHA, pull_requests: [{ number: 8 }] },
    }
    f.memory.set(`published:v1:install:${f.config.repository.toLowerCase()}:8`, {
      attempts: 0,
      headSha: condition === "wrong-sha" ? "b".repeat(40) : SHA,
      ...(condition === "missing-run" ? {} : { sourceRunId: "parent-run" }),
    })
    if (condition === "moved-head") f.item.head!.sha = "b".repeat(40)
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(condition === "matched" ? 1 : 0)
    if (condition === "matched")
      expect(f.mocks.enqueue).toHaveBeenCalledWith(
        "run",
        expect.objectContaining({
          payload: expect.objectContaining({ mode: "repair", revision: SHA }),
        })
      )
  }
)
it("queues new issues without invoking Devin or waiting for approval", async () => {
  const f = polling()
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({
      triggerId: "work",
      eventId: expect.stringContaining("issue/7/implement/"),
      payload: expect.objectContaining({ repository: f.config.repository }),
    })
  )
  expect(f.mocks.agent).not.toHaveBeenCalled()
  expect(f.mocks.approval).not.toHaveBeenCalled()
  expect(f.mocks.recordMonitor).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ lastSuccessAt: NOW })
  )
})
it("does not execute the historical backlog", async () => {
  const f = polling()
  f.item.created_at = new Date(NOW - 60_000).toISOString()
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
})
it("promotes a pre-arming manual scan cursor to the activation watermark", async () => {
  const f = polling()
  const previousWatermark = NOW - 120_000
  f.memory.set(`monitor:v1:install:${f.config.repository.toLowerCase()}`, {
    version: 1,
    watermark: previousWatermark,
    since: new Date(previousWatermark).toISOString(),
    pulls: [],
  })
  f.item.created_at = new Date(NOW - 60_000).toISOString()
  f.mocks.getInstallation.mockResolvedValue({
    id: "install",
    createdAt: previousWatermark,
    activatedAt: NOW,
    webhookEnabled: false,
    config: {},
    triggerState: {},
  })
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
  expect(f.memory.get(`monitor:v1:install:${f.config.repository.toLowerCase()}`)).toMatchObject({
    watermark: NOW,
    since: new Date(NOW).toISOString(),
  })
  expect(f.mocks.request).toHaveBeenCalledWith(
    expect.anything(),
    expect.stringContaining(`since=${encodeURIComponent(new Date(NOW).toISOString())}`),
    expect.anything()
  )
})
it("backfills only explicitly selected item numbers, including form text", async () => {
  const f = polling()
  f.item.created_at = new Date(NOW - 60_000).toISOString()
  f.run.event.triggerId = "backfill"
  f.run.event.payload = { numbers: "7" }
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
  f.run.event.payload = { numbers: "7,0" }
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toThrow("Backfill requires")
})
it("cancels closed resources and skips draft PRs", async () => {
  const f = polling()
  f.item.state = "closed"
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.cancelResource).toHaveBeenCalledWith("run", {
    resourceId: expect.stringContaining("#7"),
  })
  const draft = polling("review")
  draft.item.draft = true
  await monitor(draft.context, draft.run, draft.config, () => NOW)
  expect(draft.mocks.enqueue).not.toHaveBeenCalled()
})
it("continues inspecting cached heads for CI when PR listing returns 304", async () => {
  const f = polling("repair")
  f.memory.set(`monitor:v1:install:${f.config.repository.toLowerCase()}`, {
    version: 1,
    watermark: NOW - 1000,
    since: issue.created_at,
    pulls: [pr],
    pullsEtag: "old",
  })
  const normal = f.mocks.request.getMockImplementation()!
  f.mocks.request.mockImplementation((binding, url) =>
    url.includes("/pulls?")
      ? Promise.resolve({ status: 304, headers: {}, data: undefined })
      : normal(binding, url)
  )
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ payload: expect.objectContaining({ mode: "repair", revision: SHA }) })
  )
})
it("commits the read watermark, pull heads and ETag from the memoized scan on dispatch retry", async () => {
  const f = polling()
  let time = NOW
  const later = { ...issue, number: 9, created_at: new Date(NOW + 30_000).toISOString() }
  const normal = f.mocks.request.getMockImplementation()!
  f.mocks.request.mockImplementation((binding, url) => {
    if (url.includes("/pulls?"))
      return Promise.resolve({ status: 200, headers: { etag: "one" }, data: [pr] })
    if (!url.includes("/issues?")) return normal(binding, url)
    const since = Date.parse(new URL(url, "https://example.org").searchParams.get("since")!)
    const data = [issue, later].filter((item) => {
      const created = Date.parse(item.created_at)
      return created >= since && created <= time
    })
    return Promise.resolve({ status: 200, headers: {}, data })
  })
  f.mocks.enqueue.mockRejectedValueOnce(new Error("retry"))
  const scan = () => monitor(f.context, f.run, f.config, () => time)
  await expect(scan()).rejects.toThrow("retry")
  time += 60_000
  await scan()
  expect(f.memory.get(`monitor:v1:install:${f.config.repository}`)).toMatchObject({
    lastScanAt: NOW,
    since: new Date(NOW - 1000).toISOString(),
    pulls: [pr],
    pullsEtag: "one",
  })
  f.memo.clear()
  time += 61_000
  await scan()
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(4)
  expect(f.mocks.enqueue).toHaveBeenLastCalledWith(
    "run",
    expect.objectContaining({
      payload: expect.objectContaining({ number: 9 }),
    })
  )
  expect(f.mocks.request.mock.calls.filter(([, url]) => url.includes("/issues?"))).toHaveLength(2)
})

it("never validates later PR pages with the first page ETag or runs CI for a closed pull", async () => {
  const f = polling("review")
  const key = `monitor:v1:install:${f.config.repository}`
  const pulls = Array.from({ length: 101 }, (_, i) => ({ ...pr, number: i + 1, draft: i < 100 }))
  let second = false
  const normal = f.mocks.request.getMockImplementation()!
  const closed = { ...issue, number: 101, pull_request: {}, state: "closed" }
  f.mocks.request.mockImplementation(
    async (binding, url, init?: { headers: Record<string, string> }) => {
      if (url.includes("/issues?"))
        return { status: 200, headers: {}, data: second ? [closed] : [] }
      if (!url.includes("/pulls?")) return normal(binding, url)
      if (init?.headers["If-None-Match"]) return { status: 304, headers: {}, data: undefined }
      if (url.endsWith("page=1"))
        return {
          status: 200,
          headers: { etag: "first", link: '<next>; rel="next"' },
          data: pulls.slice(0, 100),
        }
      return { status: 200, headers: {}, data: second ? [] : pulls.slice(100) }
    }
  )
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
  second = true
  f.memo.clear()
  f.mocks.request.mockClear()
  f.mocks.cancelResource.mockClear()
  await monitor(f.context, f.run, f.config, () => NOW + 61_000)
  expect(f.memory.get(key)).toMatchObject({ pulls: pulls.slice(0, 100) })
  expect(f.mocks.cancelResource).toHaveBeenCalledWith("run", { resourceId: "acme/widgets#101" })
  expect(f.mocks.request.mock.calls.some(([, url]) => url.includes("head_sha="))).toBe(false)
  expect(f.mocks.request.mock.calls.filter(([, url]) => url.includes("/pulls?"))).toHaveLength(2)
})

it.each(["dismissed", "succeeded", "running"] as const)(
  "reschedules only explicitly selected dismissed work on reopen (%s)",
  async (status) => {
    const f = polling()
    const eventIds: string[] = []
    f.context.bots.enqueue = async (_run, input) => {
      eventIds.push(input.eventId)
      return { deliveryId: "delivery-" + eventIds.length }
    }
    f.context.bots.listDeliveries = jest.fn(async () => [
      {
        id: "delivery-1",
        eventId: "bev_bot_" + eventIds[0],
        status,
        triggerId: "work",
        type: "github-devin.work",
        attempts: 1,
        receivedAt: NOW,
      },
    ])
    const scan = async (after: number) => {
      f.memo.clear()
      return monitor(f.context, f.run, f.config, () => NOW + after * 61_000)
    }
    await scan(0)
    f.item.state = "closed"
    await scan(1)
    f.item.state = "open"
    await scan(2)
    expect(eventIds).toHaveLength(1)
    f.run.event.triggerId = "backfill"
    f.run.event.payload = { numbers: [7] }
    const result = await scan(3)
    expect(result.output.dispatched).toBe(status === "dismissed" ? 1 : 0)
    expect(new Set(eventIds).size).toBe(status === "dismissed" ? 2 : 1)
    expect(f.context.bots.listDeliveries).toHaveBeenCalledWith(
      "run",
      expect.objectContaining({
        resourceId: "acme/widgets#7",
        triggerId: "work",
      })
    )
  }
)

function reviewBackfill(prior: string | true = "original") {
  const f = polling("review")
  const id = workId(f.work)
  const key = `dispatched:v1:${f.run.installationId}:${id}`
  f.memory.set(key, prior)
  f.run.event.triggerId = "backfill"
  f.run.event.payload = { numbers: [f.item.number] }
  const page = Array.from({ length: 200 }, (_, index) => ({
    id: `other-${index}`,
    eventId: `bev_bot_other-${index}`,
    triggerId: "work",
    type: "github-devin.work",
    receivedAt: NOW - index,
    attempts: 1,
    status: "dismissed" as const,
  }))
  const original = { ...page[0], id: "original", eventId: `bev_bot_${id}`, receivedAt: NOW - 1000 }
  return { ...f, id, key, page, original }
}

it.each([
  ["dismissed", false],
  ["running", false],
  ["succeeded", false],
  ["dismissed", true],
] as const)(
  "finds a %s PR delivery beyond the first page (legacy marker %s)",
  async (status, legacy) => {
    const f = reviewBackfill(legacy ? true : "original")
    const history = [
      ...f.page,
      ...(legacy ? f.page.map((row) => ({ ...row, id: "next-" + row.id })) : []),
      { ...f.original, status },
    ]
    const deliveries = jest.fn(async (_runId: string, { offset = 0, limit = 50 } = {}) =>
      history.slice(offset, offset + limit)
    )
    f.context.bots.listDeliveries = deliveries
    const result = await monitor(f.context, f.run, f.config, () => NOW)
    const offsets = legacy ? [0, 200, 400] : [0, 200]
    expect(deliveries.mock.calls).toEqual(
      offsets.map((offset) => [
        "run",
        { resourceId: "acme/widgets#8", triggerId: "work", limit: 200, offset },
      ])
    )
    expect(result.output.dispatched).toBe(status === "dismissed" ? 1 : 0)
    if (status !== "dismissed") {
      expect(f.mocks.enqueue).not.toHaveBeenCalled()
      expect(f.memory.get(f.key)).toBe("original")
      return
    }
    const retry = `${f.id}/backfill/delivery`
    expect(f.mocks.enqueue).toHaveBeenCalledWith("run", expect.objectContaining({ eventId: retry }))
    expect(f.memory.get(f.key)).toBe("child")
    history.unshift({ ...f.original, id: "child", eventId: "bev_bot_" + retry, status: "running" })
    f.memo.clear()
    f.run.event.deliveryId = "next-request"
    const repeated = await monitor(f.context, f.run, f.config, () => NOW + 1000)
    expect(repeated.output.dispatched).toBe(0)
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
    expect(deliveries).toHaveBeenCalledTimes(offsets.length + 1)
  }
)

it.each(["expired", "unpaged"])("refuses a backfill with %s delivery history", async (kind) => {
  const f = reviewBackfill()
  const deliveries = jest
    .fn()
    .mockResolvedValueOnce(f.page)
    .mockResolvedValueOnce(kind === "expired" ? f.page.slice(-1) : f.page)
    .mockRejectedValue(new Error("Unexpected extra page"))
  f.context.bots.listDeliveries = deliveries
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toThrow(
    "Cannot verify the previous delivery for acme/widgets#8"
  )
  expect(deliveries).toHaveBeenCalledTimes(2)
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
  expect(f.memory.get(f.key)).toBe("original")
})

it("stops a cancelled backfill before rescheduling the dismissed delivery", async () => {
  const f = reviewBackfill()
  const controller = new AbortController()
  f.context.bots.listDeliveries = jest
    .fn()
    .mockResolvedValueOnce(f.page)
    .mockImplementationOnce(async () => {
      controller.abort()
      return [f.original]
    })
  await expect(
    monitor(f.context, { ...f.run, signal: controller.signal }, f.config, () => NOW)
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
  expect(f.memory.get(f.key)).toBe("original")
})

it("keeps cursor unchanged on request failure and records a visible sync error", async () => {
  const f = polling()
  f.mocks.request.mockResolvedValue({ status: 429, headers: { "Retry-After": "10" }, data: {} })
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toThrow("429")
  expect(f.mocks.recordMonitor).toHaveBeenLastCalledWith(
    "run",
    expect.objectContaining({ lastError: expect.stringContaining("429"), retryAt: NOW + 10_000 })
  )
  f.mocks.request.mockClear()
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.request).not.toHaveBeenCalled()
})
it("clears synchronization failure and backoff after the next successful read", async () => {
  const f = polling()
  const normal = f.mocks.request.getMockImplementation()!
  f.mocks.request.mockResolvedValue({ status: 429, headers: { "Retry-After": "10" }, data: {} })
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toThrow("429")
  f.memo.clear()
  f.mocks.request.mockImplementation(normal)
  await monitor(f.context, f.run, f.config, () => NOW + 20_000)
  expect(f.mocks.recordMonitor).toHaveBeenLastCalledWith("run", {
    lastSuccessAt: NOW + 20_000,
    lastError: undefined,
    retryAt: undefined,
    cursor: expect.any(String),
  })
  expect(
    f.memory.get(`monitor:v1:install:${f.config.repository.toLowerCase()}`)
  ).not.toHaveProperty("retryAt")
})
it("webhook and poll deliveries converge on the same work identity", async () => {
  const a = polling()
  await monitor(a.context, a.run, a.config, () => NOW)
  const b = polling()
  b.run.event.source = "integration"
  b.run.event.payload = { repository: { full_name: b.config.repository }, issue }
  await monitor(b.context, b.run, b.config, () => NOW)
  expect(b.mocks.enqueue.mock.calls[0]).toEqual(a.mocks.enqueue.mock.calls[0])
})
it("does not dispatch events from another repository or its own provenance", async () => {
  for (const selfProduced of [false, true]) {
    const f = polling()
    f.run.event.source = "integration"
    f.run.event.provenance.selfProduced = selfProduced
    f.run.event.payload = { repository: { full_name: "other/repo" }, issue }
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.mocks.enqueue).not.toHaveBeenCalled()
  }
})

it("reduces webhook reconciliation frequency and avoids duplicate scans", async () => {
  const f = polling()
  f.mocks.getInstallation.mockResolvedValue({
    id: "install",
    createdAt: NOW,
    activatedAt: NOW,
    webhookEnabled: true,
    config: {},
    triggerState: {},
  })
  f.memory.set(`monitor:v1:install:${f.config.repository.toLowerCase()}`, {
    version: 1,
    watermark: NOW,
    since: issue.created_at,
    pulls: [],
    lastScanAt: NOW - 120_000,
  })
  expect((await monitor(f.context, f.run, f.config, () => NOW)).summary).toContain(
    "next reconciliation"
  )
  expect(f.mocks.request).not.toHaveBeenCalled()
})
it.each(["pull_request", "check_run", "workflow_run", "unknown"])(
  "normalizes webhook payload %s",
  async (field) => {
    const f = polling("review")
    f.run.event.source = "integration"
    f.run.event.payload = {
      repository: { full_name: f.config.repository },
      [field]: field === "pull_request" ? pr : { pull_requests: [{ number: pr.number }] },
    }
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(field === "unknown" ? 0 : 1)
  }
)
it("does not recursively review its own PR and stops bounded follow-up repairs", async () => {
  for (const attempts of [0, 2]) {
    const f = polling("repair")
    f.item.body = "<!-- cognia-github-devin:owned -->"
    f.memory.set(`published:v1:install:${f.config.repository.toLowerCase()}:8`, { attempts })
    await monitor(f.context, f.run, f.config, () => NOW)
    expect(f.mocks.enqueue).toHaveBeenCalledTimes(attempts === 0 ? 1 : 0)
  }
})
it("rejects empty backfill and exposes non-HTTP synchronization failures", async () => {
  const f = polling()
  f.run.event.triggerId = "backfill"
  f.run.event.payload = null
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toThrow("Backfill requires")
  f.run.event.triggerId = "poll"
  f.mocks.request.mockRejectedValue("offline")
  await expect(monitor(f.context, f.run, f.config, () => NOW)).rejects.toBe("offline")
  expect(f.mocks.recordMonitor).toHaveBeenLastCalledWith(
    "run",
    expect.objectContaining({ lastError: "offline" })
  )
})

it("does not report previously dispatched work as newly queued", async () => {
  const f = polling()
  await monitor(f.context, f.run, f.config, () => NOW)
  f.memo.clear()
  const result = await monitor(f.context, f.run, f.config, () => NOW + 60_000)
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
  expect(result.summary).toContain("no actionable changes")
})

it("repairs failed external checks and cancels obsolete head work", async () => {
  const f = polling("review")
  const normal = f.mocks.request.getMockImplementation()!
  f.mocks.request.mockImplementation((binding, url) =>
    url.includes("/check-runs")
      ? Promise.resolve({
          status: 200,
          headers: {},
          data: {
            check_runs: [
              {
                id: 10,
                head_sha: SHA,
                name: "external CI",
                conclusion: "failure",
                status: "completed",
              },
            ],
          },
        })
      : normal(binding, url)
  )
  await monitor(f.context, f.run, f.config, () => NOW)
  expect(f.mocks.enqueue).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ payload: expect.objectContaining({ mode: "repair" }) })
  )
  expect(f.mocks.cancelResource).toHaveBeenCalledWith("run", {
    resourceId: expect.stringContaining("#8"),
    exceptRevision: SHA,
  })
})
