/**
 * Incident persistence over the plugin-private Dexie namespace.
 *
 * `ctx.dexie` namespaces every table to `sre-agent:<name>`, so the rows here
 * are unreachable from the host schema and from other plugins; the table is
 * declared in `plugin.json` under `dexie.tables` (an undeclared name is a
 * Dexie lookup error at call time, not a silent empty table).
 *
 * Local-only by design. An incident holds redacted evidence copies and a
 * timeline drafted against them; syncing that to another device would move
 * production log excerpts off the machine that was authorised to read them.
 */

import type { Collection, Table } from "dexie"
import type { PluginDexieAPI } from "@cognia/plugin-sdk"
import {
  compareIncidents,
  INCIDENT_GROUPS,
  INCIDENT_STATUS_ORDER,
  type IncidentGroup,
  type IncidentOrder,
  type SreIncident,
  type SreIncidentStatus,
} from "./model"

export const INCIDENTS_TABLE = "incidents"
export const INCIDENT_PAGE_SIZE = 20
const SESSION_ORDER = "[sessionId+status+updatedAt+id]"
const ALL_ORDER = "[status+updatedAt+id]"

export function incidentsTable(dexie: PluginDexieAPI): Table<SreIncident, string> {
  return dexie.table<SreIncident, string>(INCIDENTS_TABLE)
}

// IndexedDB omits undefined index keys. Keep global alerts under the empty
// string on disk while exposing the existing optional session id to callers.
type IncidentTable = Table<SreIncident, string>
const indexed = new WeakMap<IncidentTable, Promise<void>>()
async function indexGlobalAlerts(table: IncidentTable) {
  const [total, scoped] = await Promise.all([
    table.count(),
    table.where("sessionId").aboveOrEqual("").count(),
  ])
  if (scoped === total) return
  await table.db.transaction("rw", INCIDENTS_TABLE, async () => {
    const recorded = new Set(await table.where("sessionId").aboveOrEqual("").primaryKeys())
    const ids = (await table.toCollection().primaryKeys()).filter((id) => !recorded.has(id))
    await table.where(":id").anyOf(ids).modify({ sessionId: "" })
  })
}

function fromStored(row: SreIncident) {
  return row.sessionId === "" ? { ...row, sessionId: undefined } : row
}

/** Every incident, open work first then most recently touched. */
export async function listIncidents(dexie: PluginDexieAPI): Promise<SreIncident[]> {
  const rows = await incidentsTable(dexie).toArray()
  return rows.map(fromStored).sort(compareIncidents)
}

function prepareSessionIndex(table: IncidentTable) {
  let ready = indexed.get(table)
  if (!ready) {
    ready = indexGlobalAlerts(table).catch((error) => {
      indexed.delete(table)
      throw error
    })
    indexed.set(table, ready)
  }
  return ready
}

/** Incidents opened in one chat, including global incidents created by alerts. */
export async function listIncidentsForSession(
  dexie: PluginDexieAPI,
  sessionId: string,
  page?: { offset: number; limit: number }
): Promise<SreIncident[]> {
  if (page) return (await readIncidentPage(dexie, sessionId, page)).rows
  const table = incidentsTable(dexie)
  await prepareSessionIndex(table)
  const rows = await table.where("sessionId").anyOf(["", sessionId]).toArray()
  return rows.sort(compareIncidents).map(fromStored)
}

type PageOptions = { group?: IncidentGroup; after?: IncidentOrder; offset?: number; limit: number }
type Page = { counts: Record<IncidentGroup, number>; rows: SreIncident[]; next?: IncidentOrder }

function orderRange(
  table: Table<SreIncident, string>,
  sessionId: string | undefined,
  status: SreIncidentStatus
) {
  const index = sessionId === undefined ? ALL_ORDER : SESSION_ORDER
  const prefix = sessionId === undefined ? [status] : [sessionId, status]
  const range = (until?: string) => table.where(index).between(prefix, [...prefix, until ?? []])
  const sameTime = (time: string, after?: string) =>
    table
      .where(index)
      .between(
        after === undefined ? [...prefix, time] : [...prefix, time, after],
        [...prefix, time, []],
        false,
        false
      )
  const keys = async (
    query: Collection<SreIncident, string>,
    limit: number
  ): Promise<IncidentOrder[]> =>
    ((await query.limit(limit).keys()) as unknown as string[][]).map((key) => ({
      status,
      updatedAt: key[key.length - 2],
      id: key[key.length - 1],
    }))

  return {
    count: () => range().count(),
    async read(limit: number, after?: IncidentOrder) {
      const continued = after ? await keys(sameTime(after.updatedAt, after.id), limit) : []
      const remaining = limit - continued.length
      if (!remaining) return continued
      const older = await keys(range(after?.updatedAt).reverse(), remaining)
      // A reversed compound index also reverses id ties. Only the final
      // timestamp can be split across pages. Fetch its lowest ids first.
      if (older.length === remaining) {
        const cutoff = older[older.length - 1].updatedAt
        const start = older.findIndex((entry) => entry.updatedAt === cutoff)
        older.splice(start, remaining, ...(await keys(sameTime(cutoff), remaining - start)))
      }
      return [...continued, ...older]
    },
  }
}

