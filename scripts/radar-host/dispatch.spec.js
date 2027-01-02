import path from "node:path"
import { BroadcastChannel } from "node:worker_threads"
import Dexie from "dexie"
import { waitFor } from "@testing-library/react"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getAuthConnection } from "@/lib/db/auth-connections"
import { buildBotCatalog } from "@/lib/bot/console/catalog"
import {
  bindBotCredentialLocally,
  installBotFromCatalogLocally,
} from "@/lib/bot/control-writes/lifecycle"
import { runBotManuallyLocally, setBotTriggerArmedLocally } from "@/lib/bot/control-writes/local"
import { __setBotWriteRouteDepsForTests } from "@/lib/bot/control-writes/route"
import { drainBotDeliveries } from "@/lib/bot/runtime/delivery-runner"
import { botTriggerTaskId } from "@/lib/bot/schedule/reconcile-timed-triggers"
import {
  getTaskScheduler,
  initTaskScheduler,
  registerTaskExecutor,
  stopTaskScheduler,
  unregisterTaskExecutor,
} from "@/lib/scheduler/task-scheduler"
import { executeBotTask } from "@/lib/scheduler/executors/bot-executor"
import { connectGithubToken } from "@/lib/integrations/github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  scriptedGithub,
} from "@/lib/integrations/github-test-support"
import { createBotsAPI } from "@/lib/plugin/api/bots-api"
import { createDexieAPI } from "@/lib/plugin/api/dexie-api"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { registerBotsForPlugin } from "@/lib/plugin/bridge/bots-bridge"
import { registerExternalServicesForPlugin } from "@/lib/plugin/bridge/external-services-bridge"
import {
  registerIntegrationsForPlugin,
  unregisterIntegrationsForPlugin,
} from "@/lib/plugin/bridge/integrations-bridge"
import { listBotEntries, unregisterBotsByPlugin } from "@/lib/plugin/registries/bot-registry"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

const mockHTTP = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (...args) => mockHTTP(...args),
}))

function loadPackage(id) {
  const root = path.join(process.env.RADAR_PACKAGES, id)
  const manifest = require(path.join(root, "plugin.json"))
  expect(manifest.id).toBe(id)
  return { root, manifest, entry: require(path.join(root, manifest.main)) }
}

const { root, manifest, entry } = loadPackage("cognia-contribution-radar")
const github = loadPackage("github-delivery")
const { id } = manifest
const reset = setupDbTestFixture({ seeded: false })
const repository = "octo/project"
const interval = 900_000

async function readGithub(input) {
  const { pathname } = new URL(input)
  const repo = "/repos/" + repository
  let data = []
  if (pathname === "/user") data = { id: 9, login: "reader" }
  if (pathname === repo) {
    data = {
      id: 11,
      full_name: repository,
      default_branch: "main",
      html_url: "https://github.com/" + repository,
    }
  }
  if (pathname === repo + "/issues") {
    data = [
      {
        id: 222,
        number: 1,
        state: "open",
        title: "Reviewable",
        body: "Example",
        html_url: "https://github.com/" + repository + "/issues/1",
        updated_at: "2026-11-02T00:00:00Z",
        labels: [],
        assignees: [],
        comments: 0,
      },
    ]
  }
  return new Response(JSON.stringify(data), {
    status: pathname.includes("/contents/") ? 404 : 200,
    headers: { "content-type": "application/json" },
  })
}

const network = { fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel }
let restoreRoute
beforeAll(() => {
  globalThis.BroadcastChannel = BroadcastChannel
  restoreRoute = __setBotWriteRouteDepsForTests({
    hasLocalDatabase: () => true,
    isRunnerOwnedHere: () => true,
  })
})
afterAll(() => {
  restoreRoute()
  Object.assign(globalThis, network)
})

let installationId, context, store, host, connected
beforeEach(async () => {
  await reset()
  connected = undefined
  mockHTTP.mockReset().mockImplementation(readGithub)
  globalThis.fetch = jest.fn(async () => {
    throw new Error("Unexpected network access")
  })
  host = installGithubHost()
  const provider = github.manifest
  registerExternalServicesForPlugin(provider.id, provider)
  await registerIntegrationsForPlugin(provider.id, provider, github.entry)
  usePluginStore.setState({ plugins: { [id]: { id, manifest, status: "enabled" } } })
  expect(
    await registerBotsForPlugin(manifest, root, { importer: async (file) => require(file) })
  ).toEqual({ registered: 1, errors: [] })

  store = new Dexie("radar-" + crypto.randomUUID())
  store
    .version(1)
    .stores(
      Object.fromEntries(
        manifest.dexie.tables.map((table) => [id + ":" + table.name, table.schema])
      )
    )
  const has = (permission) => manifest.permissions.includes(permission)
  context = {
    dexie: createDexieAPI(store, id),
    bots: createBotsAPI(id, has, manifest.bots),
    integrations: createIntegrationsAPI(id, has),
    i18n: { getCurrentLocale: () => "en" },
    lifecycle: { onDispose: () => {} },
  }
  await entry.default.activate(context)
  const token = fineGrained("radar-fixture")
  connected = await connectGithubToken(
    { token, reach: { kind: "owner", owner: "octo" } },
    { fetch: scriptedGithub({ [token]: githubUser(9, "reader") }).fetch }
  )
  const entryInCatalog = buildBotCatalog({
    registry: listBotEntries(),
    local: [],
    installations: [],
  }).find((bot) => bot.pluginId === id)
  const installation = await installBotFromCatalogLocally({
    entry: entryInCatalog,
    scope: { kind: "account" },
    config: { repository },
  })
  installationId = installation.id
  expect(installation.status).toBe("needs_setup")
})

