/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import "fake-indexeddb/auto"
import Dexie from "dexie"
import manifest from "../../plugin.json"

let bridge: {
  runtime: unknown
  dexie: unknown
  contextPanels: { setBadge: jest.Mock }
  confirm: jest.Mock
} | null = null
const activityListeners = new Set<(latest: unknown[]) => void>()
let activity: unknown[] = []

jest.mock("../panel-runtime", () => ({
  peekSrePanelRuntime: () => bridge,
  selectSreIncident: () => () => undefined,
  recentSreToolActivity: () => activity,
  subscribeSreToolActivity: (listener: (latest: unknown[]) => void) => {
    activityListeners.add(listener)
    return () => activityListeners.delete(listener)
  },
}))

import type { ContextPanelRenderProps } from "@cognia/plugin-sdk"
import type { SreIncident } from "../incident/model"
import { activityForIncident, IncidentPanel, unpinnedAgentEvidence } from "./incident-panel"
import { createIncident } from "../incident/model"
import { registerSreBundle, unregisterSreBundle } from "../i18n.test-helpers"

beforeEach(() => registerSreBundle())
afterEach(() => unregisterSreBundle())

const WINDOW = { startTime: "2026-08-04T12:02:00.000Z", endTime: "2026-08-04T12:05:20.000Z" }

const RESOURCE = {
  kind: "session" as const,
  sessionId: "sess_1",
  capabilities: [],
} as unknown as ContextPanelRenderProps["resource"]

function stubRuntime(overrides: Record<string, unknown> = {}) {
  return {
    provider: () => ({
      id: "qwen-timeout-fallback",
      kind: "fixture",
      demo: true,
      coverage: WINDOW,
    }),
    histogram: async () => [],
    patterns: async () => [],
    sources: async () => [],
    queryLogs: async ({ ids }: { ids?: string[] }) => ({
      ok: true,
      records: [],
      evidenceIds: ids ?? [],
      provider: "qwen-timeout-fallback",
      dataSource: "demo-corpus",
    }),
    resolveEvidenceIds: (ids: string[]) => ids,
    restoreEvidence: async ({ ids }: { ids: string[] }) => ids,
    validateTimeline: async () => ({ ok: true, issues: [], evidenceCount: 1 }),
    ...overrides,
  }
}

function fakeDexie(rows: SreIncident[] = []) {
  const store = new Map(rows.map((row) => [row.id, row]))
  return {
    rawDb: () => ({
      transaction: async (_mode: string, _table: string, run: () => Promise<unknown>) => run(),
    }),
    table: () => ({
      toArray: async () => [...store.values()],
      count: async () => store.size,
      where: () => ({
        aboveOrEqual: () => ({ count: async () => store.size }),
        anyOf: (ids: string[]) => ({
          toArray: async () => [...store.values()].filter((r) => ids.includes(r.sessionId!)),
        }),
      }),
      put: async (row: SreIncident) => {
        store.set(row.id, row)
      },
      get: async (id: string) => store.get(id),
      delete: async (id: string) => {
        store.delete(id)
      },
      clear: async () => store.clear(),
    }),
    store,
  }
}

function incident(overrides: Partial<SreIncident> = {}): SreIncident {
  return {
    ...createIncident({
      id: "inc_1",
      now: "2026-08-04T12:10:00.000Z",
      title: "gateway upstream timeout",
      environment: "prod",
      window: WINDOW,
      sessionId: "sess_1",
    }),
    ...overrides,
  }
}

function makeBridge(
  overrides: { runtime?: unknown; dexie?: unknown; confirm?: jest.Mock } = {}
): NonNullable<typeof bridge> {
  return {
    runtime: overrides.runtime ?? stubRuntime(),
    dexie: "dexie" in overrides ? overrides.dexie : fakeDexie(),
    contextPanels: { setBadge: jest.fn() },
    confirm: overrides.confirm ?? jest.fn(async () => true),
  }
}

function renderPanel(active = true) {
  return render(<IncidentPanel workbenchInstanceId="wb" resource={RESOURCE} active={active} />)
}

