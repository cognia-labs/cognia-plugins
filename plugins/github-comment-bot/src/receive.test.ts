import { GithubRequestError } from "@cognia/github-bot-kit"

import {
  AUTHOR,
  BOT,
  fixture,
  issueComment,
  NOW,
  REPOSITORY,
  TRIGGER,
} from "./comment-bot.test-helpers"
import { sha256Hex, taskRef } from "./command-source"
import { readerFor } from "./identity"
import { candidateFromEvent, considerCandidate, type Candidate } from "./receive"

const repository = { id: 4242, full_name: REPOSITORY }

function webhook(type: string, body: string, over: Record<string, unknown> = {}) {
  const comment = issueComment(11, body)
  return {
    type,
    payload: {
      repository,
      sender: AUTHOR,
      comment,
      issue: { number: 7 },
      ...over,
    },
  }
}

function setup(over: Parameters<typeof fixture>[0] = {}) {
  const f = fixture({ triggerId: "github", source: "integration", ...over })
  const env = {
    reader: readerFor(f.context, f.run, f.config, f.now),
    identity: { id: BOT.id, login: BOT.login, isApp: true },
    trigger: TRIGGER,
    watermark: NOW - 3_600_000,
    now: f.now,
  }
  const consider = (candidate: Candidate | undefined) =>
    considerCandidate(f.context, f.run, f.config, env, candidate!)
  return { f, env, consider }
}

const event = (body: string, type = "issue_comment.created", over = {}) =>
  candidateFromEvent(webhook(type, body, over), { repository: REPOSITORY })

it("queues an authorized ask as its own command resource, scoped to the repository", async () => {
  const { f, consider } = setup()
  expect(await consider(event("@cognia-bot ask why does it crash?"))).toBe("queued")
  const revision = `${new Date(NOW - 60_000).toISOString()}:${await sha256Hex("@cognia-bot ask why does it crash?")}:0`
  expect(f.mocks.enqueue).toHaveBeenCalledWith("run", {
    triggerId: "execute",
    eventId: `gh-cmd:4242:issue_comment:11:${revision}`,
    type: "github-command.execute",
    payload: expect.objectContaining({
      verb: "ask",
      request: "why does it crash?",
      threadKind: "issue",
      revision,
    }),
    resource: {
      kind: "github_command",
      id: "acme/widgets#7:issue_comment:11",
      scope: "4242",
      url: expect.stringContaining("issuecomment-11"),
    },
  })
  // The same version again is already handled.
  expect(await consider(event("@cognia-bot ask why does it crash?"))).toBe("ignored")
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
})

it("ignores its own output, its own account, machines, and comments not addressed to it", async () => {
  const { f, consider } = setup()
  expect(await consider(event("@cognia-bot ask\n\n<!-- cognia-command:v1:a-1 -->"))).toBe("ignored")
  expect(
    await consider(
      event("@cognia-bot ask", "issue_comment.created", {
        comment: issueComment(11, "@cognia-bot ask", { user: BOT }),
      })
    )
  ).toBe("ignored")
  expect(
    await consider(
      event("@cognia-bot ask", "issue_comment.created", {
        comment: issueComment(12, "@cognia-bot ask", {
          user: { id: 5, login: "ci[bot]", type: "Bot" },
        }),
      })
    )
  ).toBe("ignored")
  expect(await consider(event("> @cognia-bot ask\n\nthanks"))).toBe("ignored")
  expect(await consider(event("Please ask @cognia-bot later"))).toBe("ignored")
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
})

it("never runs history from before activation, and refuses unauthorized authors silently", async () => {
  const { f, consider } = setup()
  const old = new Date(NOW - 2 * 3_600_000).toISOString()
  expect(
    await consider(
      event("@cognia-bot ask", "issue_comment.created", {
        comment: issueComment(11, "@cognia-bot ask", {
          created_at: old,
          updated_at: new Date(NOW).toISOString(),
        }),
      })
    )
  ).toBe("ignored")
  f.github.permissions.set(AUTHOR.login, { permission: "read", id: AUTHOR.id })
  expect(
    await consider(
      event("@cognia-bot ask", "issue_comment.created", {
        comment: issueComment(12, "@cognia-bot ask"),
      })
    )
  ).toBe("denied")
  expect(f.mocks.enqueue).not.toHaveBeenCalled()
  expect(f.run.log).toHaveBeenCalledWith("warn", "Command from an unauthorized author ignored", {
    reason: "insufficient_permission",
    thread: 7,
  })
})