async function bindReader() {
  const bound = await bindBotCredentialLocally(installationId, "github", {
    integrationAccountId: connected.account.id,
  })
  expect(bound.status).toBe("enabled")
}

afterEach(async () => {
  jest.useRealTimers()
  stopTaskScheduler()
  unregisterTaskExecutor("bot")
  await entry.default.deactivate(context)
  unregisterBotsByPlugin(id)
  await unregisterIntegrationsForPlugin(github.manifest.id)
  host.dispose()
  if (connected) {
    await waitFor(async () => {
      expect((await getAuthConnection(connected.connectionRef)).status).toBe("provider-unavailable")
    })
  }
  await store?.delete()
  expect(globalThis.fetch).not.toHaveBeenCalled()
  for (const [input, init] of mockHTTP.mock.calls) {
    expect(init.method).toBe("GET")
    expect(String(input)).toMatch(/^https:\/\/api\.github\.com\/(user$|repos\/octo\/project(\/|$))/)
    expect(new Headers(init.headers).has("authorization")).toBe(true)
  }
})

async function drain(deliveryId) {
  const jobs = await drainBotDeliveries({ owner: "radar-dispatch" })
  for (const { outcome } of jobs) {
    if (outcome.error) throw new Error(outcome.status + ": " + outcome.error)
  }
  expect(jobs).toMatchObject([
    {
      deliveryId,
      outcome: { status: "completed", result: { output: { count: 1 } } },
    },
  ])
  expect((await getDb().botEventDeliveries.get(deliveryId)).status).toBe("succeeded")
  const { monitor } = await getDb().botInstallations.get(installationId)
  expect(monitor.lastSuccessAt).toEqual(expect.any(Number))
  expect(monitor.cursor).toBe(new Date(monitor.lastSuccessAt).toISOString())
  expect(await context.dexie.table("candidates").toArray()).toMatchObject([
    {
      installationId,
      key: JSON.stringify(["github.com", "11", "222"]),
      title: "Reviewable",
    },
  ])
  expect(
    mockHTTP.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/issues"))
  ).toHaveLength(1)
}

test("AC01: a connected account alone cannot run an unbound Bot", async () => {
  const press = { installationId, triggerId: "scan", idempotencyKey: crypto.randomUUID() }
  await expect(runBotManuallyLocally(press)).rejects.toMatchObject({
    code: "bot_manual_run_unavailable",
    reason: "needs_setup",
  })
  expect(await getDb().botEventDeliveries.count()).toBe(0)
  expect(mockHTTP).not.toHaveBeenCalled()
})

test("AC02: a duplicate manual press delivers one scan and persists its candidate", async () => {
  await bindReader()
  const press = { installationId, triggerId: "scan", idempotencyKey: crypto.randomUUID() }
  const { created, deliveryId } = await runBotManuallyLocally(press)
  expect(created).toBe(true)
  expect(await runBotManuallyLocally(press)).toMatchObject({ created: false, deliveryId })
  await drain(deliveryId)
})

test("AC06: only the armed 15-minute poll dispatches a scan", async () => {
  await bindReader()
  const alarms = new Map()
  let fire
  registerTaskExecutor("bot", executeBotTask)
  await initTaskScheduler({
    supportsLeaderElection: false,
    async start() {},
    stop: () => alarms.clear(),
    onDue: (callback) => {
      fire = callback
    },
    arm: (id, time) => alarms.set(id, time),
    disarm: (id) => alarms.delete(id),
  })
  const scheduler = getTaskScheduler()
  const payload = { installationId, triggerId: "poll" }
  const taskId = await botTriggerTaskId(installationId, payload.triggerId)
  expect(await scheduler.getTask(taskId)).toBeNull()
  expect(mockHTTP).not.toHaveBeenCalled()

  await setBotTriggerArmedLocally({ ...payload, armed: true })
  const task = await scheduler.getTask(taskId)
  expect(task).toMatchObject({
    type: "bot",
    status: "active",
    trigger: { type: "interval", intervalMs: interval },
    payload,
  })
  const due = alarms.get(taskId)
  expect(due).toBe(task.nextRunAt.getTime())
  jest.useFakeTimers({
    now: due,
    doNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "performance",
      "nextTick",
      "queueMicrotask",
    ],
  })
  fire(taskId, due)
  const delivery = await waitFor(async () => {
    const rows = await getDb().botEventDeliveries.toArray()
    expect(rows).toMatchObject([payload])
    return rows[0]
  })
  await drain(delivery.id)
  await waitFor(async () => {
    expect(await scheduler.getTaskExecutions(taskId)).toMatchObject([
      {
        status: "completed",
        triggerSource: "schedule",
        output: { deliveryId: delivery.id, status: "succeeded" },
      },
    ])
    expect(alarms.get(taskId)).toBe(due + interval)
  })

  await setBotTriggerArmedLocally({ ...payload, armed: false })
  expect(await scheduler.getTask(taskId)).toBeNull()
  expect(alarms.has(taskId)).toBe(false)
  const requests = mockHTTP.mock.calls.length
  const late = await executeBotTask(
    task,
    {
      id: crypto.randomUUID(),
      scheduledFor: new Date(due + interval),
    },
    new AbortController().signal
  )
  expect(late).toMatchObject({ success: true, output: { skipped: "trigger-disarmed" } })
  expect(mockHTTP).toHaveBeenCalledTimes(requests)
  expect(await getDb().botEventDeliveries.count()).toBe(1)
})
