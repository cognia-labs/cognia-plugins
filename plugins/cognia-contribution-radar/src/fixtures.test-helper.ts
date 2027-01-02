import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { BotRunContextV1, PluginContext } from "@cognia/plugin-sdk"
import type { IssueWire } from "@cognia/plugin-sdk/api/issues"
import plugin from "../plugin.json"

export const example = {
  id: 42,
  number: 3,
  title: "CSV export",
  body: "Steps to reproduce:\n1. Download CSV",
  state: "open",
  html_url: "https://github.com/octo/project/issues/3",
  assignees: [],
  labels: [{ name: "help wanted" }],
  comments: 0,
  updated_at: "2026-11-15T00:00:00Z",
}
export const workspace = {
  id: "ws",
  name: "Desktop",
  roots: [{ id: "root", label: "Checkout", path: "/tmp/example" }],
}
export const project = {
  id: "tracker",
  key: "APP",
  name: "Product",
  projectId: "ws",
  resources: [{ kind: "github-repo", repoFullName: "octo/project" }],
}
export const local = {
  id: "local",
  identifier: "APP-1",
  title: "Edited title",
  description: "Manual edits",
  projectId: "ws",
  issueProjectId: "tracker",
}
type LocalRow = typeof local & Pick<IssueWire, "externalRefs" | "githubRef">
type Tracker = Omit<typeof project, "resources"> & {
  resources: Array<{ kind: string; rootId?: string; repoFullName?: string }>
}
type Response = { status: number; headers: Record<string, string>; data: unknown }
export function fixture() {
  const db = new Dexie("radar-" + crypto.randomUUID())
  db.version(1).stores(Object.fromEntries(plugin.dexie.tables.map((t) => [t.name, t.schema])))
  const dexie = { table: (name: string) => db.table(name), rawDb: () => db }
  const current = {
    issue: structuredClone(example),
    viewer: { id: 9, login: "sam" },
    bound: true,
    paused: false,
    usable: true,
    enabled: true,
    installed: true,
    revision: "slot-a",
    status: 200,
    poll: false,
  }
  const requests = jest.fn(
    async (_: unknown, path: string, init: RequestInit): Promise<Response> => {
      if (init.method !== "GET") throw Error("unexpected write")
      const repo = "octo/project"
      const data =
        path === "/user"
          ? current.viewer
          : path === "/repos/" + repo
            ? {
                id: 11,
                full_name: repo,
                html_url: "https://github.com/" + repo,
                default_branch: "main",
              }
            : path.includes("/issues?")
              ? [current.issue]
              : path.endsWith("/issues/3")
                ? current.issue
                : []
      return { status: path.includes("/contents/") ? 404 : current.status, headers: {}, data }
    }
  )
  const installation = jest.fn(async (): ReturnType<PluginContext["bots"]["getInstallation"]> => ({
    id: "bot1",
    createdAt: 1,
    definitionId: plugin.id + ":radar",
    pinnedVersion: plugin.bots[0].version,
    triggerState: {},
    webhookEnabled: false,
    status: "enabled",
    scope: { kind: "account" },
    config: { repository: "octo/project" },
    triggers: [{ id: "poll", kind: "poll", armed: current.poll }],
    credentialSlots: [{ id: "github", optional: false, bound: current.bound }],
  }))
  const access = jest.fn(async () =>
    current.installed
      ? [
          {
            ...(await installation()),
            status: current.enabled ? "enabled" : "disabled",
            paused: current.paused,
            credentialSlots: [
              {
                id: "github",
                bound: current.bound,
                usable: current.usable,
                revision: current.revision,
              },
            ],
          },
        ]
      : []
  )
  type Listener = (rows: Awaited<ReturnType<typeof access>>) => void | Promise<void>
  const listeners = new Set<Listener>()
  async function notify() {
    const rows = await access()
    await Promise.all([...listeners].map((fn) => fn(rows)))
  }
  const watch = jest.fn((fn: Listener) => {
    listeners.add(fn)
    void access().then((rows) => listeners.has(fn) && fn(rows))
    return () => listeners.delete(fn)
  })
  let stored = local
  const issues = {
    list: jest.fn<Promise<LocalRow[]>, [{ projectId: string; issueProjectId: string }]>(
      async () => []
    ),
    get: jest.fn<Promise<LocalRow | undefined>, [string]>(async () => stored),
    create: jest.fn(
      async (input: {
        projectId: string
        issueProjectId: string
        title: string
        description: string
      }) => {
        stored = { ...local, ...input }
        return stored
      }
    ),
    getProject: jest.fn<Promise<Tracker | null>, [string]>(async () => project),
  }
  const projects = {
    listProjects: jest.fn(async () => [workspace]),
    getProject: jest.fn<Promise<typeof workspace | null>, [string]>(async () => workspace),
    onProjectChange: jest.fn(() => () => {}),
  }
  const monitor = jest.fn(async () => {})
  const ctx = {
    dexie,
    issues,
    project: projects,
    ui: { navigate: jest.fn() },
    bots: {
      getInstallation: installation,
      listInstallations: access,
      onInstallationsChange: watch,
      recordMonitor: monitor,
    },
    integrations: { authenticatedRequest: requests },
    i18n: { getCurrentLocale: () => "en", onLocaleChange: () => () => {} },
    ai: { getDefaultModel: jest.fn(), chat: jest.fn() },
    lifecycle: { onDispose: jest.fn() },
  } as unknown as PluginContext
  const run = (override: Record<string, unknown> = {}) =>
    ({
      runId: crypto.randomUUID(),
      installationId: "bot1",
      event: { triggerId: "scan" },
      config: { repository: "octo/project" },
      signal: new AbortController().signal,
      ...override,
    }) as unknown as BotRunContextV1
  return {
    ctx,
    db,
    run,
    current,
    issues,
    projects,
    requests,
    installation,
    monitor,
    access,
    listeners,
    notify,
  }
}

export async function pilot() {
  const { refresh } = await import("./bot")
  const { Radar } = await import("./store")
  const { Targets } = await import("./targets")
  const f = fixture(),
    r = new Radar(f.ctx),
    targets = new Targets(r)
  await refresh(r, f.run())
  const feed = await r.feed("bot1")
  const target = await targets.subscribe(await targets.resolve("bot1", "ws", "APP", "root"))
  return { ...f, r, targets, feed, target, item: feed.items[0], rescan: () => refresh(r, f.run()) }
}