it("retries rather than guessing when the permission check cannot be made", async () => {
  const { f, consider } = setup()
  f.github.overrides.set(`/collaborators/${AUTHOR.login}/permission`, undefined)
  f.mocks.request.mockImplementation(async (_b: unknown, url: string) => {
    if (url.includes("/permission")) throw new GithubRequestError(502)
    throw new Error(`unexpected ${url}`)
  })
  await expect(consider(event("@cognia-bot ask"))).rejects.toThrow("Could not verify")
})

it("replies to expired commands in automatic mode only", async () => {
  const stale = new Date(NOW - 30 * 3_600_000).toISOString()
  const stalePayload = {
    comment: issueComment(11, "@cognia-bot ask", {
      created_at: new Date(NOW - 3_000_000).toISOString(),
      updated_at: stale,
    }),
  }
  const auto = setup()
  // Activation predates the comment's creation; the version is older than 24 h.
  auto.env.watermark = NOW - 31 * 3_600_000
  stalePayload.comment.created_at = new Date(NOW - 30.5 * 3_600_000).toISOString()
  expect(await auto.consider(event("@cognia-bot ask", "issue_comment.created", stalePayload))).toBe(
    "expired"
  )
  expect(auto.f.mocks.enqueue).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({
      triggerId: "reply",
      payload: expect.objectContaining({ reply: { kind: "expired" } }),
    })
  )
  const manual = setup({ config: { publicationMode: "approval" } })
  manual.env.watermark = NOW - 31 * 3_600_000
  expect(
    await manual.consider(event("@cognia-bot ask", "issue_comment.created", stalePayload))
  ).toBe("expired")
  expect(manual.f.mocks.enqueue).not.toHaveBeenCalled()
})

it.each([
  ["@cognia-bot", { kind: "help" }],
  ["@cognia-bot help", { kind: "help" }],
  ["@cognia-bot fix it", { kind: "not_enabled", verb: "fix" }],
  ["@cognia-bot retry 0a1b2c3d", { kind: "not_enabled", verb: "retry" }],
  ["@cognia-bot status", { kind: "status" }],
  ["@cognia-bot status #0A1B2C3D", { kind: "status", taskRef: "0a1b2c3d" }],
  ["@cognia-bot status yesterday", { kind: "usage", reason: "bad_task_ref" }],
  ["@cognia-bot merge it", { kind: "usage", reason: "reserved_verb", verb: "merge" }],
  ["@cognia-bot ask\n@cognia-bot help", { kind: "usage", reason: "multiple_commands" }],
  ["@cognia-bot review", { kind: "usage", reason: "review_on_issue" }],
])("answers %j with a control reply", async (body, reply) => {
  const { f, consider } = setup()
  expect(await consider(event(body))).toBe("replied")
  expect(f.mocks.enqueue).toHaveBeenCalledTimes(1)
  expect(f.mocks.enqueue.mock.calls[0][1]).toMatchObject({
    triggerId: "reply",
    eventId: expect.stringMatching(/^gh-cmd-reply:4242:issue_comment:11:/),
    payload: { schemaVersion: 1, reply, target: { threadNumber: 7, sourceId: "11" } },
    resource: { id: "acme/widgets#7:issue_comment:11" },
  })
})

it("queues review only on pull requests, reading the thread kind a poll does not carry", async () => {
  const { f, consider } = setup()
  const candidate: Candidate = {
    action: "upsert",
    ingress: "poll",
    repository: { id: "4242", fullName: REPOSITORY },
    raw: {
      sourceKind: "issue_comment",
      id: 30,
      body: "@cognia-bot review security",
      createdAt: new Date(NOW - 1000).toISOString(),
      revision: new Date(NOW - 1000).toISOString(),
      user: AUTHOR,
      threadNumber: 8,
    },
  }
  expect(await consider(candidate)).toBe("queued")
  expect(f.mocks.enqueue.mock.calls[0][1]).toMatchObject({
    payload: { verb: "review", request: "security", threadKind: "pull_request", ingress: "poll" },
  })
})

