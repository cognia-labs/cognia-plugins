import { githubResponse } from "@cognia/github-bot-kit/testing"

import { AUTHOR, fixture, issueComment, NOW, REPOSITORY } from "./comment-bot.test-helpers"
import { readerFor } from "./identity"
import { initialCursor, POLL_MAX_PAGES, pollCandidates } from "./poll"

const repository = { id: "4242", fullName: REPOSITORY }

it("finds conversation comments, line comments and reviews since each cursor", async () => {
  const f = fixture()
  f.github.comments.set(11, issueComment(11, "@cognia-bot ask"))
  f.github.reviewComments.set(12, {
    ...issueComment(12, "@cognia-bot ask"),
    pull_request_url: `https://api.github.com/repos/${REPOSITORY}/pulls/8`,
  })
  const pr = f.github.items.get(8)!
  f.github.items.set(8, { ...pr, updated_at: new Date(NOW - 1000).toISOString() })
  f.github.reviews.set(13, {
    id: 13,
    body: "@cognia-bot review",
    submitted_at: new Date(NOW - 2000).toISOString(),
    user: AUTHOR,
    state: "COMMENTED",
  })
  f.github.reviews.set(14, {
    id: 14,
    body: "old",
    submitted_at: "2020-01-01T00:00:00Z",
    user: AUTHOR,
  })
  const cursor = initialCursor(NOW - 3_600_000)
  const { candidates, next } = await pollCandidates(
    readerFor(f.context, f.run, f.config),
    repository,
    cursor,
    NOW
  )
  expect(
    candidates.map((candidate) => [candidate.raw.sourceKind, candidate.raw.id, candidate.ingress])
  ).toEqual([
    ["issue_comment", 11, "poll"],
    ["review_comment", 12, "poll"],
    ["review", 13, "poll"],
  ])
  const settled = new Date(NOW - 1000).toISOString()
  expect(next).toMatchObject({
    issueCommentsSince: settled,
    reviewCommentsSince: settled,
    reviewsSince: settled,
    lastScanAt: NOW,
  })
  const urls = f.mocks.request.mock.calls.map((call) => call[1] as string)
  expect(urls).toContain(
    `/repos/${REPOSITORY}/issues/comments?sort=updated&direction=asc&since=${encodeURIComponent(cursor.issueCommentsSince)}&per_page=100&page=1`
  )
})

it("keeps an empty listing's URL and ETag so the next scan is a free 304", async () => {
  const f = fixture()
  f.github.overrides.set("/issues/comments", githubResponse([], { headers: { etag: '"e1"' } }))
  const reader = readerFor(f.context, f.run, f.config)
  const cursor = initialCursor(NOW - 3_600_000)
  const first = await pollCandidates(reader, repository, cursor, NOW)
  expect(first.next.issueCommentsSince).toBe(cursor.issueCommentsSince)
  expect(first.next.issueCommentsEtag).toBe('"e1"')
  f.github.overrides.set("/issues/comments", githubResponse(undefined, { status: 304 }))
  const second = await pollCandidates(reader, repository, first.next, NOW + 60_000)
  expect(second.next.issueCommentsSince).toBe(cursor.issueCommentsSince)
  const etagged = f.mocks.request.mock.calls.filter(
    (call) => call[2]?.headers?.["If-None-Match"] === '"e1"'
  )
  expect(etagged).toHaveLength(1)
})

it("resumes from the newest version read when a busy repository has more pages", async () => {
  const f = fixture()
  const updated = (n: number) => new Date(NOW - 100_000 + n).toISOString()
  f.github.overrides.set(
    "/issues/comments",
    githubResponse(
      [
        issueComment(1, "x", { updated_at: updated(5) }),
        issueComment(2, "y", { updated_at: updated(9) }),
      ],
      {
        headers: { link: '<next>; rel="next"' },
      }
    )
  )
  const { next } = await pollCandidates(
    readerFor(f.context, f.run, f.config),
    repository,
    initialCursor(NOW - 3_600_000),
    NOW
  )
  expect(next.issueCommentsSince).toBe(updated(9))
  expect(next.issueCommentsEtag).toBeUndefined()
  const pages = f.mocks.request.mock.calls.filter((call) =>
    String(call[1]).includes("/issues/comments?")
  )
  expect(pages).toHaveLength(POLL_MAX_PAGES)
})