beforeEach(() => {
  bridge = null
  activity = []
  activityListeners.clear()
})

describe("activityForIncident / unpinnedAgentEvidence", () => {
  const opened = incident({ createdAt: "2026-08-04T12:10:00.000Z", evidenceIds: ["log_001"] })

  it("never offers activity bound to another conversation or another incident", () => {
    const row = {
      tool: "sre_query_logs",
      sessionId: "sess_1",
      evidenceIds: ["log_004"],
      at: "2026-08-04T12:11:00.000Z",
    }
    const entries = [
      { ...row, sessionId: "sess_2" },
      { ...row, incidentId: "other" },
      { ...row, incidentId: opened.id },
    ]
    expect(activityForIncident(entries, opened)).toEqual([entries[2]])
  })
  it("ignores activity that predates the incident", () => {
    const rows = [
      { tool: "sre_query_logs", evidenceIds: ["log_000"], at: "2026-08-04T12:09:00.000Z" },
      { tool: "sre_query_logs", evidenceIds: ["log_002"], at: "2026-08-04T12:11:00.000Z" },
    ]
    expect(activityForIncident(rows, opened)).toHaveLength(1)
    expect(unpinnedAgentEvidence(rows, opened)).toEqual(["log_002"])
  })

  it("dedupes and drops what is already pinned", () => {
    const rows = [
      {
        tool: "sre_query_logs",
        evidenceIds: ["log_001", "log_002"],
        at: "2026-08-04T12:11:00.000Z",
      },
      { tool: "sre_query_trace", evidenceIds: ["log_002"], at: "2026-08-04T12:12:00.000Z" },
    ]
    expect(unpinnedAgentEvidence(rows, opened)).toEqual(["log_002"])
  })
})