it("supersedes an earlier version on edit, and withdraws work on deletion or a removed mention", async () => {
  const { f, consider } = setup()
  await consider(event("@cognia-bot ask first"))
  const edited = new Date(NOW - 30_000).toISOString()
  await consider(
    event("@cognia-bot ask second", "issue_comment.edited", {
      comment: issueComment(11, "@cognia-bot ask second", { updated_at: edited }),
    })
  )
  expect(f.deliveries.map((row) => row.status)).toEqual(["pending", "dismissed"])
  // An edit that drops the mention withdraws the command.
  await consider(
    event("never mind", "issue_comment.edited", {
      comment: issueComment(11, "never mind", { updated_at: new Date(NOW - 20_000).toISOString() }),
    })
  )
  expect(f.deliveries.every((row) => row.status === "dismissed" || row.triggerId === "reply")).toBe(
    true
  )
  // Tracking comments of withdrawn work are told (automatic mode).
  expect(
    f.mocks.enqueue.mock.calls.some(([, input]) => input.type === "github-command.tracking")
  ).toBe(true)
  await consider(
    event("@cognia-bot ask third", "issue_comment.created", {
      comment: issueComment(14, "@cognia-bot ask third"),
    })
  )
  expect(
    await consider(
      event("", "issue_comment.deleted", { comment: issueComment(14, "@cognia-bot ask third") })
    )
  ).toBe("cancelled")
})

it("refuses an edit made by someone other than the author", async () => {
  const { f, consider } = setup()
  await consider(event("@cognia-bot ask first"))
  expect(
    await consider(
      event("@cognia-bot ask something else", "issue_comment.edited", {
        sender: { id: 77, login: "maintainer" },
        comment: issueComment(11, "@cognia-bot ask something else", {
          updated_at: new Date(NOW).toISOString(),
        }),
      })
    )
  ).toBe("cancelled")
  expect(
    f.deliveries.filter((row) => row.triggerId === "execute").map((row) => row.status)
  ).toEqual(["dismissed"])
})

it("cancels the thread's latest or named task immediately and reports it", async () => {
  const { f, consider } = setup()
  await consider(
    event("@cognia-bot ask one", "issue_comment.created", {
      comment: issueComment(21, "@cognia-bot ask one"),
    })
  )
  await consider(
    event("@cognia-bot ask two", "issue_comment.created", {
      comment: issueComment(22, "@cognia-bot ask two"),
    })
  )
  f.github.comments.set(23, issueComment(23, "@cognia-bot cancel"))
  f.github.comments.set(24, issueComment(24, "@cognia-bot cancel ffffffff"))
  expect(
    await consider(
      event("@cognia-bot cancel", "issue_comment.created", {
        comment: issueComment(23, "@cognia-bot cancel"),
      })
    )
  ).toBe("cancelled")
  const executes = f.deliveries.filter((row) => row.triggerId === "execute")
  expect(executes.map((row) => [row.resource?.id, row.status])).toEqual([
    ["acme/widgets#7:issue_comment:22", "dismissed"],
    ["acme/widgets#7:issue_comment:21", "pending"],
  ])
  const reply = f.mocks.enqueue.mock.calls.find(
    ([, input]) => input.type === "github-command.reply"
  )!
  expect((reply[1].payload as { reply: { taskRefs: string[] } }).reply.taskRefs).toHaveLength(1)
  expect(
    await consider(
      event("@cognia-bot cancel ffffffff", "issue_comment.created", {
        comment: issueComment(24, "@cognia-bot cancel ffffffff"),
      })
    )
  ).toBe("cancelled")
  expect(executes[1].status).toBe("pending")
})

