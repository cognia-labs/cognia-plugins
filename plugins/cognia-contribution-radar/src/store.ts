import type { PluginContext, PluginDexieAPI } from "@cognia/plugin-sdk"
import metadata from "../plugin.json"
import { isRepositoryName } from "@cognia/github-bot-kit"
import type { Candidate, Repository, Snapshot, Coverage } from "./github"

export type Failure = "access" | "repository" | "offline" | "rate" | "interrupted" | "invalid"
export type Subscription = {
  id: string
  name: string
  revision?: string
  scope?: string
  projectId?: string
  poll: boolean
  needsManualCheck?: boolean
  repo?: Repository
  lastSuccess?: number
  checkedAt?: number
  scanId?: string
  lastAttempt?: number
  error?: Failure
  retryAt?: number
  scan?: { id: string; started: number }
  pagesComplete?: boolean
  coverage?: Coverage
}
export type Feed = Subscription & { items: Candidate[] }
export type Row = Candidate & { installationId: string }
export const FRESH_MS = 15 * 60_000
export const SCAN_MS = 10 * 60_000
export function pollingBlocked(sub: Subscription) {
  return sub.error === "access" || sub.needsManualCheck
}
export function fresh(sub: Subscription, now = Date.now()) {
  return Boolean(
    sub.repo &&
    sub.checkedAt &&
    sub.pagesComplete &&
    !sub.error &&
    !sub.scan &&
    now >= sub.checkedAt &&
    now - sub.checkedAt < FRESH_MS
  )
}

export function sameIdentity(a: Repository | undefined, b: Repository) {
  return a?.id === b.id && a.accountId === b.accountId
}
function excluded(item: Candidate, reader: string) {
  return (
    item.state === "closed" ||
    item.assignees.some((a) => a.id !== reader) ||
    item.evidence.competing.length > 0
  )
}

type Installation = Awaited<ReturnType<PluginContext["bots"]["getInstallation"]>>
type Access = Pick<Installation, "id" | "definitionId" | "config" | "scope" | "status"> & {
  credentialSlots: { id: string; bound: boolean; usable: boolean; revision?: string }[]
}
type Binding = Pick<Subscription, "id" | "name" | "projectId"> & { revision: string; scope: string }

function accessAPI(bots: PluginContext["bots"]) {
  if (
    "listInstallations" in bots &&
    typeof bots.listInstallations === "function" &&
    "onInstallationsChange" in bots &&
    typeof bots.onInstallationsChange === "function"
  )
    return {
      list: bots.listInstallations.bind(bots),
      watch: bots.onInstallationsChange.bind(bots),
    }
}

export function scopeKey({ kind, workspaceId, projectId }: Installation["scope"]) {
  return JSON.stringify([kind, workspaceId, projectId])
}

function binding(row: Access | undefined): Binding | undefined {
  if (!row || row.definitionId !== metadata.id + ":radar" || row.status !== "enabled") return
  const slot = row.credentialSlots.find((c) => c.id === "github")
  const name = row.config.repository
  if (!slot?.bound || !slot.usable || !slot.revision || !isRepositoryName(name)) return
  return {
    id: row.id,
    name: name.toLowerCase(),
    scope: scopeKey(row.scope),
    projectId: row.scope.workspaceId ?? row.scope.projectId,
    revision: slot.revision,
  }
}

export function permitted(sub: Pick<Subscription, keyof Binding>, current?: Binding) {
  return (
    !!current &&
    sub.id === current.id &&
    sub.name === current.name &&
    sub.scope === current.scope &&
    sub.revision === current.revision &&
    sub.projectId === current.projectId
  )
}

function hidden({ id, projectId, poll }: Subscription): Subscription {
  return { id, name: "", projectId, poll, error: "access" }
}