describe("IncidentPanel", () => {
  it("says the runtime is missing instead of rendering an empty investigation", () => {
    bridge = null
    renderPanel()
    expect(screen.getByTestId("sre-unavailable")).toBeInTheDocument()
  })

  it("warns that nothing will be saved when the shell gave it no storage", async () => {
    bridge = makeBridge({ dexie: null })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-panel")).toBeInTheDocument())
    expect(screen.getByText(/Incidents cannot be saved in this shell/)).toBeInTheDocument()
  })

  it("labels every view as the demo corpus while the demo backend answers", async () => {
    bridge = makeBridge({ dexie: fakeDexie([incident()]) })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    expect(screen.getByTestId("sre-demo-notice")).toHaveTextContent("Demo corpus")
    expect(screen.getByTestId("sre-demo-notice")).toHaveTextContent("not from your systems")
    await userEvent.click(screen.getByTestId("sre-incident-row"))
    expect(screen.getByTestId("sre-demo-notice")).toBeInTheDocument()
  })

  it("drops the demo label once a live backend answers", async () => {
    bridge = makeBridge({
      runtime: stubRuntime({
        provider: () => ({ id: "live", kind: "remote", demo: false, coverage: null }),
      }),
    })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-panel")).toBeInTheDocument())
    expect(screen.queryByTestId("sre-demo-notice")).not.toBeInTheDocument()
  })

  it("reports a failed load with a retry instead of an empty list", async () => {
    let fail = true
    const dexie = fakeDexie([incident()])
    const table = dexie.table()
    bridge = makeBridge({
      dexie: {
        table: () => ({
          ...table,
          count: async () => {
            if (fail) throw new Error("quota")
            return table.count()
          },
        }),
      },
    })
    renderPanel()
    await waitFor(() =>
      expect(screen.getByTestId("sre-load-error")).toHaveTextContent(
        "Incidents could not be loaded: quota"
      )
    )
    fail = false
    await userEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    expect(screen.queryByTestId("sre-load-error")).not.toBeInTheDocument()
  })

  it("lists stored incidents and opens the one that was clicked", async () => {
    bridge = makeBridge({ dexie: fakeDexie([incident()]) })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())

    await userEvent.click(screen.getByTestId("sre-incident-row"))
    expect(screen.getByTestId("sre-phase-strip")).toBeInTheDocument()
    expect(screen.getByTestId("sre-timeline")).toBeInTheDocument()
    // The full incident is readable, not just a truncated header.
    expect(screen.getByTestId("sre-incident-title")).toHaveTextContent("gateway upstream timeout")
    expect(screen.getByTestId("sre-incident-details")).toHaveTextContent("prod")
    expect(screen.getByTestId("sre-incident-details")).toHaveTextContent(WINDOW.startTime)
  })

  it("pushes the open-incident count onto its own rail button", async () => {
    bridge = makeBridge({
      dexie: fakeDexie([incident(), incident({ id: "inc_2", status: "resolved" })]),
    })
    renderPanel()
    await waitFor(() => expect(bridge?.contextPanels.setBadge).toHaveBeenCalledWith("incidents", 1))
  })

  it("reads only the next visible page, keeps exact totals and opens a second-page incident", async () => {
    const db = new Dexie("sre-panel-page")
    db.version(1).stores({ incidents: manifest.dexie.tables[0].schema })
    const table = db.table<SreIncident, string>("incidents")
    const rows = Array.from({ length: 105 }, (_, i) =>
      incident({
        id: "row-" + String(i).padStart(3, "0"),
        title: "ticket " + i,
        sessionId: i >= 85 ? "elsewhere" : i % 2 ? "" : "sess_1",
        status:
          i < 55 ? "investigating" : i < 65 ? "unconfirmed" : i < 75 ? "resolved" : "dismissed",
      })
    )
    try {
      await table.bulkPut(rows)
      const read = jest.fn((row: SreIncident) => row)
      table.hook("reading", read)
      bridge = makeBridge({ dexie: { table: () => table, rawDb: () => db } })
      const view = renderPanel()
      await screen.findByRole("button", { name: "Open 55" })
      expect(screen.getAllByTestId("sre-incident-row")).toHaveLength(20)
      expect(read).toHaveBeenCalledTimes(20)
      expect(bridge.contextPanels.setBadge).toHaveBeenLastCalledWith("incidents", 55)
      await userEvent.click(screen.getByRole("button", { name: "Show more incidents" }))
      await screen.findByText("ticket 39")
      expect(read).toHaveBeenCalledTimes(40)
      await userEvent.click(screen.getByText("ticket 34"))
      expect(screen.getByTestId("sre-incident-title")).toHaveTextContent("ticket 34")
      await userEvent.click(screen.getByRole("button", { name: "All incidents" }))
      await table.put(
        incident({
          id: "earlier",
          title: "new ahead of cursor",
          updatedAt: "2026-08-04T12:11:00.000Z",
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "Show more incidents" }))
      await screen.findByText("ticket 54")
      expect(screen.queryByRole("button", { name: "Show more incidents" })).toBeNull()
      expect(screen.getByRole("button", { name: "Open 56" })).toBeInTheDocument()
      expect(read).toHaveBeenCalledTimes(55)
      await userEvent.click(await screen.findByRole("button", { name: "Closed 20" }))
      await screen.findByText("ticket 84")
      expect(screen.queryByText("ticket 34")).toBeNull()
      expect(screen.getByRole("button", { name: "Needs confirmation 10" })).toBeInTheDocument()
      expect(
        screen.getAllByTestId("sre-incident-row").map((row) => row.textContent?.split("prod")[0])
      ).toEqual(Array.from({ length: 20 }, (_, i) => "ticket " + (i + 65)))
      view.unmount()
    } finally {
      await db.delete()
    }
  })

  it("opens an incident from what the person describes and persists it", async () => {
    const dexie = fakeDexie()
    bridge = makeBridge({ dexie })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-create-incident")).toBeInTheDocument())

    await userEvent.click(screen.getByTestId("sre-create-incident"))
    // An empty description is refused, not saved under a placeholder title.
    await userEvent.click(screen.getByTestId("sre-create-submit"))
    expect(screen.getByRole("alert")).toHaveTextContent("Describe the incident first.")
    expect(dexie.store.size).toBe(0)

    await userEvent.type(screen.getByTestId("sre-create-title"), "checkout p99 above 2s")
    await userEvent.clear(screen.getByTestId("sre-create-environment"))
    await userEvent.type(screen.getByTestId("sre-create-environment"), "staging")
    await userEvent.click(screen.getByTestId("sre-create-submit"))
    await waitFor(() => expect(screen.getByTestId("sre-phase-strip")).toBeInTheDocument())
    expect([...dexie.store.values()][0]).toMatchObject({
      sessionId: "sess_1",
      title: "checkout p99 above 2s",
      environment: "staging",
      window: WINDOW,
    })
    expect([...dexie.store.values()][0].demo).toBeUndefined()
  })

  it("opens the demo incident tagged as demo, never as a real page", async () => {
    const dexie = fakeDexie()
    bridge = makeBridge({ dexie })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-create-from-alert"))
    await waitFor(() => expect(screen.getByTestId("sre-phase-strip")).toBeInTheDocument())
    const [stored] = [...dexie.store.values()]
    expect(stored).toMatchObject({ demo: true, status: "unconfirmed" })
    expect(screen.getByTestId("sre-incident-details")).toHaveTextContent(
      "gateway provider timeout and fallback increased"
    )
  })

  it("keeps 'New incident' reachable when incidents already exist", async () => {
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ dexie })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-new-incident"))
    expect(screen.getByTestId("sre-create-form")).toBeInTheDocument()
    await userEvent.type(screen.getByTestId("sre-create-title"), "second one")
    await userEvent.click(screen.getByTestId("sre-create-submit"))
    await waitFor(() => expect(dexie.store.size).toBe(2))
  })

  it.each(["dismiss", "delete"])("does not let a late log pin undo %s", async (action) => {
    let release!: (value: { evidenceIds: string[] }) => void
    const queryLogs = jest.fn(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    activity = [
      {
        tool: "sre_query_logs",
        evidenceIds: ["log_003"],
        sessionId: "sess_1",
        incidentId: "inc_1",
        at: "2026-08-04T12:20:00.000Z",
      },
    ]
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ runtime: stubRuntime({ queryLogs }), dexie })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-pin-agent-evidence"))
    await waitFor(() => expect(queryLogs).toHaveBeenCalled())
    await userEvent.click(screen.getByTestId(`sre-${action}`))
    const expected = action === "delete" ? undefined : "dismissed"
    await waitFor(() => expect(dexie.store.get("inc_1")?.status).toBe(expected))
    await act(async () => release({ evidenceIds: ["log_003"] }))
    expect(dexie.store.get("inc_1")?.status).toBe(expected)
    expect(screen.queryByTestId("sre-dismiss")).not.toBeInTheDocument()
  })

  it.each(["dismiss", "delete", "draft"])(
    "does not store a manual validation after a concurrent %s",
    async (action) => {
      let release!: (value: { ok: boolean; issues: unknown[]; evidenceCount: number }) => void
      const validateTimeline = jest.fn(
        () =>
          new Promise((resolve) => {
            release = resolve
          })
      )
      const original = incident({
        evidenceIds: ["log_004"],
        timeline: [
          {
            time: "12:02:54",
            component: "gateway",
            event: "fallback",
            signals: [],
            flags: [],
            confidence: 0.8,
            sources: ["logs"],
            evidenceIds: ["log_004"],
          },
        ],
      })
      const dexie = fakeDexie([original])
      bridge = makeBridge({ runtime: stubRuntime({ validateTimeline }), dexie })
      renderPanel()
      await userEvent.click(await screen.findByTestId("sre-incident-row"))
      await userEvent.click(screen.getByTestId("sre-timeline-validate"))
      await waitFor(() => expect(validateTimeline).toHaveBeenCalled())
      if (action === "draft") dexie.store.set("inc_1", { ...original, timeline: [] })
      else await userEvent.click(screen.getByTestId(`sre-${action}`))
      const prior = dexie.store.get("inc_1")
      await act(async () => release({ ok: true, issues: [], evidenceCount: 1 }))
      expect(dexie.store.get("inc_1")).toEqual(prior)
    }
  )

  it("fetches evidence before pinning it, so the validator can resolve the ids", async () => {
    const queryLogs = jest.fn(async ({ ids }: { ids?: string[] }) => ({
      ok: true,
      records: [],
      evidenceIds: (ids ?? []).filter((id) => id !== "log_gone"),
      provider: "qwen-timeout-fallback",
    }))
    activity = [
      {
        tool: "sre_query_logs",
        evidenceIds: ["log_003", "log_gone"],
        at: "2026-08-04T12:20:00.000Z",
      },
    ]
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ runtime: stubRuntime({ queryLogs }), dexie })
    renderPanel()

    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-pin-agent-evidence"))

    await waitFor(() =>
      expect(queryLogs).toHaveBeenCalledWith(
        expect.objectContaining({ ids: ["log_003", "log_gone"] })
      )
    )
    // Only what the backend actually returned is pinned.
    await waitFor(() => expect(dexie.store.get("inc_1")?.evidenceIds).toEqual(["log_003"]))
  })

  it("pins trace and metric evidence already fetched by the agent", async () => {
    const queryLogs = jest.fn(async () => ({
      ok: true,
      records: [],
      evidenceIds: [],
      provider: "qwen-timeout-fallback",
    }))
    const resolveEvidenceIds = jest.fn((ids: string[]) => ids)
    activity = [
      {
        tool: "sre_query_trace",
        evidenceIds: ["span_002"],
        at: "2026-08-04T12:20:00.000Z",
      },
      {
        tool: "sre_query_metrics",
        evidenceIds: ["metric_001"],
        at: "2026-08-04T12:21:00.000Z",
      },
    ]
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ runtime: stubRuntime({ queryLogs, resolveEvidenceIds }), dexie })
    renderPanel()

    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-pin-agent-evidence"))

    await waitFor(() =>
      expect(dexie.store.get("inc_1")?.evidenceIds).toEqual(["span_002", "metric_001"])
    )
    expect(resolveEvidenceIds).toHaveBeenCalledWith(["span_002", "metric_001"])
    expect(queryLogs).not.toHaveBeenCalled()
  })

  it("lets the user apply the latest timeline drafted and validated by the agent", async () => {
    activity = [
      {
        tool: "sre_validate_timeline",
        evidenceIds: [],
        at: "2026-08-04T12:20:00.000Z",
        timelineDraft: {
          rows: [
            {
              time: "12:02:54.312",
              component: "gateway",
              event: "fallback",
              signals: ["fallback"],
              evidenceIds: ["log_004"],
              sources: ["logs"],
              confidence: 0.93,
              flags: ["fallback"],
            },
          ],
        },
        validation: { ok: true, issues: [], evidenceCount: 1 },
      },
    ]
    const dexie = fakeDexie([incident({ evidenceIds: ["log_004"] })])
    bridge = makeBridge({ dexie })
    renderPanel()

    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-apply-agent-timeline"))

    await waitFor(() => expect(dexie.store.get("inc_1")?.timeline).toHaveLength(1))
    expect(dexie.store.get("inc_1")?.validation?.ok).toBe(true)
  })

  it("rechecks an explicitly adopted draft against the incident's pins", async () => {
    const draft = {
      rows: [
        {
          time: "12:02:54",
          component: "gateway",
          event: "fallback",
          signals: [],
          flags: [],
          confidence: 0.8,
          sources: ["logs"],
          evidenceIds: ["log_004"],
        },
      ],
    }
    activity = [
      {
        tool: "sre_validate_timeline",
        at: "2026-08-04T12:20:00.000Z",
        evidenceIds: [],
        timelineDraft: draft,
        validation: { ok: true, issues: [], evidenceCount: 1 },
      },
    ]
    const dexie = fakeDexie([incident()])
    const validateTimeline = jest.fn(async () => ({
      ok: false,
      issues: [{ code: "row.evidence_unknown", evidenceId: "log_004", message: "missing" }],
      evidenceCount: 0,
    }))
    bridge = makeBridge({ dexie, runtime: stubRuntime({ validateTimeline }) })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-apply-agent-timeline"))
    await waitFor(() => expect(dexie.store.get("inc_1")?.validation?.ok).toBe(false))
    expect(validateTimeline).toHaveBeenCalledWith(expect.objectContaining(draft), [])
  })

  it("restores persisted evidence before enabling a conclusion and rejects unavailable references", async () => {
    const timeline = [
      {
        time: "12:02:54",
        component: "gateway",
        event: "fallback",
        signals: [],
        flags: [],
        confidence: 0.8,
        sources: ["logs" as const],
        evidenceIds: ["log_004"],
      },
    ]
    const dexie = fakeDexie([
      incident({
        timeline,
        evidenceIds: ["log_004"],
        validation: { ok: true, issues: [], evidenceCount: 1 },
      }),
    ])
    const restoreEvidence = jest.fn(async () => [])
    const validateTimeline = jest.fn(async () => ({
      ok: false,
      issues: [{ code: "row.evidence_unknown", evidenceId: "log_004", message: "missing" }],
      evidenceCount: 0,
    }))
    bridge = makeBridge({ dexie, runtime: stubRuntime({ restoreEvidence, validateTimeline }) })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    expect(restoreEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ ids: ["log_004"], ...WINDOW })
    )
    expect(validateTimeline).toHaveBeenCalledWith(expect.objectContaining({ rows: timeline }), [])
    expect(screen.getByTestId("sre-conclude")).toBeDisabled()
  })

  it("reports agent activity honestly when there has been none", async () => {
    bridge = makeBridge({ dexie: fakeDexie([incident()]) })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("sre-incident-row"))

    expect(screen.getByTestId("sre-agent-activity")).toHaveTextContent("No agent activity yet")
    expect(screen.queryByTestId("sre-pin-agent-evidence")).not.toBeInTheDocument()
  })

  it("does not recreate an incident deleted by a second panel", async () => {
    const db = new Dexie("sre-panels-conflict")
    db.version(1).stores({ incidents: manifest.dexie.tables[0].schema })
    const table = db.table<SreIncident, string>("incidents")
    try {
      await table.put(incident())
      bridge = makeBridge({ dexie: { table: () => table, rawDb: () => db } })
      const first = renderPanel()
      const second = render(<IncidentPanel workbenchInstanceId="peer" resource={RESOURCE} active />)
      const left = within(first.container)
      const right = within(second.container)
      await userEvent.click(await left.findByText("gateway upstream timeout"))
      await userEvent.click(await right.findByText("gateway upstream timeout"))
      await userEvent.click(left.getByRole("button", { name: "Delete incident" }))
      await waitFor(async () => expect(await table.get("inc_1")).toBeUndefined())
      await userEvent.click(right.getByRole("button", { name: "Dismiss" }))
      await act(async () => Promise.resolve())
      expect(await table.get("inc_1")).toBeUndefined()
      expect(await right.findByRole("alert")).toHaveTextContent("changed or deleted")
      await waitFor(() => expect(right.queryByText("gateway upstream timeout")).toBeNull())
      first.unmount()
      second.unmount()
    } finally {
      await db.delete()
    }
  })

  it.each([
    ["Dismiss", "investigating", null],
    ["Investigate", "unconfirmed", "Needs confirmation 1"],
    ["Reopen", "dismissed", "Closed 1"],
    ["Accept conclusion", "investigating", null],
  ] as const)(
    "preserves a peer's same-timestamp edit when choosing %s",
    async (action, status, filter) => {
      const before = incident({
        status,
        ...(action === "Accept conclusion"
          ? {
              timeline: [
                {
                  time: "12:02:54",
                  component: "gateway",
                  event: "fallback",
                  signals: [],
                  flags: [],
                  confidence: 0.8,
                  sources: ["logs" as const],
                  evidenceIds: ["log_004"],
                },
              ],
              evidenceIds: ["log_004"],
              validation: { ok: true, issues: [], evidenceCount: 1 },
            }
          : {}),
      })
      const dexie = fakeDexie([before])
      bridge = makeBridge({ dexie })
      renderPanel()
      if (filter) await userEvent.click(await screen.findByRole("button", { name: filter }))
      await userEvent.click(await screen.findByText(before.title))
      const button = await screen.findByRole("button", { name: action })
      await waitFor(() => expect(button).toBeEnabled())
      const peer = { ...before, title: "updated by another panel" }
      dexie.store.set(before.id, peer)
      await userEvent.click(button)
      expect(dexie.store.get(before.id)).toEqual(peer)
      expect(await screen.findByText(peer.title)).toBeInTheDocument()
      expect(screen.getByRole("alert")).toHaveTextContent("changed or deleted")
    }
  )

  it("does not delete evidence added while the confirmation was open", async () => {
    const before = incident()
    const dexie = fakeDexie([before])
    let release!: (confirmed: boolean) => void
    const confirm = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        })
    )
    bridge = makeBridge({ dexie, confirm })
    renderPanel()
    await userEvent.click(await screen.findByText(before.title))
    await userEvent.click(screen.getByRole("button", { name: "Delete incident" }))
    expect(confirm).toHaveBeenCalledTimes(1)
    const updated = { ...before, evidenceIds: ["log_001"] }
    dexie.store.set(before.id, updated)
    await act(async () => release(true))
    expect(dexie.store.get(before.id)).toEqual(updated)
    expect(await screen.findByRole("alert")).toHaveTextContent("changed or deleted")
  })

  it("offers dismiss on an open incident and reopen once it is closed", async () => {
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ dexie })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("sre-incident-row"))

    await userEvent.click(screen.getByTestId("sre-dismiss"))
    await waitFor(() => expect(screen.getByTestId("sre-reopen")).toBeInTheDocument())
    expect(dexie.store.get("inc_1")?.status).toBe("dismissed")
  })

  it("deletes an incident only after a destructive confirmation", async () => {
    const dexie = fakeDexie([incident()])
    const confirm = jest.fn(async () => true)
    bridge = makeBridge({ dexie, confirm })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId("sre-incident-row")).toBeInTheDocument())
    await userEvent.click(screen.getByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-delete"))

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Delete this incident?",
        message: expect.stringContaining("gateway upstream timeout"),
        variant: "destructive",
      })
    )
    await waitFor(() => expect(screen.getByTestId("sre-incident-empty")).toBeInTheDocument())
    expect(dexie.store.size).toBe(0)
  })

  it("keeps the incident when the confirmation is declined", async () => {
    const dexie = fakeDexie([incident()])
    bridge = makeBridge({ dexie, confirm: jest.fn(async () => false) })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-delete"))
    await waitFor(() => expect(bridge?.confirm).toHaveBeenCalled())
    expect(screen.getByTestId("sre-phase-strip")).toBeInTheDocument()
    expect(dexie.store.size).toBe(1)
  })

  it("reports a failed delete and keeps the row", async () => {
    const dexie = fakeDexie([incident()])
    const table = dexie.table()
    bridge = makeBridge({
      dexie: {
        ...dexie,
        table: () => ({
          ...table,
          delete: async () => {
            throw new Error("locked")
          },
        }),
      },
    })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-delete"))
    await waitFor(() =>
      expect(screen.getByTestId("sre-action-error")).toHaveTextContent(
        "The incident could not be deleted: locked"
      )
    )
    expect(screen.getByTestId("sre-phase-strip")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Dismiss this message" }))
    expect(screen.queryByTestId("sre-action-error")).not.toBeInTheDocument()
  })

  it("reports a failed evidence fetch instead of swallowing it", async () => {
    activity = [
      { tool: "sre_query_logs", evidenceIds: ["log_003"], at: "2026-08-04T12:20:00.000Z" },
    ]
    bridge = makeBridge({
      runtime: stubRuntime({
        queryLogs: async () => {
          throw new Error("backend down")
        },
      }),
      dexie: fakeDexie([incident()]),
    })
    renderPanel()
    await userEvent.click(await screen.findByTestId("sre-incident-row"))
    await userEvent.click(screen.getByTestId("sre-pin-agent-evidence"))
    await waitFor(() =>
      expect(screen.getByTestId("sre-action-error")).toHaveTextContent(
        "Evidence could not be pinned: backend down"
      )
    )
  })
})
