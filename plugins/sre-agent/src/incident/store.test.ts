import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { PluginDexieAPI } from "@cognia/plugin-sdk"
import manifest from "../../plugin.json"
import { compareIncidents, createIncident, type SreIncident } from "./model"
import {
  clearIncidents,
  deleteIncident,
  getIncident,
  INCIDENTS_TABLE,
  listIncidents,
  listIncidentsForSession,
  putIncident,
  readIncidentPage,
  replaceIncidentIfCurrent,
} from "./store"

const NOW = "2026-08-04T12:10:00.000Z"
const WINDOW = { startTime: "2026-08-04T12:02:00.000Z", endTime: "2026-08-04T12:05:20.000Z" }

/**
 * Map-backed stand-in for one namespaced plugin table (strix-security's `db`
 * suite sets the precedent). What is under test is the ordering rule and the
 * session-scoping rule, neither of which needs a real IndexedDB.
 */
function fakeDexie() {
  const tables = new Map<string, Map<string, SreIncident>>()
  const rows = (name: string) => {
    const existing = tables.get(name)
    if (existing) return existing
    const created = new Map<string, SreIncident>()
    tables.set(name, created)
    return created
  }
  const api = {
    rawDb: () => ({
      transaction: async (_mode: string, _table: string, run: () => Promise<unknown>) => run(),
    }),
    table: (name: string) => ({
      put: async (row: SreIncident) => {
        rows(name).set(row.id, row)
      },
      get: async (id: string) => rows(name).get(id),
      delete: async (id: string) => {
        rows(name).delete(id)
      },
      clear: async () => {
        rows(name).clear()
      },
      toArray: async () => [...rows(name).values()],
      count: async () => rows(name).size,
      where: () => ({
        aboveOrEqual: () => ({ count: async () => rows(name).size }),
        anyOf: (ids: string[]) => ({
          toArray: async () => [...rows(name).values()].filter((r) => ids.includes(r.sessionId!)),
        }),
      }),
    }),
  } as unknown as PluginDexieAPI
  return { api, rows }
}

function incident(overrides: Partial<SreIncident>): SreIncident {
  return {
    ...createIncident({
      id: "inc",
      now: NOW,
      title: "t",
      environment: "prod",
      window: WINDOW,
    }),
    ...overrides,
  }
}

