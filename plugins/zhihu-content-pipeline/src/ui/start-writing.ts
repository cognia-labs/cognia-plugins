/**
 * Writing handoff — turn a selected topic into a tool-enabled Writer chat.
 *
 * The tool-enabled path is the chat/sidecar runner (`resolveSendOptions` →
 * `sendPrompt`), so we bind a chat session to the **Writer pack character**
 * (which carries the zhihu-answer-writer skill) rather than instantiating an
 * Agent Team (whose teammate dispatch is text-only). The Writer's skill is an
 * inherently single-author interactive 4-step flow, so a single character fits
 * it better than a group chat.
 *
 * Dependencies are injected so the handoff is unit-testable without the chat
 * runtime. `ctx.session.startSeededSession` creates the session, persists the
 * seed as its first user message and moves the UI to it in one call.
 */

import { zhihuRoleCharacterId } from "../characters/pack"
import type { TopicRow, PipelineDb } from "../db/tables"

/** Build the seed instruction handed to the Writer for a chosen topic. */
export function buildWritingSeed(topic: Pick<TopicRow, "id" | "title" | "url" | "reason">): string {
  const lines = [
    "请按 zhihu-answer-writer 技能的四步多轮确认流程，为下面这个选题写一篇有高赞气质的知乎回答。",
    "",
    `选题 ID：${topic.id}`,
    `选题：${topic.title}`,
  ]
  if (topic.reason) lines.push(`角度/为什么值得写：${topic.reason}`)
  if (topic.url) lines.push(`相关链接：${topic.url}`)
  lines.push("", "先做问题拆解 + 立场 + 候选钩子，和我确认后再往下。")
  return lines.join("\n")
}

export interface StartWritingDeps {
  /**
   * `startSeededSession` from `@cognia/plugin-sdk/api/agent-turn` — creates the
   * session, persists the seed message and moves the UI in one call. Injected
   * so the handoff stays unit-testable without the chat runtime.
   */
  startSeededSession: (input: {
    title?: string
    characterId?: string
    seedUserMessage?: string
  }) => Promise<{ sessionId: string }>
  db: Pick<PipelineDb, "getTopic" | "rememberWriter" | "setTopicStatus">
  switchSession: (sessionId: string) => Promise<void>
  sessionTitle: (topicTitle: string) => string
}

export class WriterLinkError extends Error {
  constructor(
    readonly sessionId: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

const starts = new WeakMap<StartWritingDeps["db"], Map<string, Promise<string>>>()

export function startWritingForTopic(
  { id }: Pick<TopicRow, "id">,
  deps: StartWritingDeps
): Promise<string> {
  const pending = starts.get(deps.db) ?? new Map<string, Promise<string>>()
  const inFlight = pending.get(id)
  if (inFlight) return inFlight
  starts.set(deps.db, pending)
  const start = () => startOrResume(id, deps)
  const operation = globalThis.navigator?.locks
    ? navigator.locks.request(`zhihu-content-pipeline:writer:${id}`, start)
    : start()
  pending.set(id, operation)
  return operation.finally(() => pending.delete(id))
}

async function startOrResume(id: string, deps: StartWritingDeps): Promise<string> {
  const topic = await deps.db.getTopic(id)
  const sessionId =
    topic.sessionId ??
    (
      await deps.startSeededSession({
        title: deps.sessionTitle(topic.title),
        characterId: zhihuRoleCharacterId("writer"),
        seedUserMessage: buildWritingSeed(topic),
      })
    ).sessionId
  if (topic.sessionId) await deps.switchSession(sessionId)
  if (topic.status === "candidate") {
    try {
      await deps.db.rememberWriter(id, sessionId)
      await deps.db.setTopicStatus(id, "selected", sessionId)
    } catch (error) {
      throw new WriterLinkError(sessionId, error)
    }
  }
  return sessionId
}
