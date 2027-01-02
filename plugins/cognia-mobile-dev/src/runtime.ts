import { defaultSetup, parseSetup, probeToolchain, toolHelp, type SetupFeature } from "./toolchain"
import type { MobileWorkflowController } from "./native-workflow"
import { QaArtifacts } from "./qa-artifacts"
import { OwnedSnapshots } from "./device-lifecycle"
import type { ProjectPrepareKind } from "./project-prepare"
import { FlutterDevelopment } from "./flutter-dev"
import type { ExpoMode } from "./expo-open"
import { QaScenarios } from "./qa-scenarios"
import { environmentCapabilities, applyDeviceEnvironment } from "./device-environment"
import { Avds } from "./avds"
import { DevServers } from "./dev-servers"
import { find, tapMatch, condition, swipe, type Selector, type Swipe } from "./qa"
import { Workflows } from "./workflows"
import { Previews, capture } from "./preview"
import type { PluginContext } from "@cognia/plugin-sdk"
export type Platform = "ios" | "android"
export type Device = { platform: Platform; id: string; name: string }
export type Binding = Device & { port: 3200 | 3201 }
type Host = Pick<PluginContext, "shell" | "network" | "browser"> &
  Partial<Pick<PluginContext, "workspace" | "storage" | "configuration" | "ui" | "fs" | "artifact">>
type Action =
  | { kind: "tap"; x: number; y: number }
  | { kind: "type"; text: string }
  | { kind: "navigation"; button: "home" | "back" }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const emulator = /^emulator-[0-9]+$/