it("reads every command event shape and drops other repositories", () => {
  expect(event("x")?.raw).toMatchObject({ sourceKind: "issue_comment", threadKind: "issue" })
  expect(
    candidateFromEvent(
      {
        type: "pull_request_review_comment.created",
        payload: {
          repository,
          sender: AUTHOR,
          pull_request: { number: 8 },
          comment: { ...issueComment(12, "x"), path: "a.ts", line: 3 },
        },
      },
      { repository: REPOSITORY }
    )?.raw
  ).toMatchObject({
    sourceKind: "review_comment",
    threadNumber: 8,
    review: { path: "a.ts", line: 3 },
  })
  expect(
    candidateFromEvent(
      {
        type: "pull_request_review.submitted",
        payload: {
          repository,
          sender: AUTHOR,
          pull_request: { number: 8 },
          review: { id: 13, body: "x", submitted_at: "t", user: AUTHOR, state: "COMMENTED" },
        },
      },
      { repository: REPOSITORY }
    )?.raw
  ).toMatchObject({ sourceKind: "review", id: 13 })
  expect(event("x", "issue_comment.deleted")?.action).toBe("delete")
  expect(
    candidateFromEvent(
      webhook("issue_comment.created", "x", { repository: { id: 1, full_name: "other/repo" } }),
      { repository: REPOSITORY }
    )
  ).toBeUndefined()
  expect(
    candidateFromEvent(
      { type: "issues.opened", payload: { repository } },
      { repository: REPOSITORY }
    )
  ).toBeUndefined()
})

it("ignores a late withdrawal, stale command and delete without cancelling the newest task", async () => {
  const { f, consider } = setup()
  const current = event("", "issue_comment.edited", {
    comment: issueComment(11, "@cognia-bot ask new", { updated_at: new Date(NOW).toISOString() }),
  })
  expect(await consider(current)).toBe("queued")
  expect(await consider(event("other discussion", "issue_comment.edited"))).toBe("ignored")
  expect(await consider(event("@cognia-bot ask old"))).toBe("ignored")
  expect(await consider(event("", "issue_comment.deleted"))).toBe("ignored")
  expect(await consider(current)).toBe("ignored")
  expect(f.deliveries.map((row) => row.status)).toEqual(["pending"])
})

it("does not report a redelivered dismissed command as queued after losing local state", async () => {
  const { f, consider } = setup()
  const command = event("@cognia-bot ask why")
  expect(await consider(command)).toBe("queued")
  f.deliveries[0].status = "dismissed"
  f.storage.data.clear()
  expect(await consider(command)).toBe("ignored")
  expect(f.deliveries).toHaveLength(1)
})

it("distinguishes edits to a submitted review even when GitHub keeps submitted_at", async () => {
  const { f, consider } = setup()
  const original = {
    id: 19,
    body: "@cognia-bot ask old",
    user: AUTHOR,
    submitted_at: new Date(NOW).toISOString(),
  }
  const changed = { ...original, body: "@cognia-bot ask new" }
  const review = (r: typeof original, action: string) =>
    event("", `pull_request_review.${action}`, { review: r, pull_request: { number: 8 } })
  expect(await consider(review(original, "submitted"))).toBe("queued")
  f.github.reviews.set(19, changed)
  expect(await consider(review(changed, "edited"))).toBe("queued")
  expect(await consider(review(original, "submitted"))).toBe("ignored")
  expect(await consider(review(changed, "edited"))).toBe("ignored")
  expect(f.deliveries.map((row) => row.status)).toEqual(["pending", "dismissed"])
  expect(f.deliveries[0].eventId).not.toBe(f.deliveries[1].eventId)
})

it("skips ordinary discussion without cancellation scans or retained seen entries", async () => {
  const { f, consider } = setup()
  for (let i = 1; i <= 1000; i++) {
    const comment = issueComment(i, "ordinary")
    const created = event("", "issue_comment.created", { comment })!
    await consider(created)
    await consider({ ...created, ingress: "poll", change: undefined })
    await consider(
      event("", "issue_comment.edited", {
        comment,
        changes: { body: { from: "other discussion" } },
      })
    )
  }
  expect(f.mocks.cancelResource).not.toHaveBeenCalled()
  expect(f.mocks.listDeliveries).not.toHaveBeenCalled()
  expect(f.storage.data.size).toBe(0)
})

it("checks only the matching receipt for edits with no prior body or local version", async () => {
  const { f, consider } = setup()
  for (let i = 1; i <= 1000; i++)
    await consider(event("", "issue_comment.edited", { comment: issueComment(i, "ordinary") }))
  expect(f.mocks.listDeliveries).toHaveBeenCalledTimes(1000)
  for (const [i, [, query]] of f.mocks.listDeliveries.mock.calls.entries())
    expect(query).toEqual({ resourceId: REPOSITORY + "#7:issue_comment:" + (i + 1), limit: 1 })
  expect(f.mocks.cancelResource).not.toHaveBeenCalled()
  expect(f.storage.data.size).toBe(0)
})

