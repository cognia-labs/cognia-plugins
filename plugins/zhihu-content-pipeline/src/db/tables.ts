/**
 * Plugin Dexie data layer (ADR plugin-dev/dexie-tables).
 *
 * Namespaced tables (`zhihu-content-pipeline:<name>`, declared in the
 * manifest `dexie` block) back the pipeline's products:
 *  - `topics`   — candidate selections produced by the front workflow.
 *  - `writerSessions` — durable receipts for handoffs, including unfinished links.
 *  - `research` — research notes gathered for a chosen topic.
 *  - `drafts`   — final answer drafts saved by the writing crew.
 *
 * Pure row builders + a tolerant candidate parser keep the logic unit-testable
 * without IndexedDB; `createPipelineDb(dexie)` wraps a live `PluginDexieAPI`
 * (the handle captured in `activate()`) for the custom node + plugin tools that
 * actually persist — agents can't reach `ctx.dexie` directly, so they go
 * through the `zhihu_save_*` tools, and the workflow's save-topics node closes
 * over this same handle.
 */

import type { PluginDexieAPI } from "@cognia/plugin-sdk"
export type TopicStatus = "candidate" | "selected" | "done"
export type DraftStatus = "draft" | "published"

export interface TopicRow {
  id: string
  title: string
  url?: string
  source: string
  /** Why it's trending / worth writing — the scout's evidence. */
  reason?: string
  /** Heuristic 0-100 score from the ranking step. */
  score?: number
  status: TopicStatus
  createdAt: number
  /**
   * The Writer session opened for this topic, recorded once it has actually
   * started — how a saved draft finds its way back to the conversation.
   */
  sessionId?: string
}

export interface ResearchRow {
  id: string
  topicId?: string
  /** e.g. "fact", "case", "data", "source". */
  kind: string
  content: string
  sourceUrl?: string
  createdAt: number
}

export interface DraftRow {
  id: string
  topicId?: string
  title: string
  markdownBody: string
  /** Illustration file paths or source URLs. */
  images: string[]
  status: DraftStatus
  createdAt: number
}

/** Table names without the `<pluginId>:` prefix (the API adds it). */
export const TABLES = {
  topics: "topics",
  writerSessions: "writerSessions",
  research: "research",
  drafts: "drafts",
} as const

export class MissingTopicError extends Error {
  constructor(id: string) {
    super(`Topic ${id} no longer exists.`)
  }
}

export class MissingReviewItemError extends Error {
  constructor(
    readonly kind: "draft" | "research",
    id: string
  ) {
    super(`${kind === "draft" ? "Draft" : "Research note"} ${id} no longer exists.`)
  }
}

/** Generate a sortable-ish unique id without depending on crypto.randomUUID. */
export function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** Shape the front workflow's ranking step emits per candidate. */
export interface CandidateInput {
  title: string
  url?: string
  reason?: string
  score?: number
}

export function parseCandidates(input: unknown): CandidateInput[] {
  return parseCandidatesStrict(input).candidates
}

export function parseCandidatesStrict(input: unknown): {
  candidates: CandidateInput[]
  error?: "syntax" | "shape"
} {
  let parsed = input
  if (input === undefined) return { candidates: [] }
  if (typeof input === "string") {
    const text = input.trim()
    if (!text) return { candidates: [] }
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    try {
      parsed = JSON.parse(fence ? fence[1] : text)
    } catch {
      return { candidates: [], error: "syntax" }
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const wrapper = parsed as Record<string, unknown>
    parsed = Array.isArray(wrapper.candidates) ? wrapper.candidates : wrapper.topics
  }
  if (!Array.isArray(parsed)) return { candidates: [], error: "shape" }
  const candidates = normalizeCandidates(parsed)
  return parsed.length && !candidates.length ? { candidates, error: "shape" } : { candidates }
}

function normalizeCandidates(arr: unknown[]): CandidateInput[] {
  const out: CandidateInput[] = []
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue
    const r = raw as Record<string, unknown>
    const title = typeof r.title === "string" ? r.title.trim() : ""
    if (!title) continue
    const score = typeof r.score === "number" ? r.score : Number(r.score)
    out.push({
      title,
      url: typeof r.url === "string" ? r.url : undefined,
      reason: typeof r.reason === "string" ? r.reason : undefined,
      score: Number.isFinite(score) ? score : undefined,
    })
  }
  return out
}

