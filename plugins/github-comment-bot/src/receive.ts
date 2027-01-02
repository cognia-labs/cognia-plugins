/**
 * The short half: notice a command, decide whether it is one, and queue the
 * work. It never waits on a person and never runs a model, so a burst of
 * comments cannot hold a slot.
 *
 * In order, a candidate is dropped when it is: this Bot's own output (its
 * marker, or its own account), a machine account's, already handled at this
 * version, edited by someone other than its author, not addressed to the
 * Bot, from before the installation was activated, older than the
 * installation's validity window, or from an author who is not allowed.
 * A refusal is audited locally and never answered in public.
 */

import type {
  BotDeliverySummary,
  BotEventEnvelopeV1,
  BotRunContextV1,
  PluginContext,
} from "@cognia/plugin-sdk"
import {
  findOutputMarker,
  isBotUser,
  type GithubReader,
  type ParsedCommand,
} from "@cognia/github-bot-kit"

import {
  commandEventId,
  commandRevision,
  deliveryVersion,
  fromIssueComment,
  fromReview,
  fromReviewComment,
  MARKER_NAMESPACE,
  parseCommandComment,
  sha256Hex,
  sourceResourceId,
  TASK_REF,
  taskRef,
  threadPrefix,
  toCommandSource,
  toReplyTarget,
  type CommandSourceV1,
  type GithubActor,
  type IssueCommentPayload,
  type RawCommandComment,
  type ReplyTarget,
  type ReviewCommentPayload,
  type ReviewPayload,
  type ThreadKind,
} from "./command-source"
import type { Config } from "./config"
import type { BotIdentity } from "./identity"
import type { ReplyRequest } from "./messages"
import { authorizeAuthor, recheckSource } from "./recheck"

export interface Candidate {
  action: "upsert" | "delete"
  change?: "created" | "edited"
  previousBody?: string
  raw: RawCommandComment
  ingress: CommandSourceV1["ingress"]
  repository: { id: string; fullName: string }
  /** Who performed the event (webhook only); an edit by anyone else is not the author's. */
  sender?: GithubActor
}

export type CandidateOutcome = "queued" | "replied" | "cancelled" | "ignored" | "denied" | "expired"

/** Event types the `github` trigger listens to. */
export const COMMAND_EVENT_TYPES = [
  "issue_comment.created",
  "issue_comment.edited",
  "issue_comment.deleted",
  "pull_request_review_comment.created",
  "pull_request_review_comment.edited",
  "pull_request_review_comment.deleted",
  "pull_request_review.submitted",
  "pull_request_review.edited",
] as const

interface WebhookPayload {
  repository?: { id?: unknown; full_name?: unknown }
  sender?: { id?: unknown; login?: unknown; type?: unknown }
  changes?: { body?: { from?: unknown } }
  comment?: IssueCommentPayload & ReviewCommentPayload
  issue?: { number?: unknown; pull_request?: unknown }
  pull_request?: { number?: unknown }
  review?: ReviewPayload
}

export function candidateFromEvent(
  event: Pick<BotEventEnvelopeV1, "type" | "payload">,
  config: Pick<Config, "repository">
): Candidate | undefined {
  const payload = (event.payload ?? {}) as WebhookPayload
  const fullName = payload.repository?.full_name
  const id = payload.repository?.id
  if (
    typeof fullName !== "string" ||
    fullName.toLowerCase() !== config.repository.toLowerCase() ||
    (typeof id !== "number" && typeof id !== "string")
  )
    return undefined
  const repository = { id: String(id), fullName }
  const sender =
    typeof payload.sender?.id === "number" && typeof payload.sender.login === "string"
      ? {
          id: payload.sender.id,
          login: payload.sender.login,
          ...(typeof payload.sender.type === "string" ? { type: payload.sender.type } : {}),
        }
      : undefined
  const [kind, action] = event.type.split(".")
  let raw: RawCommandComment | undefined
  if (kind === "issue_comment" && payload.comment)
    raw = fromIssueComment(payload.comment, payload.issue)
  else if (kind === "pull_request_review_comment" && payload.comment)
    raw = fromReviewComment(
      payload.comment,
      typeof payload.pull_request?.number === "number" ? payload.pull_request.number : undefined
    )
  else if (
    kind === "pull_request_review" &&
    payload.review &&
    typeof payload.pull_request?.number === "number"
  )
    raw = fromReview(payload.review, payload.pull_request.number)
  if (!raw) return undefined
  const previousBody = payload.changes?.body?.from
  return {
    action: action === "deleted" ? "delete" : "upsert",
    ...(action === "created" || action === "edited" ? { change: action } : {}),
    ...(action === "edited" && typeof previousBody === "string" ? { previousBody } : {}),
    raw,
    ingress: "webhook",
    repository,
    ...(sender ? { sender } : {}),
  }
}

