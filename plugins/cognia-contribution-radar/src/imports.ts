import type { IssueWire } from "@cognia/plugin-sdk/api/issues"
import type { Candidate } from "./github"
import {
  Notebook,
  currentRevision,
  importScope,
  lastIntent,
  readyToImport,
  type Note,
  type Revision,
} from "./notebook"
import type { Radar } from "./store"
import type { Target } from "./targets"

export class RecordedRefusal extends Error {}

const writes = new Set<string>()
async function exclusive<T>(target: Target, item: Candidate, action: () => Promise<T>): Promise<T> {
  const scope = "cognia-contribution-radar:" + importScope(target, item.key)
  const locks = globalThis.navigator?.locks
  if (locks) {
    return locks.request(scope, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error("inFlight")
      return action()
    })
  }
  if (writes.has(scope)) throw new Error("inFlight")
  writes.add(scope)
  try {
    return await action()
  } finally {
    writes.delete(scope)
  }
}

function denied(e: unknown) {
  return (
    e instanceof Error &&
    (e.name === "PermissionError" ||
      (e.name === "PersonalSinkWithheldError" &&
        "code" in e &&
        e.code === "personal_sink_withheld"))
  )
}

function inside(t: Target, issue: IssueWire) {
  return t.projectId === issue.projectId && t.issueProjectId === issue.issueProjectId
}
function matches(t: Target, item: Candidate, issue: IssueWire, note: Note) {
  if (!inside(t, issue)) return false
  const prior = lastIntent(note)
  if (prior?.localId === issue.id) return true
  const repo = new URL(item.url).pathname.split("/").slice(1, 3).join("/").toLowerCase()
  const exact = repo + "#" + item.number
  const sameUrl = (url: string) => url.toLowerCase().replace(/\/$/, "") === item.url.toLowerCase()
  const refs = (issue.externalRefs ?? []).filter((ref) => ref.provider === "github")
  if (refs.length)
    return refs.some(
      (ref) =>
        ref.departedAt === undefined &&
        ref.externalId.toLowerCase() === exact &&
        (ref.url === undefined || sameUrl(ref.url))
    )
  if (issue.githubRef)
    return (
      issue.githubRef.repoFullName.toLowerCase() === repo &&
      issue.githubRef.number === item.number &&
      sameUrl(issue.githubRef.htmlUrl)
    )
  const [, source, attempt, revision] = issue.description?.split(/\r?\n/, 4) ?? []
  return (
    source === sourceMarker(t, item) &&
    /^Proposal r\d+$/.test(revision) &&
    (prior ? attempt === "Radar import " + prior.id : /^Radar import [0-9a-f-]{36}$/i.test(attempt))
  )
}

function sourceMarker(target: Target, item: Candidate) {
  return "Radar source github.com/" + target.repoId + "/" + item.id
}