it.each(["edited", "deleted", "same-second edit", "poll"])(
  "withdraws just the original command on %s after its first seen write failed",
  async (change) => {
    const { f, consider } = setup()
    await consider(
      event("", "issue_comment.created", { comment: issueComment(12, "@cognia-bot ask other") })
    )
    const save = f.context.storage.set
    f.context.storage.set = jest.fn().mockRejectedValueOnce(new Error("storage failed"))
    await expect(consider(event("@cognia-bot ask first"))).rejects.toThrow("storage failed")
    f.context.storage.set = save
    f.deliveries[0].eventId = "bev_bot_" + f.deliveries[0].eventId
    const comment = issueComment(
      11,
      "ordinary",
      change === "same-second edit" ? {} : { updated_at: new Date(NOW).toISOString() }
    )
    if (change !== "deleted") f.github.comments.set(11, comment)
    const candidate = event(
      "",
      change === "deleted" ? "issue_comment.deleted" : "issue_comment.edited",
      {
        comment,
        ...(change === "same-second edit"
          ? { changes: { body: { from: "@cognia-bot ask first" } } }
          : {}),
      }
    )!
    const withdrawal: Candidate =
      change === "poll" ? { ...candidate, ingress: "poll", change: undefined } : candidate
    await consider(withdrawal)
    expect(f.deliveries.filter((r) => r.triggerId === "execute")).toMatchObject([
      { status: "dismissed", payload: { request: "first" } },
      { status: "pending", payload: { request: "other" } },
    ])
    await consider(withdrawal)
    expect(f.deliveries.filter((r) => r.type === "github-command.tracking")).toHaveLength(1)
  }
)

it("cancels a named task beyond the 200th matching task without touching other threads", async () => {
  const { f, consider } = setup()
  const resourceId = REPOSITORY + "#7:issue_comment:1"
  for (let i = 1; i <= 402; i++)
    await f.mocks.enqueue("run", {
      eventId: String(i),
      triggerId: "execute",
      type: "github-command.execute",
      payload: {},
      resource: {
        id: REPOSITORY + (i <= 201 ? "#7" : "#8") + ":issue_comment:" + i,
        kind: "github_command",
      },
    })
  const command = issueComment(999, "@cognia-bot cancel " + (await taskRef(resourceId)))
  f.github.comments.set(999, command)
  expect(await consider(event("", "issue_comment.created", { comment: command }))).toBe("cancelled")
  expect(
    f.deliveries.filter((row) => row.status === "dismissed").map((row) => row.resource?.id)
  ).toEqual([resourceId])
})

it("keeps the durable newest command when recording seen failed after enqueue", async () => {
  const { f, consider } = setup()
  const newest = event("", "issue_comment.edited", {
    comment: issueComment(11, "@cognia-bot ask latest", {
      updated_at: new Date(NOW).toISOString(),
    }),
  })
  const save = f.context.storage.set
  f.context.storage.set = jest.fn().mockRejectedValueOnce(new Error("storage failed"))
  await expect(consider(newest)).rejects.toThrow("storage failed")
  f.context.storage.set = save
  f.deliveries[0].eventId = `bev_bot_${f.deliveries[0].eventId}`
  f.mocks.cancelResource.mockClear()
  expect(await consider(event("@cognia-bot ask old"))).toBe("ignored")
  expect(await consider(event("@cognia-bot ask old", "issue_comment.deleted"))).toBe("ignored")
  expect(await consider(newest)).toBe("ignored")
  expect(f.mocks.cancelResource).not.toHaveBeenCalled()
  expect(f.deliveries).toEqual([
    expect.objectContaining({
      status: "pending",
      payload: expect.objectContaining({ request: "latest" }),
    }),
  ])
})

it("does not repeat a cancel command when the seen store missed the acknowledgement", async () => {
  const { f, consider } = setup()
  for (const id of [28, 29]) {
    await consider(
      event("", "issue_comment.created", { comment: issueComment(id, "@cognia-bot ask first") })
    )
  }
  f.github.comments.set(11, issueComment(11, "@cognia-bot cancel"))
  const command = event("@cognia-bot cancel")
  expect(await consider(command)).toBe("cancelled")
  f.storage.data.clear()
  expect(await consider(command)).toBe("ignored")
  expect(f.deliveries.find((row) => row.resource?.id.endsWith(":28"))?.status).toBe("pending")
})