export interface ReceiveEnvironment {
  reader: GithubReader
  identity: BotIdentity
  trigger: string
  /** Comments created before this are history, never commands. */
  watermark: number
  now: () => number
}

const seenKey = (installationId: string, resourceId: string) =>
  `seen:v1:${installationId}:${resourceId}`

type CancelTarget = { deliveryId: string; resourceId: string; ref: string }
type Version = {
  revision: string
  bodyHash?: string
  sequence?: number
  created?: boolean
  pendingCancel?: CancelTarget[]
}
type SeenVersion = string | { revision: string; reviewBodyHash: string } | Version

function normalized(value: SeenVersion): Version {
  if (typeof value === "string") return { revision: value }
  if ("reviewBodyHash" in value) return { revision: value.revision, bodyHash: value.reviewBodyHash }
  return value
}

function newer(a: Version, b: Version) {
  const delta = Date.parse(a.revision) - Date.parse(b.revision)
  return delta > 0 || (delta === 0 && (a.sequence ?? 0) > (b.sequence ?? 0))
}

function couldWithdrawCommand(candidate: Candidate, trigger: string): boolean {
  if (candidate.action === "delete") return true
  if (candidate.ingress === "poll") {
    const { sourceKind, revision, createdAt } = candidate.raw
    return sourceKind === "review" || revision !== createdAt
  }
  return (
    candidate.change === "edited" &&
    (candidate.previousBody === undefined ||
      parseCommandComment(candidate.previousBody, trigger).kind !== "none")
  )
}

export async function pruneSeen(ctx: PluginContext, installationId: string, now: number) {
  const prefix = seenKey(installationId, "")
  const cutoff = now - 7 * 24 * 3_600_000
  for (const key of await ctx.storage.keys()) {
    if (!key.startsWith(prefix)) continue
    const stored = await ctx.storage.get<SeenVersion>(key)
    if (stored && Date.parse(normalized(stored).revision) < cutoff) await ctx.storage.remove(key)
  }
}