export class Radar {
  readonly db: PluginDexieAPI
  readonly signal = new AbortController()
  constructor(readonly ctx: PluginContext) {
    if (!ctx.dexie) throw new Error("storage")
    this.db = ctx.dexie
  }
  get subs() {
    return this.db.table<Subscription, string>("repositories")
  }
  get rows() {
    return this.db.table<Row, [string, string]>("candidates")
  }
  private readers = new Map<Binding, AbortController>()
  private listening = true
  get supportsAccess() {
    return !!accessAPI(this.ctx.bots)
  }
  watch() {
    const bots = accessAPI(this.ctx.bots)
    if (!bots) return
    try {
      const dispose = bots.watch((rows: Access[]) => this.reconcile(rows))
      this.signal.signal.addEventListener("abort", dispose, { once: true })
    } catch {
      this.listening = false
    }
  }
  private async installations(): Promise<Access[]> {
    const bots = accessAPI(this.ctx.bots)
    if (!bots || !this.listening) throw new Error("access")
    return bots.list()
  }
  async access(id: string) {
    return binding((await this.installations()).find((row) => row.id === id))
  }
  async checked(id: string) {
    const [sub, current] = await Promise.all([this.subs.get(id), this.access(id)])
    return sub && !permitted(sub, current) ? hidden(sub) : sub
  }
  private reconcile(rows: Access[]) {
    const byId = new Map(rows.map((row) => [row.id, binding(row)]))
    for (const [info, reader] of this.readers) {
      if (!permitted(info, byId.get(info.id))) reader.abort()
    }
    return this.atomic(async () => {
      for (const sub of await this.subs.toArray()) {
        if (this.signal.signal.aborted) return
        if (permitted(sub, byId.get(sub.id))) continue
        await this.clear(sub.id)
        if (!byId.has(sub.id)) await this.subs.delete(sub.id)
        else await this.subs.put(hidden(sub))
      }
    })
  }
  async read<T>(info: Binding, action: (signal: AbortSignal) => Promise<T>) {
    const reader = new AbortController()
    this.readers.set(info, reader)
    try {
      return await action(reader.signal)
    } finally {
      this.readers.delete(info)
    }
  }
  async feed(id: string): Promise<Feed> {
    const sub = await this.checked(id)
    if (!sub) return { id, name: "", poll: false, items: [] }
    if (!sub.repo) return { ...sub, items: [] }
    const items = await this.rows.where("installationId").equals(id).toArray()
    return { ...sub, items }
  }
  async visible() {
    const [subs, projects, rows] = await Promise.all([
      this.subs.toArray(),
      this.ctx.project.listProjects(),
      this.installations(),
    ])
    return {
      projects,
      subs: subs
        .filter((s) => !s.projectId || projects.some((p) => p.id === s.projectId))
        .map((s) => (permitted(s, binding(rows.find((r) => r.id === s.id))) ? s : hidden(s))),
    }
  }
  private atomic<T>(fn: () => Promise<T>) {
    return this.db.rawDb().transaction("rw", [this.subs, this.rows], fn)
  }
  private clear(id: string) {
    return this.rows.where("installationId").equals(id).delete()
  }
  invalidate(id: string, remove = false) {
    return this.atomic(async () => {
      await this.clear(id)
      if (remove) await this.subs.delete(id)
      else {
        const sub = await this.subs.get(id)
        if (sub) await this.subs.put(hidden(sub))
      }
    })
  }
  begin(info: Binding & { poll: boolean }, automatic: boolean) {
    return this.atomic(async () => {
      const existing = await this.subs.get(info.id)
      const now = Date.now()
      const same = existing && permitted(existing, info)
      const needsManualCheck = existing && pollingBlocked(existing)
      if (automatic && needsManualCheck) return "access" as const
      if (
        same &&
        existing.scan &&
        now - existing.scan.started < SCAN_MS &&
        now >= existing.scan.started
      )
        return
      if (same && existing.retryAt && now < existing.retryAt) return
      if (!same) await this.clear(info.id)
      const scan = { id: crypto.randomUUID(), started: now }
      await this.subs.put({
        ...(same ? existing : {}),
        ...info,
        needsManualCheck,
        scan,
        lastAttempt: now,
        retryAt: undefined,
      })
      return scan
    })
  }
  identity(id: string, token: string, repo: Repository) {
    return this.atomic(async () => {
      const sub = await this.subs.get(id)
      if (!sub || sub.scan?.id !== token) throw new Error("superseded")
      if (!sameIdentity(sub.repo, repo)) {
        await this.clear(id)
        await this.subs.update(id, {
          repo: undefined,
          lastSuccess: undefined,
          checkedAt: undefined,
        })
        return { numbers: [] }
      }
      const rows = await this.rows.where("installationId").equals(id).toArray()
      return {
        numbers: rows.map((row) => row.number),
        guide: sub.repo?.base === repo.base ? sub.repo.guide : undefined,
        evidence: new Map(rows.map((row) => [row.id, row.evidence])),
      }
    })
  }
  finish(id: string, token: string, outcome: Snapshot | { error: Failure; retryAt?: number }) {
    return this.atomic(async () => {
      const sub = await this.subs.get(id)
      if (!sub || sub.scan?.id !== token) return false
      if ("error" in outcome) {
        const purge = ["access", "repository", "invalid"].includes(outcome.error)
        if (purge) await this.clear(id)
        await this.subs.put({
          ...sub,
          ...outcome,
          scan: undefined,
          ...(purge ? { repo: undefined, lastSuccess: undefined, checkedAt: undefined } : {}),
        })
        return true
      }
      const { repo, items, pagesComplete, coverage } = outcome
      const previous = await this.rows.where("installationId").equals(id).toArray()
      const prior = new Map(previous.map((c) => [c.key, c]))
      const next = items.map((item) => {
        const old = prior.get(item.key)
        if (old && Date.parse(old.updated) > Date.parse(item.updated)) {
          return { ...old, evidence: { ...old.evidence, complete: false } }
        }
        const same = old && excluded(old, repo.accountId) === excluded(item, repo.accountId)
        return { ...item, installationId: id, eligibilityId: same ? old.eligibilityId : token }
      })
      await this.clear(id)
      await this.rows.bulkPut(next)
      await this.subs.put({
        ...sub,
        scan: undefined,
        needsManualCheck: undefined,
        repo,
        coverage,
        scanId: token,
        checkedAt: sub.scan.started,
        lastSuccess: pagesComplete ? Date.now() : sub.lastSuccess,
        pagesComplete,
        error: pagesComplete ? undefined : "interrupted",
        retryAt: undefined,
      })
      return true
    })
  }
}