it.each(["strict", "inclusive"])(
  "continues issue and inline comment pages with a frozen since across tied timestamps (%s)",
  async (boundary) => {
    const f = fixture()
    const makeRows = (size: number) =>
      Array.from({ length: size }, (_, index) => {
        const offset = boundary === "strict" ? Math.min(index, 999) : 0
        const time = new Date(NOW - 2_400_000 + offset * 1000).toISOString().replace(".000Z", "Z")
        return {
          ...issueComment(index + 1, index === size - 1 ? "@cognia-bot ask last" : "regular text"),
          id: index + 1,
          created_at: time,
          updated_at: time,
          pull_request_url: `https://api.github.com/repos/${REPOSITORY}/pulls/8`,
        }
      })
    const issues = makeRows(1001)
    const reviews = makeRows(2001)
    const requested: { kind: string; page: number; since: string | null; etag?: string }[] = []
    f.mocks.request.mockImplementation(async (_binding, url, options) => {
      const uri = new URL(url, "https://example.org")
      const issue = uri.pathname.endsWith("/issues/comments")
      const inline = uri.pathname.endsWith("/pulls/comments")
      if (!issue && !inline) return githubResponse([])
      const page = Number(uri.searchParams.get("page"))
      const since = uri.searchParams.get("since")!
      requested.push({
        kind: issue ? "issue" : "inline",
        page,
        since,
        etag: options?.headers?.["If-None-Match"],
      })
      const rows = (issue ? issues : reviews).filter((row) =>
        boundary === "strict"
          ? Date.parse(row.updated_at) > Date.parse(since)
          : Date.parse(row.updated_at) >= Date.parse(since)
      )
      return githubResponse(rows.slice((page - 1) * 100, page * 100), {
        headers: {
          etag: '"page-' + page + '"',
          ...(rows.length > page * 100 ? { link: '<next>; rel="next"' } : {}),
        },
      })
    })
    const reader = readerFor(f.context, f.run, f.config)
    const initial = initialCursor(NOW - 3_600_000)
    let cursor = initial
    const ids = { issue_comment: [] as number[], review_comment: [] as number[] }
    for (let scan = 0; scan < 3; scan++) {
      const result = await pollCandidates(reader, repository, cursor, NOW + scan * 60_000)
      for (const { raw } of result.candidates) {
        if (raw.sourceKind !== "review") ids[raw.sourceKind].push(raw.id)
      }
      cursor = JSON.parse(JSON.stringify(result.next))
    }
    expect(ids.issue_comment).toEqual(issues.map((x) => x.id))
    expect(ids.review_comment).toEqual(reviews.map((x) => x.id))
    const frozen = new Date(NOW - 1000).toISOString()
    expect(cursor.issueCommentsSince).toBe(frozen)
    expect(cursor.reviewCommentsSince).toBe(frozen)
    for (const [kind, count] of [
      ["issue", 11],
      ["inline", 21],
    ] as const) {
      const calls = requested.filter((x) => x.kind === kind)
      expect(calls.slice(0, count)).toEqual(
        Array.from({ length: count }, (_, i) => ({
          kind,
          page: i + 1,
          since: initial.issueCommentsSince,
          etag: undefined,
        }))
      )
    }
    expect(requested.filter((x) => x.kind === "issue").at(-1)).toMatchObject({
      since: frozen,
      page: 1,
    })
  }
)

it("continues an unread review page and the next PR page before committing the frozen window", async () => {
  const f = fixture()
  const at = new Date(NOW - 5000).toISOString()
  const review = (id: number) => ({
    id,
    user: AUTHOR,
    submitted_at: at,
    body: "@cognia-bot review",
  })
  const more = { headers: { link: '<next>; rel="next"' } }
  f.mocks.request.mockImplementation(async (_binding, url) => {
    const uri = new URL(url, "https://example.org")
    const page = Number(uri.searchParams.get("page"))
    if (uri.pathname.endsWith("/pulls"))
      return page === 1
        ? githubResponse(
            Array.from({ length: 30 }, (_, i) => ({ number: i + 1, updated_at: at })),
            more
          )
        : githubResponse([{ number: 31, updated_at: at }])
    if (uri.pathname.endsWith("/1/reviews"))
      return page <= 3
        ? githubResponse(
            Array.from({ length: 100 }, (_, i) => review((page - 1) * 100 + i + 1)),
            more
          )
        : githubResponse([review(301)])
    if (uri.pathname.endsWith("/31/reviews")) return githubResponse([review(302)])
    return githubResponse([])
  })
  const reader = readerFor(f.context, f.run, f.config)
  let cursor = initialCursor(NOW - 60_000)
  const start = cursor.reviewsSince
  const seen: number[] = []
  for (let scan = 0; scan < 3; scan++) {
    const { candidates, next } = await pollCandidates(
      reader,
      repository,
      cursor,
      NOW + scan * 60_000
    )
    seen.push(...candidates.map((item) => item.raw.id))
    cursor = next
    if (seen.length < 302) expect(cursor.reviewsSince).toBe(start)
    else break
  }
  expect(seen).toEqual(Array.from({ length: 302 }, (_, i) => i + 1))
  expect(cursor.reviewsSince).toBe(new Date(NOW - 1000).toISOString())
})