export async function considerCandidate(
  ctx: PluginContext,
  run: BotRunContextV1,
  config: Config,
  env: ReceiveEnvironment,
  candidate: Candidate
): Promise<CandidateOutcome> {
  const { raw } = candidate
  const resourceId = sourceResourceId(
    candidate.repository.fullName,
    raw.threadNumber,
    raw.sourceKind,
    raw.id
  )
  if (raw.user.id === env.identity.id || isBotUser(raw.user)) return "ignored"
  const seen = seenKey(run.installationId, resourceId)
  const stored = await ctx.storage.get<SeenVersion>(seen)
  const parsed = parseCommandComment(raw.body, env.trigger)
  const unseenDiscussion = !stored && parsed.kind === "none"
  if (unseenDiscussion && !couldWithdrawCommand(candidate, env.trigger)) return "ignored"
  if (candidate.action !== "delete" && findOutputMarker(raw.body, MARKER_NAMESPACE))
    return "ignored"

  // Enqueue and seen are separate commits. The Host can hold a newer command
  // or control reply even when the last seen write never reached storage.
  const [receipt] = await ctx.bots.listDeliveries(run.runId, { resourceId, limit: 1 })
  const durable = receipt && deliveryVersion(receipt.eventId, candidate.repository.id, raw)
  if (unseenDiscussion && (!durable || !ACTIVE.includes(receipt.status))) return "ignored"
  const local = stored ? normalized(stored) : undefined
  const previous: Version | undefined =
    durable && (!local || newer(durable, local)) ? durable : local
  if (previous && Date.parse(previous.revision) > Date.parse(raw.revision)) return "ignored"
  if (candidate.action === "delete") {
    const cancelled = await ctx.bots.cancelResource(run.runId, { resourceId })
    if (cancelled) await enqueueTrackingCancel(ctx, run, config, candidate, [resourceId])
    await ctx.storage.set(seen, raw.revision)
    return cancelled ? "cancelled" : "ignored"
  }
  const bodyHash = await sha256Hex(raw.body)
  const sameTime = previous && Date.parse(previous.revision) === Date.parse(raw.revision)
  const replay = sameTime && previous.bodyHash === bodyHash
  const pendingCancel = replay ? previous.pendingCancel : undefined
  if (replay && !pendingCancel) return "ignored"
  if (sameTime && !replay) {
    if (candidate.change === "created" || (!previous.bodyHash && candidate.change !== "edited"))
      return "ignored"
    // The first edit follows creation. A second edit, review, poll or control
    // action with the same clock value needs GitHub to establish the order.
    const firstEdit =
      previous.created &&
      candidate.change === "edited" &&
      parsed.kind === "command" &&
      (parsed.verb === "ask" || parsed.verb === "review") &&
      candidate.sender?.id === raw.user.id
    if (!firstEdit && !(parsed.kind === "command" && parsed.verb === "cancel")) {
      const current = await recheckSource(
        env.reader,
        {
          sourceKind: raw.sourceKind,
          sourceId: String(raw.id),
          actor: raw.user,
          threadNumber: raw.threadNumber,
          sourceRevision: raw.revision,
          sourceBodyHash: bodyHash,
        },
        config,
        env.now,
        { checkAge: false }
      )
      if (current.status !== "current") return "ignored"
    }
  }
  const version = {
    revision: raw.revision,
    bodyHash,
    sequence: sameTime ? (previous.sequence ?? 0) + (replay ? 0 : 1) : 0,
    ...(candidate.change === "created" ? { created: true } : {}),
  }
  const markSeen = () => ctx.storage.set(seen, version)

  // Someone else's edit cannot command the Bot with the author's authority,
  // and the author's earlier version no longer exists on GitHub.
  if (candidate.sender && candidate.sender.id !== raw.user.id) {
    await supersede(ctx, run, config, candidate, resourceId)
    await markSeen()
    return "cancelled"
  }
  if (parsed.kind === "none") {
    // An edit that removed the mention withdraws the command.
    await supersede(ctx, run, config, candidate, resourceId)
    await markSeen()
    return "ignored"
  }
  if (Date.parse(raw.createdAt) < env.watermark) {
    await markSeen()
    return "ignored"
  }
  const threadKind: ThreadKind =
    raw.threadKind ??
    ((await env.reader.request<{ pull_request?: unknown }>(`/issues/${raw.threadNumber}`)).data
      .pull_request
      ? "pull_request"
      : "issue")
  const located = { ...raw, threadKind }
  const target = await toReplyTarget(located, candidate.repository, candidate.ingress, version)

  if (env.now() - Date.parse(raw.revision) > config.commandMaxAgeMs) {
    // Automatic mode answers with a fixed template; approval mode would ask
    // a person to approve telling someone their command was too old.
    if (config.publicationMode === "automatic") {
      const author = await authorizeAuthor(env.reader, raw.user, config)
      if (author.outcome === "allowed") await enqueueReply(ctx, run, target, { kind: "expired" })
    }
    await markSeen()
    return "expired"
  }
  const author = await authorizeAuthor(env.reader, raw.user, config)
  if (author.outcome === "denied") {
    run.log("warn", "Command from an unauthorized author ignored", {
      reason: author.reason,
      thread: raw.threadNumber,
    })
    await markSeen()
    return "denied"
  }

  if (parsed.kind === "command" && parsed.verb === "cancel") {
    const current = await recheckSource(env.reader, target, config, env.now)
    if (current.status !== "current") return "ignored"
  }
  const outcome = await dispatch(ctx, run, config, candidate, located, target, parsed, resourceId, {
    ...version,
    pendingCancel,
  })
  await markSeen()
  return outcome
}