/** Build a candidate topic row from a parsed candidate. */
export function buildTopicRow(c: CandidateInput, source: string): TopicRow {
  return {
    id: genId("topic"),
    title: c.title,
    url: c.url,
    source,
    reason: c.reason,
    score: c.score,
    status: "candidate",
    createdAt: Date.now(),
  }
}

export const REVIEW_PAGE_SIZE = 20
export type PageCursor = Pick<TopicRow, "createdAt" | "id">
type NoteHeader = PageCursor & { kind: string; topicTitle?: string }
type DraftHeader = PageCursor & { title: string; sessionId?: string }
export type ReviewPage = (
  | { view: "candidates"; rows: TopicRow[] }
  | { view: "research"; rows: NoteHeader[] }
  | { view: "drafts"; rows: DraftHeader[] }
) & { next?: PageCursor }

function pageOf<T extends PageCursor>(items: T[]) {
  const rows = items.slice(0, REVIEW_PAGE_SIZE)
  const last = rows.at(-1)
  const next =
    items.length > rows.length && last ? { createdAt: last.createdAt, id: last.id } : undefined
  return { rows, next }
}

/** Typed accessor over the plugin tables. */
export interface PipelineDb {
  saveTopics(candidates: CandidateInput[], source: string): Promise<TopicRow[]>
  listTopics(): Promise<TopicRow[]>
  getTopic(id: string): Promise<TopicRow>
  rememberWriter(topicId: string, sessionId: string): Promise<void>
  writerTopic(sessionId: string): Promise<string | undefined>
  /** Set a topic's status; `sessionId` records the Writer session it went to. */
  setTopicStatus(id: string, status: TopicStatus, sessionId?: string): Promise<void>
  saveResearch(row: Omit<ResearchRow, "id" | "createdAt">): Promise<ResearchRow>
  listResearch(): Promise<ResearchRow[]>
  saveDraft(
    row: Omit<DraftRow, "id" | "createdAt" | "status"> & { status?: DraftStatus }
  ): Promise<DraftRow>
  listDrafts(): Promise<DraftRow[]>
  reviewPage(view: ReviewPage["view"], before?: PageCursor): Promise<ReviewPage>
  getDraft(id: string): Promise<DraftRow>
  getResearch(id: string): Promise<ResearchRow>
}