describe("incident store", () => {
  it("writes into the plugin-private incidents table", async () => {
    const { api, rows } = fakeDexie()
    await putIncident(api, incident({ id: "a" }))
    expect([...rows(INCIDENTS_TABLE).keys()]).toEqual(["a"])
    await expect(getIncident(api, "a")).resolves.toMatchObject({ id: "a" })
    await expect(getIncident(api, "missing")).resolves.toBeUndefined()
  })

  it("atomically accepts only one change to the same draft and cannot restore deleted incidents", async () => {
    const db = new Dexie("sre-draft-commit")
    db.version(1).stores({ incidents: "&id" })
    const api = { table: () => db.table("incidents"), rawDb: () => db } as unknown as PluginDexieAPI
    try {
      const base = incident({ validation: null })
      await putIncident(api, base)
      const first = { ...base, evidenceIds: ["log_003"] }
      const second = { ...base, evidenceIds: ["log_002"] }
      expect(
        await Promise.all([
          replaceIncidentIfCurrent(api, base, first),
          replaceIncidentIfCurrent(api, base, second),
        ])
      ).toEqual([true, false])
      expect(await getIncident(api, base.id)).toEqual(first)
      expect(await deleteIncident(api, base)).toBe(false)
      expect(await getIncident(api, base.id)).toEqual(first)
      expect(await deleteIncident(api, first)).toBe(true)
      expect(await replaceIncidentIfCurrent(api, first, second)).toBe(false)
      expect(await getIncident(api, base.id)).toBeUndefined()
    } finally {
      await db.delete()
    }
  })

  it("lists open work before closed work", async () => {
    const { api } = fakeDexie()
    await putIncident(api, incident({ id: "closed", status: "resolved", updatedAt: NOW }))
    await putIncident(api, incident({ id: "open", status: "investigating", updatedAt: NOW }))
    await expect(listIncidents(api).then((rows) => rows.map((row) => row.id))).resolves.toEqual([
      "open",
      "closed",
    ])
  })

  it("queries only indexed session and unowned rows and paginates after merging by rank, time and id", async () => {
    const db = new Dexie("sre-session-index")
    db.version(1).stores({ incidents: "&id, status, updatedAt, sessionId" })
    const table = db.table<SreIncident, string>("incidents")
    const api = { table: () => table } as unknown as PluginDexieAPI
    try {
      const rows = Array.from({ length: 250 }, (_, i) =>
        incident({
          id: `event-${String(i).padStart(3, "0")}`,
          sessionId: i % 9 === 0 ? undefined : i % 2 ? "target" : "other",
          status: (["investigating", "unconfirmed", "resolved", "dismissed"] as const)[i % 4],
          updatedAt: i % 5 ? NOW : WINDOW.endTime,
        })
      )
      await table.bulkPut(rows)
      const expected = rows
        .filter((r) => !r.sessionId || r.sessionId === "target")
        .sort(compareIncidents)
      const all = jest.spyOn(table, "toArray")
      const where = jest.spyOn(table, "where")
      expect(await listIncidentsForSession(api, "target", { offset: 7, limit: 20 })).toEqual(
        expected.slice(7, 27)
      )
      expect(await listIncidentsForSession(api, "target")).toEqual(expected)
      expect(all).not.toHaveBeenCalled()
      expect(where).toHaveBeenCalledWith("sessionId")
      expect(await table.where("sessionId").equals("").count()).toBe(
        rows.filter((r) => !r.sessionId).length
      )
      await putIncident(api, incident({ id: "from-alert" }))
      expect((await table.get("from-alert"))?.sessionId).toBe("")
      expect((await getIncident(api, "from-alert"))?.sessionId).toBeUndefined()
      expect(
        (await listIncidentsForSession(api, "target")).some((r) => r.id === "from-alert")
      ).toBe(true)
    } finally {
      await db.delete()
    }
  })

  it("scopes to one session but keeps session-less incidents visible", async () => {
    const { api } = fakeDexie()
    await putIncident(api, incident({ id: "mine", sessionId: "sess_1" }))
    await putIncident(api, incident({ id: "theirs", sessionId: "sess_2" }))
    await putIncident(api, incident({ id: "from-alert" }))

    const rows = await listIncidentsForSession(api, "sess_1")
    expect(rows.map((row) => row.id).sort()).toEqual(["from-alert", "mine"])
  })

  it("hydrates only the requested page after upgrading a large history with ties", async () => {
    const name = "sre-incident-page-reads"
    const original = new Dexie(name)
    original.version(1).stores({ incidents: "&id, status, updatedAt, sessionId" })
    const rows = Array.from({ length: 1250 }, (_, i) =>
      incident({
        id: "i" + String(i).padStart(4, "0"),
        sessionId: i % 3 === 0 ? "" : i % 3 === 1 ? "mine" : "other",
        status: (["investigating", "unconfirmed", "resolved", "dismissed"] as const)[i % 4],
        updatedAt: i % 5 === 0 ? WINDOW.endTime : NOW,
      })
    )
    await original.table("incidents").bulkPut(rows)
    original.close()
    const db = new Dexie(name)
    db.version(2).stores({ incidents: manifest.dexie.tables[0].schema })
    const table = db.table<SreIncident, string>("incidents")
    const api = { table: () => table, rawDb: () => db } as unknown as PluginDexieAPI
    try {
      const read = jest.fn((row: SreIncident) => row)
      table.hook("reading", read)
      const expected = rows.filter((r) => r.sessionId !== "other").sort(compareIncidents)
      for (const offset of [0, 7, 168, 202, 407, 620, expected.length - 5]) {
        read.mockClear()
        const page = await listIncidentsForSession(api, "mine", { offset, limit: 20 })
        expect(page.map((row) => row.id)).toEqual(
          expected.slice(offset, offset + 20).map((row) => row.id)
        )
        expect(read).toHaveBeenCalledTimes(page.length)
        expect(page.every((row) => row.sessionId === "mine" || row.sessionId === undefined)).toBe(
          true
        )
      }
      expect(await table.count()).toBe(rows.length)
    } finally {
      await db.delete()
    }
  })

  it("prepares legacy global rows once per live table when one API switches databases", async () => {
    const dbs = ["first", "second"].map((key) => {
      const db = new Dexie("sre-session-swap-" + key)
      db.version(1).stores({ incidents: manifest.dexie.tables[0].schema })
      return db
    })
    const tables = dbs.map((db) => db.table<SreIncident, string>("incidents"))
    const counts = tables.map((table) => jest.spyOn(table, "count"))
    let active = 0
    const api = {
      table: () => tables[active],
      rawDb: () => dbs[active],
    } as unknown as PluginDexieAPI
    try {
      for (const [index, table] of tables.entries()) {
        await table.bulkPut([
          incident({ id: "global-" + index }),
          incident({ id: "mine-" + index, sessionId: "mine" }),
          incident({ id: "other-" + index, sessionId: "other" }),
        ])
      }
      for (const index of [0, 1, 0]) {
        active = index
        const page = await readIncidentPage(api, "mine", { limit: 20 })
        expect(page.rows.map((row) => row.id)).toEqual(["global-" + index, "mine-" + index])
        expect(await listIncidentsForSession(api, "mine")).toEqual(page.rows)
      }
      for (const count of counts) expect(count).toHaveBeenCalledTimes(1)
    } finally {
      for (const db of dbs) await db.delete()
    }
  })

  it("finds a legacy unowned alert without scanning other incident bodies", async () => {
    const db = new Dexie("sre-legacy-alert-index")
    db.version(1).stores({ incidents: manifest.dexie.tables[0].schema })
    const table = db.table<SreIncident, string>("incidents")
    const api = { table: () => table, rawDb: () => db } as unknown as PluginDexieAPI
    const cursor = jest.spyOn(IDBObjectStore.prototype, "openCursor")
    try {
      await table.bulkPut([
        incident({ id: "legacy" }),
        ...Array.from({ length: 120 }, (_, i) =>
          incident({ id: "other-" + i, sessionId: "unrelated" })
        ),
      ])
      cursor.mockClear()
      const result = await readIncidentPage(api, "mine", { group: "investigating", limit: 20 })
      expect(result.rows.map((row) => row.id)).toEqual(["legacy"])
      expect(result.counts).toEqual({ investigating: 1, unconfirmed: 0, closed: 0 })
      expect(cursor).not.toHaveBeenCalled()
      expect((await table.get("legacy"))?.sessionId).toBe("")
      expect((await table.get("other-1"))?.sessionId).toBe("unrelated")
    } finally {
      cursor.mockRestore()
      await db.delete()
    }
  })

  it("continues a global closed group across both statuses after a newer record arrives", async () => {
    const db = new Dexie("sre-global-status-page")
    db.version(1).stores({ incidents: manifest.dexie.tables[0].schema })
    const table = db.table<SreIncident, string>("incidents")
    const api = { table: () => table, rawDb: () => db } as unknown as PluginDexieAPI
    try {
      const rows = Array.from({ length: 55 }, (_, i) =>
        incident({
          id: "row-" + String(i).padStart(2, "0"),
          sessionId: i % 2 ? "mine" : "other",
          status: i < 27 ? "resolved" : "dismissed",
        })
      )
      await table.bulkPut(rows)
      const read = jest.fn((row: SreIncident) => row)
      table.hook("reading", read)
      const first = await readIncidentPage(api, undefined, { group: "closed", limit: 20 })
      await putIncident(
        api,
        incident({ id: "latest", status: "resolved", updatedAt: "2026-08-04T12:11:00.000Z" })
      )
      const second = await readIncidentPage(api, undefined, {
        group: "closed",
        limit: 20,
        after: first.rows[19],
      })
      const last = await readIncidentPage(api, undefined, {
        group: "closed",
        limit: 20,
        after: second.rows[19],
      })
      expect([...first.rows, ...second.rows, ...last.rows]).toEqual(rows)
      expect(last.counts.closed).toBe(56)
      expect(read).toHaveBeenCalledTimes(55)
    } finally {
      await db.delete()
    }
  })

  it("deletes one incident and clears the table", async () => {
    const { api, rows } = fakeDexie()
    await putIncident(api, incident({ id: "a" }))
    await putIncident(api, incident({ id: "b" }))
    expect(await deleteIncident(api, incident({ id: "a" }))).toBe(true)
    expect([...rows(INCIDENTS_TABLE).keys()]).toEqual(["b"])
    await clearIncidents(api)
    expect(rows(INCIDENTS_TABLE).size).toBe(0)
  })
})