export function parseIos(raw: string): Device[] {
  const payload = JSON.parse(raw) as { devices?: Record<string, unknown> }
  if (!payload.devices || typeof payload.devices !== "object")
    throw new Error("Invalid simctl output")
  return Object.values(payload.devices).flatMap((rows) =>
    Array.isArray(rows)
      ? rows.flatMap((row) =>
          row?.state === "Booted" &&
          row.isAvailable === true &&
          typeof row.udid === "string" &&
          uuid.test(row.udid)
            ? [
                {
                  platform: "ios" as const,
                  id: row.udid.toLowerCase(),
                  name: typeof row.name === "string" ? row.name : row.udid,
                },
              ]
            : [],
        )
      : [],
  )
}
export function parseAndroid(raw: string): Device[] {
  return raw.split(/\r?\n/).flatMap((line) => {
    const [id, state] = line.trim().split(/\s+/)
    return id && emulator.test(id) && state === "device"
      ? [{ platform: "android" as const, id, name: id }]
      : []
  })
}
export function origin(b: Binding): string {
  if (
    !(b.platform === "ios" ? uuid.test(b.id) : b.platform === "android" && emulator.test(b.id)) ||
    ![3200, 3201].includes(b.port)
  )
    throw new Error("Invalid virtual device binding")
  return `http://127.0.0.1:${b.port}`
}
function endpoint(b: Binding, path: "health" | "ax" | "action") {
  return `${origin(b)}/helper/${encodeURIComponent(b.id)}/${path}`
}
export class MobileRuntime {
  private bindings = new Map<string, Binding>()
  private pending = new Set<string>()
  private closingSessions = new Set<string>()
  private cleanupBlocked = new Set<string>()
  readonly snapshots: OwnedSnapshots
  readonly artifacts: QaArtifacts
  private closed = false
  readonly flows: Workflows
  readonly previews: Previews
  readonly avds: Avds
  readonly dev: DevServers
  readonly flutter: FlutterDevelopment
  readonly qa: QaScenarios
  nativeWorkflow?: MobileWorkflowController
  private nativeGrants = new Map<string, string>()
  private epochs = new Map<string, string>()
  private boots = new Map<string, string>()
  constructor(private host: Host) {
    this.snapshots = new OwnedSnapshots(host)
    this.artifacts = new QaArtifacts(host as Pick<PluginContext, "fs" | "artifact">)
    this.flows = new Workflows(
      host as Pick<PluginContext, "shell" | "workspace" | "network">,
      (s) => this.operationBinding(s),
      (s) => this.boots.get(s),
    )
    this.previews = new Previews(host)
    this.avds = new Avds(host.shell)
    this.dev = new DevServers(
      host as Pick<PluginContext, "shell" | "workspace" | "network">,
      (s) => this.operationBinding(s),
      (s) => this.boots.get(s),
    )
    this.flutter = new FlutterDevelopment(
      host as Pick<PluginContext, "shell" | "workspace">,
      (s) => this.operationBinding(s),
      (s) => this.boots.get(s),
    )
    this.qa = new QaScenarios(
      {
        status: (s) => this.operationBinding(s),
        bindingGeneration: (s) => this.bindingGeneration(s),
        find: (s, q, signal) => this.find(s, q, signal, true),
        waitFor: (s, q, want, timeout, signal) => this.waitFor(s, q, want, timeout, signal, true),
        tapMatch: (s, q, signal) => this.tapMatch(s, q, signal, true),
        screenshot: (s) => this.screenshot(s, true),
      },
      host.storage,
    )
  }
  bindingGeneration(s: string) {
    return this.epochs.get(s)
  }
  private bootId(b: Binding) {
    return this.exec("adb", ["-s", b.id, "shell", "cat", "/proc/sys/kernel/random/boot_id"]).then(
      (x) => {
        const id = x.trim()
        if (!uuid.test(id)) throw Error("Cannot confirm emulator boot identity")
        return id
      },
    )
  }
  async iosCandidates() {
    const r = JSON.parse(
      await this.exec("xcrun", ["simctl", "list", "devices", "available", "--json"]),
    )
    return Object.values(r.devices ?? {}).flatMap((rows) =>
      Array.isArray(rows)
        ? rows
            .filter(
              (v) =>
                v?.isAvailable === true &&
                uuid.test(v.udid) &&
                ["Shutdown", "Booted"].includes(v.state),
            )
            .map((v) => ({
              platform: "ios" as const,
              id: String(v.udid).toLowerCase(),
              name: String(v.name),
              state: String(v.state),
            }))
        : [],
    )
  }
  async bootIos(id: string) {
    if (!uuid.test(id)) throw Error("Invalid simulator UDID")
    const target = (await this.iosCandidates()).find((d) => d.id === id)
    if (!target || target.state !== "Shutdown") throw Error("Choose a shutdown simulator")
    await this.exec("xcrun", ["simctl", "boot", id])
    return { device: id, bootRequested: true }
  }
  private alive() {
    if (this.closed) throw new Error("Plugin inactive")
  }
  private async exec(
    program: "xcrun" | "adb" | "serve-sim",
    args: string[],
    env?: Record<string, string>,
  ) {
    this.alive()
    const r = await this.host.shell.execute(program, {
      args,
      timeout: 45000,
      ...(env ? { env } : {}),
    })
    if (!r.success || r.code !== 0) throw new Error(`${program} failed (${r.code}): ${r.stderr}`)
    return r.stdout
  }
  async discover(p: Platform) {
    if (p === "ios")
      return parseIos(await this.exec("xcrun", ["simctl", "list", "devices", "booted", "--json"]))
    if (p === "android") return parseAndroid(await this.exec("adb", ["devices"]))
    throw new Error("Unknown platform")
  }
  status(s: string) {
    const b = this.bindings.get(s)
    return b ? { ...b } : undefined
  }
  private operationBinding(s: string) {
    return this.closingSessions.has(s) || this.cleanupBlocked.has(s) ? undefined : this.status(s)
  }
  private available(s: string) {
    if (this.closingSessions.has(s) || this.cleanupBlocked.has(s))
      throw Error("Session cleanup is active or requires recovery before further operations")
  }
  private async booted(b: Binding) {
    if (!(await this.discover(b.platform)).some((x) => x.id.toLowerCase() === b.id.toLowerCase()))
      throw new Error("Bound simulator is no longer running; release and bind again")
  }
  private sim(b: Binding, args: string[]) {
    return this.exec("serve-sim", [...args, "-d", b.id, "--url", origin(b)], {
      SERVE_SIM_CONTROL: "0",
    })
  }
  private async observeDevice(b: Binding) {
    if (b.platform === "ios") {
      const tree = JSON.parse(await this.sim(b, ["ax", "--refs"]))
      if (!tree || !Array.isArray(tree.nodes)) throw new Error("Unexpected serve-sim UI response")
      return tree as unknown
    }
    const r = await this.host.network.get<unknown>(endpoint(b, "ax"), { timeout: 45000 })
    if (!r.ok || !r.data || typeof r.data !== "object")
      throw new Error(`UI hierarchy unavailable (HTTP ${r.status})`)
    return r.data
  }
  private async check(b: Binding) {
    await this.booted(b)
    if (b.platform === "ios") await this.observeDevice(b)
    else {
      const r = await this.host.network.get<{ status?: string }>(endpoint(b, "health"), {
        timeout: 8000,
      })
      if (!r.ok || r.data?.status !== "ok")
        throw new Error("Selected serve-avd device is not healthy")
    }
  }
  async bind(s: string, b: Binding, mode: "preview" | "native" = "preview") {
    this.alive()
    origin(b)
    this.available(s)
    if (!s || this.pending.has(s) || this.bindings.has(s))
      throw new Error("Session missing or busy")
    const copy = { ...b, id: b.id.toLowerCase() }
    const occupied = () =>
      (copy.platform === "android" && this.avds.reservedByOther(s, copy.id)) ||
      [...this.bindings].some(
        ([k, v]) => k !== s && v.platform === copy.platform && v.id === copy.id,
      )
    if (occupied()) throw new Error("Device already bound to another chat")
    this.pending.add(s)
    try {
      if (mode === "native") await this.booted(copy)
      else await this.check(copy)
      const boot = copy.platform === "android" ? await this.bootId(copy) : undefined
      this.alive()
      if (occupied()) throw new Error("Device already bound to another chat")
      this.bindings.set(s, copy)
      this.epochs.set(s, crypto.randomUUID())
      if (boot) this.boots.set(s, boot)
      return { ...copy }
    } finally {
      this.pending.delete(s)
    }
  }
  release(s: string) {
    if (this.pending.has(s) || this.nativeGrants.has(s))
      throw new Error("Operation or native Workflow still running")
    if (this.previews.state(s)) throw Error("Stop the plugin-owned preview before release")
    if (this.qa.busy(s)) throw Error("Cancel the active QA scenario and wait before releasing")
    this.flutter.checkRelease(s)
    this.dev.checkRelease(s)
    this.flows.release(s)
    this.dev.release(s)
    this.flutter.release(s)
    this.snapshots.drop(s)
    this.epochs.delete(s)
    this.bindings.delete(s)
    this.boots.delete(s)
  }
  async cleanup(s: string, stopOwnedAvd = false) {
    this.alive()
    if (this.closingSessions.has(s)) throw Error("Cleanup already active")
    const native = this.nativeWorkflow?.status(s)
    if (
      this.pending.has(s) ||
      this.nativeGrants.has(s) ||
      !!(native && "active" in native && native.active) ||
      this.qa.busy(s) ||
      this.flows.operationBusy(s) ||
      this.dev.operationBusy(s) ||
      this.dev.preparationActive(s) ||
      this.flutter.operationBusy(s)
    )
      throw Error("Cancel/finish the current QA, Workflow, build, or preparation before cleanup")
    this.closingSessions.add(s)
    const steps: Array<{ resource: string; status: string; detail?: unknown }> = []
    const step = async (resource: string, run: () => Promise<unknown>) => {
      try {
        const detail = await run()
        steps.push({ resource, status: "completed", detail })
      } catch (e) {
        steps.push({ resource, status: "unverified", detail: String(e) })
        throw e
      }
    }
    try {
      if (this.flutter.active(s)) await step("flutter", () => this.flutter.stop(s))
      if (this.dev.active(s) || this.dev.reverseStatus(s))
        await step("metro-and-owned-reverse", () => this.dev.stop(s))
      if (this.previews.state(s)) await step("owned-preview", () => this.previews.stop(s))
      await step("flutter-workspace", () => this.flutter.releaseAsync(s))
      await step("metro-workspace", () => this.dev.releaseAsync(s))
      await step("native-workspace", () => this.flows.releaseAsync(s))
      this.snapshots.drop(s)
      this.bindings.delete(s)
      this.epochs.delete(s)
      this.boots.delete(s)
      if (stopOwnedAvd && this.avds.status(s)?.running)
        await step("owned-avd", () => this.avds.stop(s))
      this.cleanupBlocked.delete(s)
      return {
        complete: true,
        released: true,
        steps,
        note: "External simulators, servers and existing user mappings were not stopped",
      }
    } catch {
      this.cleanupBlocked.add(s)
      return {
        complete: false,
        released: !this.bindings.has(s),
        steps,
        note: "Cleanup unverified; blocked new work until failed step resolved. No automatic replay.",
      }
    } finally {
      this.closingSessions.delete(s)
    }
  }
  private async invalidateAfterRestore(s: string) {
    this.snapshots.drop(s)
    this.epochs.delete(s)
    this.boots.delete(s)
    this.bindings.delete(s)
    this.cleanupBlocked.add(s)
    return this.cleanup(s, false)
  }
  saveQaArchive(s: string, runId: string, signal?: AbortSignal) {
    const report = this.qa.reports(s).find((r) => r.runId === runId)
    if (!report) throw Error("Select a completed QA report owned by this chat")
    return this.artifacts.save(s, report, (index) => this.qa.image(s, runId, index), signal)
  }
  dispose() {
    this.closed = true
    this.nativeWorkflow?.dispose()
    this.nativeGrants.clear()
    this.snapshots.dispose()
    this.closingSessions.clear()
    this.cleanupBlocked.clear()
    this.flows.dispose()
    this.previews.dispose()
    this.dev.dispose()
    this.flutter.dispose()
    this.qa.dispose()
    this.epochs.clear()
    this.avds.dispose()
    this.boots.clear()
    this.bindings.clear()
  }
  private async use<T>(
    s: string,
    f: (b: Binding) => Promise<T>,
    qaInternal = false,
    grant?: string,
  ) {
    this.alive()
    this.available(s)
    const b = this.bindings.get(s)
    if (!s || !b) throw new Error("Bind a device in this chat's Mobile devices panel first")
    this.checkNativeGrant(s, grant)
    if (this.pending.has(s) || (!qaInternal && this.qa.busy(s)))
      throw new Error("Device operation or QA scenario already in progress")
    this.pending.add(s)
    try {
      await this.verify(s, b)
      return await f(b)
    } finally {
      this.pending.delete(s)
    }
  }
  private async verify(s: string, b: Binding) {
    await this.booted(b)
    if (b.platform === "android" && (await this.bootId(b)) !== this.boots.get(s))
      throw Error("Emulator rebooted or serial reused; bind again")
    this.alive()
  }
  private safeMutation(s: string) {
    if (
      this.flows.snapshot(s, false)?.state === "running" ||
      this.flows.preparation(s, false)?.state === "running" ||
      this.dev.preparationActive(s) ||
      ["preparing", "starting"].includes(this.flutter.status(s)?.phase ?? "")
    )
      throw Error("Wait for build/install/preparation before changing the app UI")
  }
  async find(s: string, q: Selector, signal?: AbortSignal, qaInternal = false, grant?: string) {
    return this.use(
      s,
      async (b) => {
        const matches = await find(this.host, b, q, signal)
        return { device: b.id, count: matches.length, matches }
      },
      qaInternal,
      grant,
    )
  }
  async tapMatch(s: string, q: Selector, signal?: AbortSignal, qaInternal = false, grant?: string) {
    return this.use(
      s,
      (b) => {
        this.safeMutation(s)
        return tapMatch(
          this.host,
          b,
          q,
          async () => {
            await this.verify(s, b)
            this.safeMutation(s)
          },
          signal,
        )
      },
      qaInternal,
      grant,
    )
  }
  async waitFor(
    s: string,
    q: Selector,
    want: "present" | "absent" | "unique",
    timeout: number,
    signal?: AbortSignal,
    qaInternal = false,
    grant?: string,
  ) {
    return this.use(
      s,
      async (b) => {
        const result = await condition(
          async (remaining) => {
            this.alive()
            return find(this.host, b, q, signal, Math.min(remaining, 20000))
          },
          want,
          timeout,
          signal,
        )
        await this.verify(s, b)
        return result
      },
      qaInternal,
      grant,
    )
  }
  async swipe(s: string, g: Swipe, signal?: AbortSignal) {
    return this.use(s, (b) => {
      this.safeMutation(s)
      return swipe(this.host, b, g, signal)
    })
  }
  nativeReserved(s: string) {
    return this.closingSessions.has(s) || this.cleanupBlocked.has(s) || this.nativeGrants.has(s)
  }
  reserveNativeWorkflow(s: string, token: string) {
    this.alive()
    this.available(s)
    if (
      !this.status(s) ||
      !this.bindingGeneration(s) ||
      this.nativeGrants.has(s) ||
      this.pending.has(s) ||
      this.qa.busy(s) ||
      this.flutter.active(s) ||
      this.dev.preparationActive(s) ||
      this.flows.snapshot(s, false)?.state === "running" ||
      this.flows.preparation(s, false)?.state === "running"
    )
      throw Error("Bind an idle virtual device before authorizing a native Workflow")
    this.nativeGrants.set(s, token)
  }
  releaseNativeWorkflow(s: string, token: string) {
    if (this.nativeGrants.get(s) === token) this.nativeGrants.delete(s)
  }
  private checkNativeGrant(s: string, token?: string) {
    const own = this.nativeGrants.get(s)
    if ((own !== undefined || token !== undefined) && own !== token)
      throw Error("This device has a different native Workflow authorization")
  }
  private exclusiveDevelopment(s: string, grant?: string) {
    this.available(s)
    if (this.dev.preparationActive(s)) throw Error("Wait for JS native/dependency preparation")
    this.checkNativeGrant(s, grant)
    if (this.pending.has(s) || this.qa.busy(s) || this.flutter.active(s))
      throw Error("Wait for the current device/QA/Flutter task")
  }
  startBuild(s: string, grant?: string) {
    this.exclusiveDevelopment(s, grant)
    this.assertJsPreparationIsolation(s, this.flows.project(s)?.root)
    return this.flows.start(s)
  }
  async prepareNative(s: string, kind: "spm" | "pods" | "pods-locked" | "gradle") {
    this.exclusiveDevelopment(s)
    this.assertJsPreparationIsolation(s, this.flows.project(s)?.root)
    return this.flows.prepare(s, kind)
  }
  async startFlutter(s: string, prepare = false) {
    return this.use(s, async () => {
      this.safeMutation(s)
      this.assertJsPreparationIsolation(s, this.flutter.project(s)?.root)
      if (
        this.flows.snapshot(s, false)?.state === "running" ||
        this.flows.preparation(s, false)?.state === "running"
      )
        throw Error("Wait for native workflow first")
      return this.flutter.start(s, prepare)
    })
  }
  async restartFlutter(s: string, runId: string, full: boolean) {
    return this.use(s, () => this.flutter.restart(s, runId, full))
  }
  async stopFlutter(s: string) {
    if (this.pending.has(s) || this.qa.busy(s))
      throw Error("Wait for active device/QA operation before stopping")
    return this.flutter.stop(s)
  }
  async expoConnect(
    s: string,
    id: string,
    root: string,
    mode: ExpoMode,
    appId?: string,
    signal?: AbortSignal,
  ) {
    return this.use(s, () => {
      this.safeMutation(s)
      if (this.flutter.active(s)) throw Error("Stop Flutter before switching Expo client")
      return this.dev.expoConnect(s, id, root, mode, appId, signal)
    })
  }
  async relaunchNative(s: string, runId: string) {
    return this.use(s, () => {
      this.safeMutation(s)
      if (this.flutter.active(s)) throw Error("Stop Flutter before relaunching native app")
      return this.flows.relaunch(s, runId)
    })
  }
  async verifyExpoMarker(s: string, runId: string, q: Selector, signal?: AbortSignal) {
    return this.use(s, async (b) => {
      const receipt = this.dev.expoReceipt(s, runId)
      if (receipt.device !== b.id) throw Error("Expo device changed")
      const fg = async () => {
        const r = await this.host.network.get<{ bundleId?: string; packageName?: string }>(
          origin(b) + "/helper/" + b.id + "/foreground",
          { timeout: 5000, signal },
        )
        if (!r.ok) throw Error("No foreground readback")
        return b.platform === "ios" ? r.data?.bundleId : r.data?.packageName
      }
      if ((await fg()) !== receipt.expectedClient)
        throw Error("Expected Expo client is not foreground")
      const matches = await find(this.host, b, q, signal)
      await this.verify(s, b)
      this.dev.expoReceipt(s, runId)
      const actual = await fg()
      return {
        runId,
        device: b.id,
        expectedClient: receipt.expectedClient,
        foreground: actual,
        marker: q,
        count: matches.length,
        screenEvidenceConfirmed: actual === receipt.expectedClient && matches.length === 1,
        scope: "foreground and exact screen marker; not bundle instrumentation",
      }
    })
  }
  async environment(s: string) {
    return this.use(s, async (b) => environmentCapabilities(b))
  }
  async applyEnvironment(s: string, operation: unknown, signal?: AbortSignal, grant?: string) {
    return this.use(
      s,
      (b) => {
        this.safeMutation(s)
        if (
          operation &&
          typeof operation === "object" &&
          "kind" in operation &&
          operation.kind === "save-snapshot"
        )
          return this.snapshots.save(
            s,
            b,
            this.epochs.get(s)!,
            operation,
            () => this.verify(s, b),
            signal,
          )
        return applyDeviceEnvironment(this.host, b, operation, signal)
      },
      false,
      grant,
    )
  }
  async listSnapshots(s: string, signal?: AbortSignal) {
    return this.use(s, (b) => this.snapshots.list(s, b, this.epochs.get(s)!, signal))
  }
  async mutateSnapshot(s: string, operation: "load" | "delete", tag: string, signal?: AbortSignal) {
    let dispatched = false
    let receipt: Awaited<ReturnType<OwnedSnapshots["mutate"]>> | undefined
    let failure: unknown
    try {
      receipt = await this.use(s, async (b) => {
        this.safeMutation(s)
        if (
          this.dev.active(s) ||
          this.dev.reverseStatus(s) ||
          this.dev.operationBusy(s) ||
          this.flutter.active(s) ||
          this.flutter.operationBusy(s) ||
          this.flows.operationBusy(s)
        )
          throw Error("Stop active development tasks and reverse mappings before snapshot mutation")
        return this.snapshots.mutate(
          s,
          b,
          this.epochs.get(s)!,
          operation,
          tag,
          () => this.verify(s, b),
          () => {
            dispatched = true
          },
          signal,
        )
      })
    } catch (e) {
      failure = e
    }
    if (dispatched && operation === "load") {
      const cleanup = await this.invalidateAfterRestore(s)
      if (failure)
        throw Error(
          "Restore may have taken effect; old binding invalidated. Rebind required. " +
            String(failure) +
            " Cleanup: " +
            JSON.stringify(cleanup),
        )
      return { ...receipt, invalidated: true, cleanup }
    }
    if (failure) throw failure
    if (!receipt) throw Error("No snapshot receipt")
    return receipt
  }
  setupPreference() {
    return parseSetup(this.host.configuration?.getAll() ?? {})
  }
  async openToolchainHelp(platform: Platform, name: string) {
    this.alive()
    const url = toolHelp(platform, name)
    if (!this.host.ui?.openExternalUrl)
      throw Error("Cognia external documentation action unavailable")
    if (!(await this.host.ui.openExternalUrl(url)))
      throw Error("Cognia did not open the documentation")
  }
  async toolchain(
    platform: Platform,
    feature: SetupFeature = defaultSetup.feature,
    verifySdk = false,
    signal?: AbortSignal,
  ) {
    this.alive()
    return probeToolchain(this.host, platform, feature, verifySdk, signal)
  }
  private rootsOverlap(a?: string, b?: string) {
    return !!a && !!b && (a === b || a.startsWith(b + "/") || b.startsWith(a + "/"))
  }
  private assertJsPreparationIsolation(s: string, root?: string) {
    for (const k of this.bindings.keys())
      if (
        k !== s &&
        this.dev.preparationActive(k) &&
        this.rootsOverlap(root, this.dev.project(k)?.root)
      )
        throw Error("Another chat is preparing this checkout")
  }
  private jsGuard(s: string) {
    this.available(s)
    const root = this.dev.project(s)?.root
    for (const k of this.bindings.keys()) {
      if (this.rootsOverlap(root, this.flows.project(k)?.root) && this.flows.operationBusy(k))
        throw Error("Native build/preparation owns this checkout")
      if (this.rootsOverlap(root, this.flutter.project(k)?.root) && this.flutter.active(k))
        throw Error("Flutter owns this checkout")
      if (
        this.rootsOverlap(root, this.dev.project(k)?.root) &&
        (this.dev.active(k) || (k !== s && this.dev.preparationActive(k)))
      )
        throw Error("Another project operation owns this checkout")
    }
  }
  planJsPreparation(s: string, kind: ProjectPrepareKind, signal?: AbortSignal) {
    return this.use(s, () => this.dev.planPreparation(s, kind, () => this.jsGuard(s), signal))
  }
  startJsPreparation(s: string, planId: string, signal?: AbortSignal) {
    return this.use(s, () => this.dev.startPreparation(s, planId, () => this.jsGuard(s), signal))
  }
  async connectMetro(s: string) {
    return this.use(s, (b) => this.dev.connectAndroid(s, b))
  }
  async startAvd(s: string, name: string, port: number) {
    this.available(s)
    if (this.bindings.has(s) || this.pending.has(s))
      throw Error("Release this session's device before starting an AVD")
    this.pending.add(s)
    try {
      return await this.avds.start(s, name, port)
    } finally {
      this.pending.delete(s)
    }
  }
  async stopAvd(s: string) {
    if (this.closingSessions.has(s)) throw Error("Cleanup is stopping owned resources")
    if (this.bindings.has(s) || this.pending.has(s))
      throw Error("Stop preview/build/Metro and release the device before stopping this AVD")
    this.pending.add(s)
    try {
      return await this.avds.stop(s)
    } finally {
      this.pending.delete(s)
    }
  }
  async startPreview(s: string) {
    return this.use(s, (b) => this.previews.start(s, b))
  }
  async screenshot(s: string, qaInternal = false, grant?: string) {
    return this.use(s, (b) => capture(this.host, b), qaInternal, grant)
  }
  async preview(s: string) {
    return this.use(s, async (b) => {
      const own = this.previews.state(s)
      if (own && (!own.ready || own.port !== b.port || own.device !== b.id))
        throw Error(own.error ?? "Owned preview not ready on selected device and port")
      await this.check(b)
      this.alive()
      return this.host.browser.openPane(origin(b), { backend: "embedded", chatSessionId: s })
    })
  }
  async observe(s: string, grant?: string) {
    return this.use(
      s,
      async (b) => ({ device: { ...b }, tree: await this.observeDevice(b) }),
      false,
      grant,
    )
  }
  async virtualDeviceInventory(platform: Platform) {
    this.alive()
    if (platform === "android")
      return {
        platform,
        avds: await this.avds.list(),
        note: "Configured AVD names only; no boot or runtime readiness implied",
      }
    if (platform === "ios") {
      const r = JSON.parse(
        await this.exec("xcrun", ["simctl", "list", "runtimes", "available", "--json"]),
      )
      if (!Array.isArray(r.runtimes))
        throw Error("Simulator runtime inventory could not be verified")
      return {
        platform,
        runtimes: r.runtimes.map((v: Record<string, unknown>) => ({
          identifier: v.identifier,
          name: v.name,
          version: v.version,
          isAvailable: v.isAvailable === true,
        })),
        note: "Simulator runtime inventory only; no device boot or App readiness implied",
      }
    }
    throw Error("Unknown platform")
  }
  async androidKey(s: string, key: string, signal?: AbortSignal) {
    const codes: Record<string, string> = {
      enter: "KEYCODE_ENTER",
      backspace: "KEYCODE_DEL",
      tab: "KEYCODE_TAB",
      escape: "KEYCODE_ESCAPE",
      up: "KEYCODE_DPAD_UP",
      down: "KEYCODE_DPAD_DOWN",
      left: "KEYCODE_DPAD_LEFT",
      right: "KEYCODE_DPAD_RIGHT",
      center: "KEYCODE_DPAD_CENTER",
    }
    if (!Object.prototype.hasOwnProperty.call(codes, key))
      throw Error("Unsupported fixed Android test key")
    return this.use(s, async (b) => {
      this.safeMutation(s)
      if (b.platform !== "android") throw Error("Android emulator required")
      if (signal?.aborted) throw Error("Cancelled before key dispatch")
      await this.exec("adb", ["-s", b.id, "shell", "input", "keyevent", codes[key]])
      return { device: b.id, key, dispatched: true, verified: false }
    })
  }
  async act(s: string, a: Action, signal?: AbortSignal) {
    return this.use(s, async (b) => {
      this.safeMutation(s)
      if (signal?.aborted) throw new Error("Operation cancelled before dispatch")
      if (a.kind === "tap") {
        if (![a.x, a.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
          throw new Error("Invalid normalized coordinates")
      } else if (a.kind === "type") {
        if (typeof a.text !== "string" || !/^[\x20-\x7e]+$/.test(a.text))
          throw new Error("Only printable ASCII is supported")
        if (b.platform === "ios" && a.text.startsWith("-"))
          throw new Error("Option-like text: use the preview keyboard")
      } else if (a.kind === "navigation") {
        if (a.button !== "home" && (a.button !== "back" || b.platform !== "android"))
          throw new Error("Unsupported navigation")
      } else throw new Error("Unknown action")
      this.alive()
      if (b.platform === "ios")
        await this.sim(
          b,
          a.kind === "tap"
            ? ["tap", String(a.x), String(a.y)]
            : a.kind === "type"
              ? ["type", a.text]
              : ["button", a.button],
        )
      else {
        const payload =
          a.kind === "tap"
            ? { action: "tap", x: a.x, y: a.y }
            : a.kind === "type"
              ? { action: "text", text: a.text }
              : { action: "button", button: a.button }
        const r = await this.host.network.post<{ ok?: boolean; message?: string }>(
          endpoint(b, "action"),
          payload,
          { timeout: 45000 },
        )
        if (!r.ok || r.data?.ok !== true)
          throw new Error(r.data?.message || `Dispatch not confirmed (HTTP ${r.status})`)
      }
      return { device: { ...b }, dispatched: true, verified: false }
    })
  }
}