/** Wrap a live PluginDexieAPI into the typed pipeline DAO. */
export function createPipelineDb(dexie: PluginDexieAPI): PipelineDb {
  const topics = () => dexie.table<TopicRow, string>(TABLES.topics)
  const writers = () =>
    dexie.table<{ id: string; sessionId: string }, string>(TABLES.writerSessions)
  const unsaved = new Map<string, string>()
  const research = () => dexie.table<ResearchRow, string>(TABLES.research)
  const drafts = () => dexie.table<DraftRow, string>(TABLES.drafts)

  return {
    async reviewPage(view, before) {
      const end = before ? [before.createdAt, before.id] : [[]]
      if (view === "candidates") {
        const rows = await topics()
          .where("[status+createdAt+id]")
          .between(["candidate"], ["candidate", ...end])
          .reverse()
          .limit(REVIEW_PAGE_SIZE + 1)
          .toArray()
        return { view, ...pageOf(rows) }
      }
      const table = view === "drafts" ? drafts() : research()
      const index = view === "drafts" ? "[createdAt+id+title]" : "[createdAt+id+kind]"
      const summaries: (PageCursor & { label: string })[] = []
      await table
        .where(index)
        .below(end)
        .reverse()
        .limit(REVIEW_PAGE_SIZE + 1)
        .eachKey((key) => {
          const [createdAt, id, label] = key as [number, string, string]
          summaries.push({ createdAt, id, label })
        })
      const { rows, next } = pageOf(summaries)
      const topicIds = new Map<string, string>()
      if (rows.length) {
        await table
          .where("[id+topicId]")
          .inAnyRange(rows.map(({ id }) => [[id], [id, []]]))
          .eachKey((key) => {
            const [id, topicId] = key as [string, string]
            topicIds.set(id, topicId)
          })
      }
      const ids = [...new Set(topicIds.values())]
      const related = await topics().bulkGet(ids)
      const byId = new Map(ids.map((id, i) => [id, related[i]]))
      if (view === "research") {
        return {
          view,
          next,
          rows: rows.map(({ id, createdAt, label }) => ({
            id,
            createdAt,
            kind: label,
            topicTitle: byId.get(topicIds.get(id) ?? "")?.title,
          })),
        }
      }
      const missing = ids.filter((id) => !byId.get(id)?.sessionId)
      const pending = await writers().bulkGet(missing)
      const receipts = new Map(missing.map((id, i) => [id, pending[i]?.sessionId]))
      return {
        view,
        next,
        rows: rows.map(({ id, createdAt, label }) => {
          const topicId = topicIds.get(id) ?? ""
          return {
            id,
            createdAt,
            title: label,
            sessionId:
              byId.get(topicId)?.sessionId ?? unsaved.get(topicId) ?? receipts.get(topicId),
          }
        }),
      }
    },
    async getDraft(id) {
      const row = await drafts().get(id)
      if (!row) throw new MissingReviewItemError("draft", id)
      return row
    },
    async getResearch(id) {
      const row = await research().get(id)
      if (!row) throw new MissingReviewItemError("research", id)
      return row
    },
    async saveTopics(candidates, source) {
      const rows = candidates.map((c) => buildTopicRow(c, source))
      if (rows.length > 0) await topics().bulkPut(rows)
      return rows
    },
    async listTopics() {
      const all = await topics().toArray()
      return all.sort((a, b) => b.createdAt - a.createdAt)
    },
    async getTopic(id) {
      const topic = await topics().get(id)
      if (!topic) throw new MissingTopicError(id)
      if (topic.sessionId) return topic
      const sessionId = unsaved.get(id) ?? (await writers().get(id))?.sessionId
      return sessionId ? { ...topic, sessionId } : topic
    },
    async rememberWriter(id, sessionId) {
      unsaved.set(id, sessionId)
      await writers().put({ id, sessionId })
      if (unsaved.get(id) === sessionId) unsaved.delete(id)
    },
    async writerTopic(sessionId) {
      for (const [topicId, pendingId] of unsaved) if (pendingId === sessionId) return topicId
      const writer = await writers().where("sessionId").equals(sessionId).first()
      if (writer) return writer.id
      return (await topics().where("sessionId").equals(sessionId).first())?.id
    },
    async setTopicStatus(id, status, sessionId) {
      const updated = await topics().update(id, sessionId ? { status, sessionId } : { status })
      if (!updated) throw new MissingTopicError(id)
    },
    async saveResearch(row) {
      const full: ResearchRow = { ...row, id: genId("research"), createdAt: Date.now() }
      await research().put(full)
      return full
    },
    async saveDraft(row) {
      const full: DraftRow = {
        ...row,
        images: row.images ?? [],
        status: row.status ?? "draft",
        id: genId("draft"),
        createdAt: Date.now(),
      }
      await drafts().put(full)
      return full
    },
    async listResearch() {
      const all = await research().toArray()
      return all.sort((a, b) => b.createdAt - a.createdAt)
    },
    async listDrafts() {
      const all = await drafts().toArray()
      return all.sort((a, b) => b.createdAt - a.createdAt)
    },
  }
}