async function dispatch(
  ctx: PluginContext,
  run: BotRunContextV1,
  config: Config,
  candidate: Candidate,
  raw: RawCommandComment & { threadKind: ThreadKind },
  target: ReplyTarget,
  parsed: Exclude<ParsedCommand, { kind: "none" }>,
  resourceId: string,
  version: Version & { bodyHash: string; sequence: number }
): Promise<CandidateOutcome> {
  // A newer version of this comment replaces whatever its older one queued.
  await ctx.bots.cancelResource(run.runId, { resourceId, exceptRevision: commandRevision(target) })
  if (parsed.kind === "invalid") {
    await enqueueReply(ctx, run, target, {
      kind: "usage",
      reason: parsed.reason,
      ...(parsed.verb ? { verb: parsed.verb } : {}),
    })
    return "replied"
  }
  const refArgument = (args: string) => {
    const value = args.trim().replace(/^#/, "").toLowerCase()
    return value === "" ? null : TASK_REF.test(value) ? value : undefined
  }
  switch (parsed.verb) {
    case "help":
      await enqueueReply(ctx, run, target, { kind: "help" })
      return "replied"
    case "fix":
    case "retry":
      await enqueueReply(ctx, run, target, { kind: "not_enabled", verb: parsed.verb })
      return "replied"
    case "status": {
      const value = refArgument(parsed.args)
      if (value === undefined) {
        await enqueueReply(ctx, run, target, { kind: "usage", reason: "bad_task_ref" })
        return "replied"
      }
      await enqueueReply(ctx, run, target, { kind: "status", ...(value ? { taskRef: value } : {}) })
      return "replied"
    }
    case "cancel": {
      const value = refArgument(parsed.args)
      if (value === undefined) {
        await enqueueReply(ctx, run, target, { kind: "usage", reason: "bad_task_ref" })
        return "replied"
      }
      // Selecting "latest" twice would cancel the next task when a reply retries.
      let targets = version.pendingCancel
      if (!targets) {
        const active = await activeThreadTasks(
          ctx,
          run,
          candidate.repository.fullName,
          raw.threadNumber
        )
        const selected = value ? active.filter((task) => task.ref === value) : active.slice(0, 1)
        targets = selected.map(({ row, ref }) => ({
          deliveryId: row.id,
          resourceId: row.resource!.id,
          ref,
        }))
        await ctx.storage.set(seenKey(run.installationId, resourceId), {
          ...version,
          pendingCancel: targets,
        })
      }
      const cancelled = await cancelThreadTasks(ctx, run, targets)
      if (cancelled.resourceIds.length)
        await enqueueTrackingCancel(ctx, run, config, candidate, cancelled.resourceIds)
      await enqueueReply(ctx, run, target, { kind: "cancelled", taskRefs: cancelled.refs })
      return "cancelled"
    }
    case "review":
      if (raw.threadKind !== "pull_request") {
        await enqueueReply(ctx, run, target, { kind: "usage", reason: "review_on_issue" })
        return "replied"
      }
      break
    case "ask":
      break
  }
  const source = await toCommandSource(
    raw,
    candidate.repository,
    candidate.ingress,
    parsed,
    version
  )
  const { deliveryId } = await ctx.bots.enqueue(run.runId, {
    triggerId: "execute",
    eventId: commandEventId(source),
    type: "github-command.execute",
    payload: { ...source, revision: commandRevision(source) },
    resource: {
      kind: "github_command",
      id: resourceId,
      scope: source.repositoryId,
      ...(source.sourceUrl ? { url: source.sourceUrl } : {}),
    },
  })
  const deliveries = await ctx.bots.listDeliveries(run.runId, {
    resourceId,
    triggerId: "execute",
    limit: 1,
  })
  const latest = deliveries[0]
  return latest?.id === deliveryId && ACTIVE.includes(latest.status) ? "queued" : "ignored"
}

const ACTIVE: BotDeliverySummary["status"][] = ["pending", "leased", "running", "parked"]

export async function* threadDeliveries(
  ctx: PluginContext,
  run: BotRunContextV1,
  repository: string,
  threadNumber: number,
  activeOnly = false
) {
  const resourceIdPrefix = threadPrefix(repository, threadNumber)
  const limit = 200
  let firstId: string | undefined
  for (let offset = 0; ; offset += limit) {
    const query = {
      resourceIdPrefix,
      triggerId: "execute",
      limit,
      offset,
      ...(activeOnly ? { status: ACTIVE } : {}),
    }
    const rows = await ctx.bots.listDeliveries(run.runId, query)
    if (firstId && rows[0]?.id === firstId)
      throw new Error("Incomplete thread history: the Host must support delivery pagination")
    firstId = rows[0]?.id
    for (const row of rows) if (row.resource?.id.startsWith(resourceIdPrefix)) yield row
    if (rows.length < limit) break
  }
}

/** The thread's unfinished answers, newest first; `ref` narrows to one. */
export async function activeThreadTasks(
  ctx: PluginContext,
  run: BotRunContextV1,
  repository: string,
  threadNumber: number
) {
  const tasks = []
  for await (const row of threadDeliveries(ctx, run, repository, threadNumber, true)) {
    tasks.push({ row, ref: await taskRef(row.resource!.id) })
  }
  return tasks
}

async function cancelThreadTasks(
  ctx: PluginContext,
  run: BotRunContextV1,
  targets: CancelTarget[]
) {
  const refs = new Set<string>()
  const resourceIds = new Set<string>()
  for (const { deliveryId, resourceId, ref } of targets) {
    const [latest] = await ctx.bots.listDeliveries(run.runId, {
      resourceId,
      triggerId: "execute",
      limit: 1,
    })
    if (latest?.id !== deliveryId) continue
    if (ACTIVE.includes(latest.status)) {
      if (!(await ctx.bots.cancelResource(run.runId, { resourceId }))) continue
    } else if (latest.status !== "dismissed") continue
    refs.add(ref)
    resourceIds.add(resourceId)
  }
  return { refs: [...refs], resourceIds: [...resourceIds] }
}

async function supersede(
  ctx: PluginContext,
  run: BotRunContextV1,
  config: Config,
  candidate: Candidate,
  resourceId: string
) {
  const cancelled = await ctx.bots.cancelResource(run.runId, { resourceId })
  if (cancelled) await enqueueTrackingCancel(ctx, run, config, candidate, [resourceId])
}

export interface ReplyEnvelopeV1 {
  schemaVersion: 1
  /** For `cancelResource(..., exceptRevision)`: a newer version supersedes this reply too. */
  revision: string
  target: ReplyTarget
  reply: ReplyRequest
}

export interface TrackingCancelEnvelopeV1 {
  schemaVersion: 1
  revision: string
  repository: string
  repositoryId: string
  resourceIds: string[]
}

async function enqueueReply(
  ctx: PluginContext,
  run: BotRunContextV1,
  target: ReplyTarget,
  reply: ReplyRequest
) {
  const resourceId = sourceResourceId(
    target.repository,
    target.threadNumber,
    target.sourceKind,
    target.sourceId
  )
  await ctx.bots.enqueue(run.runId, {
    triggerId: "reply",
    eventId: `gh-cmd-reply:${target.repositoryId}:${target.sourceKind}:${target.sourceId}:${commandRevision(target)}:${reply.kind}`,
    type: "github-command.reply",
    payload: {
      schemaVersion: 1,
      revision: commandRevision(target),
      target,
      reply,
    } satisfies ReplyEnvelopeV1,
    resource: { kind: "github_command", id: resourceId, scope: target.repositoryId },
  })
}

/** Cancelled work's tracking comments say so; only automatic mode has any. */
async function enqueueTrackingCancel(
  ctx: PluginContext,
  run: BotRunContextV1,
  config: Config,
  candidate: Candidate,
  resourceIds: string[]
) {
  if (config.publicationMode !== "automatic" || !resourceIds.length) return
  const digest = (await sha256Hex(JSON.stringify([...resourceIds].sort()))).slice(0, 16)
  await ctx.bots.enqueue(run.runId, {
    triggerId: "reply",
    eventId: `gh-cmd-track:${candidate.repository.id}:${digest}:${candidate.raw.revision}`,
    type: "github-command.tracking",
    payload: {
      schemaVersion: 1,
      revision: candidate.raw.revision,
      repository: candidate.repository.fullName,
      repositoryId: candidate.repository.id,
      resourceIds,
    } satisfies TrackingCancelEnvelopeV1,
    resource: {
      kind: "github_command_tracking",
      id: `tracking:${digest}`,
      scope: candidate.repository.id,
    },
  })
}