function description(t: Target, rev: Revision, importId: string, zh: boolean) {
  const { goal, scope, exclude, acceptance, tests } = rev.draft
  const sections = zh
    ? ["修复目标", "范围", "非目标", "验收条件", "验证方法"]
    : ["Goal", "Scope", "Non-goals", "Acceptance", "Tests"]
  return [
    rev.item.url,
    sourceMarker(t, rev.item),
    "Radar import " + importId,
    "Proposal r" + rev.number,
    ...[goal, scope, exclude, acceptance, tests].map((v, i) => "\n## " + sections[i] + "\n" + v),
    rev.repo.guide?.url ?? "",
  ]
    .join("\n")
    .trim()
}
export class Imports {
  readonly notes: Notebook
  private waiting = new Set<string>()
  private listeners = new Set<() => void>()
  pendingWrites = () => this.waiting
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private writing(id: string, active: boolean) {
    this.waiting = new Set(this.waiting)
    if (active) this.waiting.add(id)
    else this.waiting.delete(id)
    this.listeners.forEach((listener) => listener())
  }
  constructor(readonly radar: Radar) {
    this.notes = new Notebook(radar)
  }
  async find(t: Target, item: Candidate) {
    await this.notes.targets.verify(t)
    const note = await this.notes.get(t, item.key)
    const rows = await this.radar.ctx.issues.list({
      projectId: t.projectId,
      issueProjectId: t.issueProjectId,
    })
    return rows.filter((issue) => matches(t, item, issue, note))
  }
  bind(t: Target, item: Candidate, revision: number, id: string) {
    return exclusive(t, item, () => this.link(t, item, revision, id))
  }
  private async link(t: Target, item: Candidate, revision: number, id: string) {
    const selected = await this.radar.ctx.issues.get(id)
    if (!selected || selected.id !== id || !(await this.find(t, item)).some((m) => m.id === id))
      throw new Error("mismatch")
    return this.notes.update(t, item.key, (state) => {
      const { note, sub } = state
      if (!matches(t, state.item, selected, note)) throw new Error("mismatch")
      if (currentRevision(note)?.number !== revision) throw new Error("verify")
      const existing = lastIntent(note)
      if (existing && !existing.localId) {
        existing.localId = id
        delete note.importScope
        return
      }
      if (!readyToImport(note, state.item, sub, t)) throw new Error("verify")
      note.imports.push({ id: crypto.randomUUID(), revision, createdAt: Date.now(), localId: id })
    })
  }
  create(t: Target, item: Candidate, revision: number) {
    return exclusive(t, item, async () => {
      const scope = importScope(t, item.key)
      try {
        return await this.createOnce(t, item, revision, scope)
      } finally {
        if (this.waiting.has(scope)) this.writing(scope, false)
      }
    })
  }
  private async createOnce(t: Target, item: Candidate, revision: number, scope: string) {
    if ((await this.find(t, item)).length) throw new Error("matches")
    const id = crypto.randomUUID()
    const record = await this.notes.update(t, item.key, ({ note, item: latest, sub }) => {
      if (lastIntent(note)) throw new Error("pending")
      if (currentRevision(note)?.number !== revision || !readyToImport(note, latest, sub, t))
        throw new Error("verify")
      note.importScope = scope
      note.imports.push({ id, revision, createdAt: Date.now() })
    })
    this.writing(scope, true)
    const rev = currentRevision(record)!
    let issue: IssueWire
    try {
      await this.notes.targets.verify(t)
      this.radar.signal.signal.throwIfAborted()
      issue = await this.radar.ctx.issues.create({
        projectId: t.projectId,
        issueProjectId: t.issueProjectId,
        title: rev.item.title,
        description: description(
          t,
          rev,
          id,
          this.radar.ctx.i18n.getCurrentLocale().startsWith("zh")
        ),
      })
    } catch (e) {
      if (!denied(e)) throw new Error("pending")
      await this.notes.update(t, item.key, ({ note }) => {
        const intent = lastIntent(note)
        if (intent?.id !== id || intent.localId) throw new Error("pending")
        intent.deniedAt = Date.now()
        delete note.importScope
      })
      throw new RecordedRefusal("denied")
    }
    try {
      if (!issue.id || !matches(t, item, issue, record)) throw new Error("mismatch")
      const saved = await this.radar.ctx.issues.get(issue.id)
      if (!saved || saved.id !== issue.id || !matches(t, item, saved, record))
        throw new Error("mismatch")
      return await this.notes.update(t, item.key, ({ note }) => {
        const intent = lastIntent(note)
        if (intent?.id !== id || (intent.localId && intent.localId !== issue.id))
          throw new Error("mismatch")
        intent.localId = issue.id
        delete note.importScope
      })
    } catch {
      throw new Error("pending")
    }
  }
  confirmAbsent(t: Target, item: Candidate, id: string) {
    return exclusive(t, item, () => this.markAbsent(t, item, id))
  }
  private async markAbsent(t: Target, item: Candidate, id: string) {
    if ((await this.find(t, item)).length) throw new Error("matches")
    return this.notes.update(t, item.key, ({ note }) => {
      const current = lastIntent(note)
      if (!current || current.localId || current.id !== id) throw new Error("mismatch")
      current.abandonedAt = Date.now()
      delete note.importScope
    })
  }
  async related(t: Target, item: Candidate) {
    await this.notes.targets.verify(t)
    const { ctx } = this.radar
    const { subs } = await this.radar.visible()
    for (const sub of subs) {
      if (sub.repo?.id !== t.repoId || sub.repo.accountId !== t.accountId) continue
      const targets = await this.notes.targets.list(sub.id)
      for (const candidate of targets) {
        if (candidate.projectId === t.projectId && candidate.issueProjectId === t.issueProjectId)
          continue
        for (const local of await this.find(candidate, item)) {
          if ((await ctx.issues.listRuns(local.id, { activeOnly: true })).length) {
            await this.notes.targets.verify(candidate)
            await this.notes.targets.verify(t)
            return true
          }
        }
      }
    }
    return false
  }
}