export async function readIncidentPage(
  dexie: PluginDexieAPI,
  sessionId: string | undefined,
  { group, after, offset = 0, limit }: PageOptions
): Promise<Page> {
  const table = incidentsTable(dexie)
  const statuses: readonly SreIncidentStatus[] = group
    ? INCIDENT_GROUPS[group]
    : INCIDENT_STATUS_ORDER
  const totals = { investigating: 0, unconfirmed: 0, resolved: 0, dismissed: 0 }
  const page = (rows: SreIncident[], more: boolean): Page => {
    const counts = {
      investigating: totals.investigating,
      unconfirmed: totals.unconfirmed,
      closed: totals.resolved + totals.dismissed,
    }
    if (!more || !rows.length) return { counts, rows }
    const { id, updatedAt, status } = rows[rows.length - 1]
    return { counts, rows, next: { id, updatedAt, status } }
  }
  if (!table.schema?.idxByName[sessionId ? SESSION_ORDER : ALL_ORDER]) {
    const all = sessionId
      ? await listIncidentsForSession(dexie, sessionId)
      : await listIncidents(dexie)
    for (const row of all) totals[row.status]++
    const rows = all.filter(
      (row) => statuses.includes(row.status) && (!after || compareIncidents(row, after) > 0)
    )
    return page(rows.slice(offset, offset + limit), rows.length > offset + limit)
  }
  if (sessionId) await prepareSessionIndex(table)
  const scopes = sessionId ? ["", sessionId] : [undefined]
  const ranges = (status: SreIncidentStatus) =>
    scopes.map((scope) => orderRange(table, scope, status))
  return dexie.rawDb().transaction("r", INCIDENTS_TABLE, async () => {
    await Promise.all(
      INCIDENT_STATUS_ORDER.map(async (status) => {
        const n = await Promise.all(ranges(status).map((range) => range.count()))
        totals[status] = n.reduce((a, b) => a + b, 0)
      })
    )
    const ids: string[] = []
    const keyLimit = limit + 1
    for (const status of statuses) {
      if (ids.length === keyLimit) break
      if (
        after &&
        INCIDENT_STATUS_ORDER.indexOf(status) < INCIDENT_STATUS_ORDER.indexOf(after.status)
      )
        continue
      if (offset >= totals[status]) {
        offset -= totals[status]
        continue
      }
      let cursor = after?.status === status ? after : undefined
      const streams = ranges(status)
      while (ids.length < keyLimit) {
        const batch = Math.min(INCIDENT_PAGE_SIZE + 1, offset + keyLimit - ids.length)
        const pages = await Promise.all(streams.map((range) => range.read(batch, cursor)))
        const merged = pages.flat().sort(compareIncidents).slice(0, batch)
        for (const row of merged) {
          if (offset) offset--
          else ids.push(row.id)
        }
        if (merged.length < batch) break
        cursor = merged[merged.length - 1]
      }
    }
    const rows = await table.bulkGet(ids.slice(0, limit))
    return page(
      rows.map((row) => fromStored(row!)),
      ids.length > limit
    )
  })
}

export async function getIncident(
  dexie: PluginDexieAPI,
  id: string
): Promise<SreIncident | undefined> {
  const row = await incidentsTable(dexie).get(id)
  return row && fromStored(row)
}

function toStored(incident: SreIncident): SreIncident {
  return { ...incident, sessionId: incident.sessionId ?? "" }
}

export async function putIncident(dexie: PluginDexieAPI, incident: SreIncident): Promise<void> {
  await incidentsTable(dexie).put(toStored(incident))
}

// A restored verdict is rechecked in the panel before use. It may differ
// from the one on disk while the underlying investigation is unchanged.
export function sameInvestigation(left: SreIncident, right: SreIncident): boolean {
  return (
    left.updatedAt === right.updatedAt &&
    JSON.stringify({ ...left, validation: null }) === JSON.stringify({ ...right, validation: null })
  )
}

async function commitIfCurrent(
  dexie: PluginDexieAPI,
  expected: SreIncident,
  write: (table: IncidentTable) => Promise<unknown>
): Promise<boolean> {
  const table = incidentsTable(dexie)
  return dexie.rawDb().transaction("rw", INCIDENTS_TABLE, async () => {
    const current = await table.get(expected.id)
    if (!current || !sameInvestigation(fromStored(current), expected)) return false
    await write(table)
    return true
  })
}

export async function replaceIncidentIfCurrent(
  dexie: PluginDexieAPI,
  expected: SreIncident,
  next: SreIncident
): Promise<boolean> {
  if (next.id !== expected.id) return false
  return commitIfCurrent(dexie, expected, (table) => table.put(toStored(next)))
}

export function deleteIncident(dexie: PluginDexieAPI, expected: SreIncident): Promise<boolean> {
  return commitIfCurrent(dexie, expected, (table) => table.delete(expected.id))
}

export async function clearIncidents(dexie: PluginDexieAPI): Promise<void> {
  await incidentsTable(dexie).clear()
}
