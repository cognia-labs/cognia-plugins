import type { Candidate, Repository } from "./github"
import { assess, fields, material, type Draft } from "./proposal"
import type { Radar, Subscription } from "./store"
import { linked, Targets, type Target } from "./targets"

export type Revision = {
  number: number
  confirmedAt: number
  scanId: string
  item: Candidate
  repo: Repository
  draft: Draft
  rootId: string
  rootPath: string
  expectedLogin?: string
}
export type Intent = {
  id: string
  revision: number
  createdAt: number
  localId?: string
  abandonedAt?: number
  deniedAt?: number
}
export type Note = {
  id: string
  source: string
  targetId: string
  accountId: string
  projectId: string
  issueProjectId: string
  ignored: boolean
  draft?: Draft
  revisions: Revision[]
  imports: Intent[]
  importScope?: string
}
export const importScope = (t: Target, source: string) =>
  JSON.stringify([t.projectId, t.issueProjectId, source])
const noteId = (t: Target, source: string) => JSON.stringify([t.accountId, importScope(t, source)])
export const lastIntent = (note: Note) => {
  const intent = note.imports.at(-1)
  return intent && !intent.abandonedAt && !intent.deniedAt ? intent : undefined
}
export const currentRevision = (note: Note) => note.revisions.at(-1)
export function needsReview(note: Note, item: Candidate, repo: Repository, target: Target) {
  const rev = currentRevision(note)
  return (
    !rev ||
    rev.rootId !== target.rootId ||
    rev.rootPath !== target.rootPath ||
    rev.expectedLogin !== target.expectedLogin ||
    material(rev.item, rev.repo) !== material(item, repo)
  )
}
export function readyToImport(note: Note, item: Candidate, feed: Subscription, t: Target) {
  const rev = currentRevision(note)
  return !!(
    rev &&
    feed.repo &&
    linked(feed, t) &&
    !note.ignored &&
    !needsReview(note, item, feed.repo, t) &&
    JSON.stringify(rev.draft) === JSON.stringify(note.draft) &&
    !lastIntent(note) &&
    assess(item, feed).state === "recommended" &&
    feed.scanId &&
    feed.scanId !== rev.scanId &&
    feed.checkedAt &&
    feed.checkedAt >= rev.confirmedAt
  )
}
type Active = { sub: Subscription & { repo: Repository }; item: Candidate; note: Note }

export class Notebook {
  readonly targets: Targets
  constructor(readonly radar: Radar) {
    this.targets = new Targets(radar)
  }
  get table() {
    return this.radar.db.table<Note, string>("proposals")
  }
  private empty(t: Target, source: string): Note {
    return {
      id: noteId(t, source),
      source,
      targetId: t.id,
      projectId: t.projectId,
      issueProjectId: t.issueProjectId,
      accountId: t.accountId,
      ignored: false,
      revisions: [],
      imports: [],
    }
  }
  async list(t: Target, sources: string[]) {
    const rows = await this.table.bulkGet(sources.map((key) => noteId(t, key)))
    return sources.map((source, i) => rows[i] ?? this.empty(t, source))
  }
  async get(t: Target, source: string) {
    return (await this.table.get(noteId(t, source))) ?? this.empty(t, source)
  }
  async update(t: Target, source: string, action: (state: Active) => void) {
    await this.targets.verify(t)
    const { subs, rows, db } = this.radar
    return db.rawDb().transaction("rw", [subs, rows, this.table, this.targets.table], async () => {
      const sub = await subs.get(t.installationId)
      const bound = await this.targets.table.get(t.id)
      const item = await rows.get([t.installationId, source])
      if (
        !sub?.repo ||
        !linked(sub, t) ||
        !bound ||
        bound.rootId !== t.rootId ||
        bound.rootPath !== t.rootPath ||
        bound.expectedLogin !== t.expectedLogin ||
        !item
      )
        throw new Error("access")
      const note = (await this.table.get(noteId(t, source))) ?? this.empty(t, source)
      note.targetId = t.id
      action({ sub: { ...sub, repo: sub.repo }, note, item })
      await this.table.put(note)
      return note
    })
  }
  ignore(t: Target, item: Candidate, ignored: boolean) {
    return this.update(t, item.key, ({ note }) => {
      note.ignored = ignored
    })
  }
  save(t: Target, item: Candidate, draft: Draft) {
    return this.update(t, item.key, ({ note }) => {
      note.draft = fields.parse(draft)
    })
  }
  confirm(t: Target, expected: Candidate, draft: Draft, reviewedRepo?: Repository) {
    return this.update(t, expected.key, ({ sub, item, note }) => {
      if (material(expected, reviewedRepo ?? sub.repo) !== material(item, sub.repo))
        throw new Error("changed")
      if (note.ignored || !sub.scanId || assess(item, sub).state !== "recommended")
        throw new Error("verify")
      const pending = lastIntent(note)
      if (pending && !pending.localId) throw new Error("pending")
      note.draft = fields.parse(draft)
      const last = currentRevision(note)
      if (
        last &&
        !needsReview(note, item, sub.repo, t) &&
        JSON.stringify(note.draft) === JSON.stringify(last.draft)
      )
        return
      note.revisions.push({
        number: note.revisions.length + 1,
        confirmedAt: Date.now(),
        scanId: sub.scanId,
        item,
        repo: sub.repo,
        rootId: t.rootId,
        rootPath: t.rootPath,
        expectedLogin: t.expectedLogin,
        draft: note.draft,
      })
    })
  }
}
