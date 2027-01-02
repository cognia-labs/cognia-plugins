/**
 * Polling: the same commands, found without a public webhook.
 *
 * Neither Host exposes its integration router to the internet, so a Desktop
 * without an ingress URL can only poll. Three cursors, each an `updated`
 * lower bound the next scan starts from: conversation comments and line
 * comments have repository-wide `since` listings, reviews do not, so the
 * most recently updated pull requests are asked for theirs. Overlap between
 * scans is harmless: a version already handled is skipped, and the Bot
 * plane deduplicates the same command from webhook and poll by event id.
 * Polling cannot see deletions; the answer re-reads its command first.
 */

import type { GithubReader } from "@cognia/github-bot-kit"

import {
  fromIssueComment,
  fromReview,
  fromReviewComment,
  type IssueCommentPayload,
  type ReviewCommentPayload,
  type ReviewPayload,
} from "./command-source"
import type { Candidate } from "./receive"

interface CommentScan {
  since: string
  through: string
  page: number
}

export interface PollCursor {
  version: 1
  issueCommentsSince: string
  reviewCommentsSince: string
  reviewsSince: string
  prunedAt?: number
  issueCommentsScan?: CommentScan
  reviewCommentsScan?: CommentScan
  reviewScan?: {
    through: string
    pullPage?: number
    pending: Array<{ number: number; page: number }>
  }
  issueCommentsEtag?: string
  reviewCommentsEtag?: string
  repositoryId?: string
  lastScanAt?: number
  retryAt?: number
}

/** Pages per listing per scan; a busier repository continues from where the scan stopped. */
export const POLL_MAX_PAGES = 10
/** Recently updated pull requests whose reviews are read each scan. */
export const POLL_REVIEW_PULLS = 30
/** With working webhooks, polling is only the safety net for missed deliveries. */
export const WEBHOOK_SAFETY_NET_MS = 300_000

export function initialCursor(watermark: number): PollCursor {
  const since = new Date(watermark).toISOString()
  return { version: 1, issueCommentsSince: since, reviewCommentsSince: since, reviewsSince: since }
}

async function listComments<T extends IssueCommentPayload>(
  reader: GithubReader,
  kind: "issueComments" | "reviewComments",
  next: PollCursor,
  settled: string
): Promise<T[]> {
  const sinceKey = `${kind}Since` as const
  const scanKey = `${kind}Scan` as const
  const etagKey = `${kind}Etag` as const
  const pending = next[scanKey]
  // The progress timestamp cannot identify a page when many comments share a second.
  const since = pending?.since ?? next[sinceKey]
  const through = pending?.through ?? latest([settled], since)
  const firstPage = pending?.page ?? 1
  const stop = firstPage + POLL_MAX_PAGES
  const collection = kind === "issueComments" ? "/issues/comments" : "/pulls/comments"
  const path = `${collection}?sort=updated&direction=asc&since=${encodeURIComponent(since)}`
  const items: T[] = []
  for (let page = firstPage; page < stop; page++) {
    const response = await reader.request<T[]>(
      `${path}&per_page=100&page=${page}`,
      page === 1 ? next[etagKey] : undefined
    )
    if (page === 1 && response.status === 304) return items
    if (!Array.isArray(response.data)) throw new Error(`Invalid GitHub collection: ${path}`)
    items.push(...response.data)
    if (/rel="next"/.test(response.headers.link ?? "")) continue
    if (page === 1 && !items.length) {
      next[etagKey] = response.headers.etag
    } else {
      next[sinceKey] = through
      delete next[etagKey]
      delete next[scanKey]
    }
    return items
  }
  next[scanKey] = { since, through, page: stop }
  delete next[etagKey]
  const progress = latest(
    items.map((item) => (typeof item.updated_at === "string" ? item.updated_at : undefined)),
    next[sinceKey]
  )
  next[sinceKey] = progress > through ? through : progress
  return items
}

const latest = (values: Array<string | undefined>, fallback: string) =>
  values.reduce<string>((max, value) => (value && value > max ? value : max), fallback)

export async function pollCandidates(
  reader: GithubReader,
  repository: { id: string; fullName: string },
  cursor: PollCursor,
  scanAt: number,
  reviewFloor = Date.parse(cursor.reviewsSince)
): Promise<{ candidates: Candidate[]; next: PollCursor }> {
  const candidates: Candidate[] = []
  const next: PollCursor = { ...cursor }
  const settled = new Date(scanAt - 1000).toISOString()
  const push = (raw: ReturnType<typeof fromIssueComment>) => {
    if (raw) candidates.push({ action: "upsert", raw, ingress: "poll", repository })
  }

  const issueComments = await listComments<IssueCommentPayload>(
    reader,
    "issueComments",
    next,
    settled
  )
  for (const comment of issueComments) push(fromIssueComment(comment))
  const reviewComments = await listComments<ReviewCommentPayload>(
    reader,
    "reviewComments",
    next,
    settled
  )
  for (const comment of reviewComments) push(fromReviewComment(comment))

  const through = cursor.reviewScan?.through ?? settled
  let pullPage = cursor.reviewScan ? cursor.reviewScan.pullPage : 1
  const pending = [...(cursor.reviewScan?.pending ?? [])]
  if (!pending.length && pullPage) {
    const response = await reader.request<Array<{ number: number; updated_at: string }>>(
      `/pulls?state=all&sort=updated&direction=desc&per_page=${POLL_REVIEW_PULLS}&page=${pullPage}`
    )
    if (!Array.isArray(response.data)) throw new Error("Invalid GitHub pull request collection")
    const cutoff = Date.parse(cursor.reviewsSince)
    for (const pull of response.data) {
      if (!Number.isSafeInteger(pull.number) || !Number.isFinite(Date.parse(pull.updated_at)))
        throw new Error("Invalid GitHub pull request")
      if (Date.parse(pull.updated_at) >= cutoff) pending.push({ number: pull.number, page: 1 })
    }
    pullPage =
      pending.length === response.data.length && /rel="next"/.test(response.headers.link ?? "")
        ? pullPage + 1
        : undefined
  }

  const remaining: typeof pending = []
  for (const pull of pending) {
    const stopAt = pull.page + 3
    for (let page = pull.page; page < stopAt; page++) {
      const reviews = await reader.request<ReviewPayload[]>(
        `/pulls/${pull.number}/reviews?per_page=100&page=${page}`
      )
      if (!Array.isArray(reviews.data)) throw new Error("Invalid GitHub review collection")
      for (const review of reviews.data) {
        if (
          typeof review.submitted_at === "string" &&
          Date.parse(review.submitted_at) >= reviewFloor
        )
          push(fromReview(review, pull.number))
      }
      if (!/rel="next"/.test(reviews.headers.link ?? "")) break
      if (page + 1 === stopAt) remaining.push({ number: pull.number, page: stopAt })
    }
  }
  if (remaining.length || pullPage) next.reviewScan = { through, pullPage, pending: remaining }
  else {
    delete next.reviewScan
    next.reviewsSince = latest([through], cursor.reviewsSince)
  }
  next.lastScanAt = scanAt
  delete next.retryAt
  return { candidates, next }
}