it.each(["issue_comment", "pull_request_review_comment"])(
  "supersedes a same-second %s edit exactly once, even after losing seen",
  async (kind) => {
    const { f, consider } = setup()
    const candidate = (args: string, action: string) =>
      event(`@cognia-bot ask ${args}`, `${kind}.${action}`, { pull_request: { number: 8 } })
    const comments = kind === "issue_comment" ? f.github.comments : f.github.reviewComments
    comments.set(11, issueComment(11, "@cognia-bot ask old"))
    expect(await consider(candidate("old", "created"))).toBe("queued")
    comments.set(11, issueComment(11, "@cognia-bot ask new"))
    expect(await consider(candidate("new", "edited"))).toBe("queued")
    f.storage.data.clear()
    expect(await consider(candidate("old", "created"))).toBe("ignored")
    expect(await consider(candidate("old", "edited"))).toBe("ignored")
    expect(await consider(candidate("new", "edited"))).toBe("ignored")
    expect(f.deliveries.map((r) => r.status)).toEqual(["pending", "dismissed"])
    expect(f.deliveries[0].payload).toMatchObject({ request: "new" })
    comments.delete(11)
    expect(await consider(candidate("absent", "edited"))).toBe("ignored")
  }
)

it("keeps review edits distinct across an undo and deduplicates webhook and poll replays", async () => {
  const { f, consider } = setup()
  for (const [index, text] of ["original", "change", "original", "change"].entries()) {
    const review = {
      id: 19,
      body: `@cognia-bot ask ${text}`,
      user: AUTHOR,
      submitted_at: new Date(NOW).toISOString(),
    }
    f.github.reviews.set(19, review)
    const candidate = event(
      "",
      index ? "pull_request_review.edited" : "pull_request_review.submitted",
      {
        review,
        pull_request: { number: 8 },
      }
    )!
    expect(await consider(candidate)).toBe("queued")
    f.storage.data.clear()
    expect(await consider({ ...candidate, ingress: "poll" })).toBe("ignored")
    expect(await consider(candidate)).toBe("ignored")
    expect(f.deliveries).toHaveLength(index + 1)
    expect(f.deliveries.filter((row) => row.status === "pending")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ request: text }) }),
    ])
  }
  expect(new Set(f.deliveries.map(({ eventId }) => eventId)).size).toBe(4)
})

it("persists the exact cancelled delivery before replying and never retargets on retry", async () => {
  const { f, consider } = setup()
  for (const id of [28, 29]) {
    await consider(
      event("", "issue_comment.created", { comment: issueComment(id, `@cognia-bot ask ${id}`) })
    )
  }
  const command = event("@cognia-bot cancel")
  f.github.comments.set(11, issueComment(11, "@cognia-bot cancel"))
  f.mocks.enqueue.mockRejectedValueOnce(new Error("reply unavailable"))
  await expect(consider(command)).rejects.toThrow("reply unavailable")
  expect(f.deliveries.map((r) => r.status)).toEqual(["dismissed", "pending"])
  f.step.memo.clear()
  expect(await consider(command)).toBe("cancelled")
  expect(f.deliveries.filter((r) => r.triggerId === "execute").map((r) => r.status)).toEqual([
    "dismissed",
    "pending",
  ])
  expect(f.deliveries[0].payload).toMatchObject({
    reply: { kind: "cancelled", taskRefs: [await taskRef(REPOSITORY + "#7:issue_comment:29")] },
  })
})

it.each(["withdrawn", "deleted"])(
  "does not process a delayed cancel that was %s before first receipt",
  async (status) => {
    const { f, consider } = setup()
    await consider(
      event("", "issue_comment.created", { comment: issueComment(29, "@cognia-bot ask 29") })
    )
    if (status === "withdrawn") {
      const comment = issueComment(11, "withdrawn", { updated_at: new Date(NOW).toISOString() })
      f.github.comments.set(11, comment)
      await consider(event("", "issue_comment.edited", { comment }))
    }
    expect(await consider(event("@cognia-bot cancel"))).toBe("ignored")
    expect(f.deliveries.map((r) => r.status)).toEqual(["pending"])
  }
)
