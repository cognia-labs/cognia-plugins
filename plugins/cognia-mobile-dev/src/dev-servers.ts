import { releaseOwnedChild } from "./owned-child"
import { openExpo, type ExpoMode } from "./expo-open"
import { packageManager } from "./native-project"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
import { admitted } from "./admission"
import { ProjectPreparation, type ProjectPrepareKind, type PrepareProject } from "./project-prepare"
type H = Pick<PluginContext, "workspace" | "shell" | "network">
type Child = ReturnType<H["shell"]["spawn"]>
type Handle = Awaited<ReturnType<H["workspace"]["acquire"]>>
type Framework = "expo" | "react-native"
type Project = {
  id: string
  root: string
  name: string
  framework: Framework
  identity: string
  handle: Handle
  device: Binding
  boot?: string
}
type Server = {
  id: string
  project: Project
  port: number
  phase: "starting" | "ready" | "exited" | "failed" | "stopped"
  pid?: number
  child?: Child
  started: number
  output: string[]
  message?: string
}
export function detect(raw: string): { name: string; framework: Framework } {
  const p = JSON.parse(raw)
  const deps = { ...p.devDependencies, ...p.dependencies }
  const framework =
    typeof deps.expo === "string"
      ? "expo"
      : typeof deps["react-native"] === "string"
        ? "react-native"
        : null
  if (!framework)
    throw Error(
      "No Expo or React Native dependency in selected package.json; choose its application package",
    )
  return { name: typeof p.name === "string" ? p.name : "Mobile application", framework }
}
const valid = (p: number) => [8081, 8082, 8083, 8084].includes(p)
export class DevServers {
  private projects = new Map<string, Project>()
  private servers = new Map<string, Server>()
  private expoReceipts = new Map<string, Awaited<ReturnType<typeof openExpo>>>()
  private busy = new Set<string>()
  private projectPrep: ProjectPreparation
  private reverse = new Map<
    string,
    { serial: string; boot?: string; endpoint: string; runId: string; uncertain: boolean }
  >()
  private closed = false
  constructor(
    private h: H,
    private binding: (s: string) => Binding | undefined,
    private boot: (s: string) => string | undefined,
  ) {
    this.projectPrep = new ProjectPreparation(h)
  }
  private async exec(p: string, args: string[]) {
    if (this.closed) throw Error("Plugin inactive")
    const r = await admitted(
      () => this.h.shell.execute(p, { args, timeout: 15000 }),
      "shell:execute",
    )
    if (!r.success || r.code !== 0) throw Error(p + " failed (" + r.code + "): " + r.stderr)
    return r.stdout.trim()
  }
  private async identity(p: string) {
    try {
      return await this.exec("stat", ["-f", "%d:%i", p]).then((x) => {
        if (!/^\d+:\d+$/.test(x)) throw Error("not an inode")
        return x
      })
    } catch {
      return this.exec("stat", ["-c", "%d:%i", p]).then((x) => {
        if (!/^\d+:\d+$/.test(x)) throw Error("cannot identify checkout")
        return x
      })
    }
  }
  project(s: string) {
    const p = this.projects.get(s)
    return (
      p && {
        bindingId: p.id,
        root: p.root,
        name: p.name,
        framework: p.framework,
        device: p.device.id,
      }
    )
  }
  status(s: string) {
    const r = this.servers.get(s)
    return (
      r && {
        runId: r.id,
        phase: r.phase,
        ownsProcess: !!r.child,
        port: r.port,
        project: r.project.root,
        framework: r.project.framework,
        app: r.project.name,
        device: r.project.device.id,
        message: r.message,
        expiresAt: r.started + 600000,
        chunks: r.output.length,
      }
    )
  }
  logs(s: string, offset = 0) {
    const r = this.servers.get(s)
    if (!r) return null
    const start = Math.min(r.output.length, Math.max(0, Math.floor(offset)))
    const logs = r.output.slice(start, start + 16)
    return { runId: r.id, offset: start, nextOffset: start + logs.length, logs }
  }
  output(s: string) {
    return this.servers.get(s)?.output.join("") ?? ""
  }
  active(s: string) {
    const r = this.servers.get(s)
    return !!r?.child
  }
  async configure(s: string, path: string) {
    const d = this.binding(s)
    if (
      this.closed ||
      !d ||
      !s ||
      this.busy.has(s) ||
      this.active(s) ||
      this.preparationActive(s) ||
      this.reverse.has(s)
    )
      throw Error("Bind a device and stop the current development server first")
    const input = path.trim()
    if (
      !input.startsWith("/") ||
      input === "/" ||
      /[\0-\x1f\x7f]/.test(input) ||
      input.split("/").some((part) => part === ".." || part === ".")
    )
      throw Error("Choose an opened absolute app-package directory")
    this.busy.add(s)
    let handle: Handle | undefined
    try {
      handle = await this.h.workspace.acquire({ kind: "local-path", path: input })
      const root = await this.exec("realpath", [input])
      if (root !== handle.root) {
        await this.h.workspace.release(handle)
        handle = undefined
        handle = await this.h.workspace.acquire({ kind: "local-path", path: root })
      }
      if (handle.ephemeral || handle.origin !== "local-path" || handle.root !== root)
        throw Error("Host did not authorize this local package")
      const raw = await this.h.workspace.read(handle, "package.json")
      if (!raw) throw Error("Missing package.json")
      const framework = detect(raw)
      const p = {
        id: crypto.randomUUID(),
        root,
        ...framework,
        identity: await this.identity(root),
        handle,
        device: { ...d },
        boot: this.boot(s),
      }
      if (this.closed || this.binding(s)?.id !== d.id) throw Error("Selected device changed")
      const old = this.projects.get(s)
      this.projects.set(s, p)
      this.servers.delete(s)
      handle = undefined
      if (old) await this.h.workspace.release(old.handle)
      return this.project(s)
    } finally {
      this.busy.delete(s)
      if (handle) await this.h.workspace.release(handle)
    }
  }
  private async guard(s: string, p: Project) {
    if (
      this.closed ||
      this.projects.get(s) !== p ||
      this.binding(s)?.id !== p.device.id ||
      this.boot(s) !== p.boot
    )
      throw Error("Dev project or device binding changed")
    if (
      (await this.exec("realpath", [p.root])) !== p.root ||
      (await this.identity(p.root)) !== p.identity
    )
      throw Error("Checkout replaced/moved; confirm it again")
    const current = await this.h.workspace.read(p.handle, "package.json")
    if (!current || detect(current).framework !== p.framework)
      throw Error("Project framework changed; confirm again")
  }
  async start(s: string, port: number) {
    const p = this.projects.get(s)
    if (
      !p ||
      !valid(port) ||
      this.active(s) ||
      this.busy.has(s) ||
      this.closed ||
      this.preparationActive(s) ||
      this.reverse.has(s)
    )
      throw Error("Confirm a package and select an available Metro port")
    if (
      [...this.servers.values()].some(
        (v) =>
          !!v.child && (v.port === port || v.project.root === p.root),
      )
    )
      throw Error("A chat already owns this package or port")
    this.busy.add(s)
    let r: Server | undefined
    try {
      await this.guard(s, p)
      const bin = p.root + "/node_modules/.bin/" + p.framework
      const real = await this.exec("realpath", [bin])
      if (!real.startsWith(p.root + "/"))
        throw Error(
          "The installed CLI resolves outside this package. Choose an authorized project with local dependencies.",
        )
      const pre = await admitted(
        () =>
          this.h.shell.execute("lsof", {
            args: ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fp"],
            timeout: 3000,
          }),
        "shell:execute",
      )
      if (pre.code !== 1 || pre.stdout.trim() || pre.stderr.trim())
        throw Error("Metro port is occupied or unavailable; no external server will be reused")
      if (
        this.closed ||
        [...this.servers.values()].some(
          (v) =>
            !!v.child &&
            (v.port === port || v.project.root === p.root),
        )
      )
        throw Error("Dev server reservation changed")
      // Execute existing project-local binaries only. No npx/pnpm dlx, no dependency install.
      const args =
        p.framework === "expo"
          ? ["start", "--localhost", "--port", String(port)]
          : ["start", "--host", "127.0.0.1", "--port", String(port)]
      const child = this.h.shell.spawn(bin, args, {
        cwd: p.root,
        env: { CI: "1", EXPO_NO_TELEMETRY: "1" },
        timeout: 600000,
      })
      r = {
        id: crypto.randomUUID(),
        project: p,
        port,
        phase: "starting",
        child,
        started: Date.now(),
        output: [],
      }
      this.servers.set(s, r)
      const current = r
      const pump = async (stream: ReadableStream<string>) => {
        const reader = stream.getReader()
        try {
          for (;;) {
            const v = await reader.read()
            if (v.done) break
            current.output.push(v.value)
          }
        } finally {
          reader.releaseLock()
        }
      }
      void Promise.all([pump(child.stdout), pump(child.stderr), child.exited])
        .then(([, , code]) => {
          if (current.phase === "starting" || current.phase === "ready") {
            current.phase = code === 0 ? "exited" : "failed"
            current.message =
              "Process exited (" + code + "); host timeout/exit, reconnect explicitly"
          }
        })
        .catch((e) => {
          if (current.phase !== "stopped") {
            current.phase = "failed"
            current.message = String(e)
          }
        })
        .then(() => this.releaseChild(current))
      r.pid = await child.ready
      if (this.closed || this.servers.get(s) !== r || r.phase !== "starting")
        throw Error("Dev server did not stay running")
      // Check in background so a slow Metro build does not block the panel.
      void this.probe(s, r)
      return this.status(s)
    } catch (e) {
      if (r) {
        r.phase = "failed"
        r.message = String(e)
        await this.releaseChild(r)
      }
      throw e
    } finally {
      this.busy.delete(s)
    }
  }
  private async releaseChild(r: Server) {
    const child = r.child
    if (!child) return true
    try {
      await releaseOwnedChild(child)
      if (r.child === child) r.child = undefined
      return true
    } catch {
      r.phase = "failed"
      r.message = "Owned Metro process stop unconfirmed; retry Stop on this handle"
      return false
    }
  }
  private async probe(s: string, r: Server) {
    const end = Date.now() + 60000
    while (
      Date.now() < end &&
      this.servers.get(s) === r &&
      r.phase === "starting" &&
      !this.closed
    ) {
      try {
        const own = await admitted(
          () =>
            this.h.shell.execute("lsof", {
              args: ["-nP", "-a", "-p", String(r.pid), "-iTCP:" + r.port, "-sTCP:LISTEN", "-Fn"],
              timeout: 3000,
            }),
          "shell:execute",
        )
        if (own.success && own.code === 0) {
          const listeners = own.stdout.split(/\r?\n/).filter((v) => v.startsWith("n"))
          if (listeners.some((v) => !["n127.0.0.1:" + r.port, "n[::1]:" + r.port].includes(v)))
            throw Error("Dev server is not loopback-only; stopping this owned process")
          if (listeners.includes("n127.0.0.1:" + r.port)) {
            const res = await this.h.network.get<string>("http://127.0.0.1:" + r.port + "/status", {
              responseType: "text",
              timeout: 2500,
            })
            if (
              this.servers.get(s) === r &&
              r.phase === "starting" &&
              res.ok &&
              res.data.trim() === "packager-status:running"
            ) {
              r.phase = "ready"
              r.message = "Exact child port and Metro health verified; app connection not verified"
              return
            }
          }
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes("not loopback-only")) {
          r.phase = "failed"
          r.message = e.message
          await this.releaseChild(r)
          return
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2200))
    }
    if (r.phase === "starting") {
      r.phase = "failed"
      r.message =
        "Unable to verify owned Metro listener; process stopped instead of attaching to a stranger"
      await this.releaseChild(r)
    }
  }
  preparationActive(s: string) {
    const p = this.projects.get(s)
    return !!p && this.projectPrep.active(p.id)
  }
  preparationStatus(s: string) {
    const p = this.projects.get(s)
    return p && this.projectPrep.status(p.id)
  }
  private prepProject(p: Project): PrepareProject {
    return {
      bindingId: p.id,
      root: p.root,
      framework: p.framework,
      device: p.device,
      handle: p.handle,
    }
  }
  private prepGuard(s: string, p: Project, exclusive?: () => void) {
    return async () => {
      if (this.active(s) || this.reverse.has(s))
        throw Error("Stop the owned Metro and reverse mapping first")
      exclusive?.()
      await this.guard(s, p)
    }
  }
  async planPreparation(
    s: string,
    kind: ProjectPrepareKind,
    exclusive?: () => void,
    signal?: AbortSignal,
  ) {
    const p = this.projects.get(s)
    if (!p || this.busy.has(s) || this.active(s) || this.preparationActive(s))
      throw Error("Confirm an idle JS application package")
    this.busy.add(s)
    try {
      return await this.projectPrep.inspect(
        this.prepProject(p),
        kind,
        this.prepGuard(s, p, exclusive),
        signal,
      )
    } finally {
      this.busy.delete(s)
    }
  }
  async startPreparation(s: string, planId: string, exclusive?: () => void, signal?: AbortSignal) {
    const p = this.projects.get(s)
    if (!p || this.busy.has(s) || this.active(s) || this.preparationActive(s))
      throw Error("Confirm an idle JS application package")
    this.busy.add(s)
    try {
      return await this.projectPrep.start(
        planId,
        this.prepProject(p),
        this.prepGuard(s, p, exclusive),
        signal,
      )
    } finally {
      this.busy.delete(s)
    }
  }
  async cancelPreparation(s: string, runId: string) {
    const p = this.projects.get(s)
    if (!p) throw Error("No current JS project")
    return this.projectPrep.cancel(p.id, runId)
  }
  operationBusy(s: string) {
    return this.busy.has(s)
  }
  reverseStatus(s: string) {
    const r = this.reverse.get(s)
    return r ? { ...r } : null
  }
  private async reverseRows(serial: string, endpoint: string) {
    return (await this.exec("adb", ["-s", serial, "reverse", "--list"]))
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.at(-2) === endpoint)
  }
  async removeOwnedReverse(s: string) {
    const r = this.reverse.get(s)
    if (!r) return { status: "not-owned" }
    // adb has no mapping ownership token/CAS. A recorded creation receipt,
    // exact boot ID and exact endpoints are the strongest available evidence.
    if (
      this.boot(s) !== r.boot ||
      !r.boot ||
      (await this.exec("adb", [
        "-s",
        r.serial,
        "shell",
        "cat",
        "/proc/sys/kernel/random/boot_id",
      ])) !== r.boot
    )
      throw Error("Reverse mapping device continuity changed; leave it untouched for manual review")
    const rows = await this.reverseRows(r.serial, r.endpoint)
    if (!rows.length) {
      if (this.reverse.get(s) === r) this.reverse.delete(s)
      return { status: "already-absent", endpoint: r.endpoint }
    }
    if (rows.length !== 1 || rows[0].at(-1) !== r.endpoint || r.uncertain)
      throw Error("Reverse mapping no longer verified as owned; no removal; inspect manually")
    if (
      this.reverse.get(s) !== r ||
      (await this.exec("adb", [
        "-s",
        r.serial,
        "shell",
        "cat",
        "/proc/sys/kernel/random/boot_id",
      ])) !== r.boot
    )
      throw Error("Reverse mapping ownership changed")
    // Unknown mutation delivery cannot be retried automatically.
    if (this.reverse.get(s) !== r || r.uncertain)
      throw Error("Reverse cleanup already attempted; recheck instead of replay")
    r.uncertain = true
    await this.exec("adb", ["-s", r.serial, "reverse", "--remove", r.endpoint])
    const after = await this.reverseRows(r.serial, r.endpoint)
    if (after.length) throw Error("Reverse removal dispatched but absence unverified")
    if (this.reverse.get(s) === r) this.reverse.delete(s)
    return { status: "removed-verified", endpoint: r.endpoint }
  }
  async stop(s: string) {
    if (this.busy.has(s))
      throw Error("Wait for current Metro operation to finish; client dispatch is not undone")
    this.busy.add(s)
    try {
      const r = this.servers.get(s)
      const reverse = await this.removeOwnedReverse(s)
      if (!r?.child) return { reverse, stopped: false }
      if (!(await this.releaseChild(r))) throw Error(r.message)
      r.phase = "stopped"
      r.message = "Stopped the session's owned child; reverse: " + reverse.status
      return { reverse, stopped: true }
    } finally {
      this.busy.delete(s)
    }
  }
  async connectAndroid(s: string, b: Binding, internalExpo = false) {
    if (!internalExpo && this.busy.has(s)) throw Error("Wait for current Metro operation")
    if (!internalExpo) this.busy.add(s)
    try {
      return await this.connectExactAndroid(s, b)
    } finally {
      if (!internalExpo) this.busy.delete(s)
    }
  }
  private async connectExactAndroid(s: string, b: Binding) {
    const r = this.servers.get(s)
    if (b.platform !== "android" || !r?.pid || r.phase !== "ready" || r.project.device.id !== b.id)
      throw Error("Start and verify this device's Metro first")
    await this.guard(s, r.project)
    const own = await this.exec("lsof", [
      "-nP",
      "-a",
      "-p",
      String(r.pid),
      "-iTCP:" + r.port,
      "-sTCP:LISTEN",
      "-Fn",
    ])
    if (
      !own.split(/\r?\n/).includes("n127.0.0.1:" + r.port) ||
      this.servers.get(s) !== r ||
      r.phase !== "ready"
    )
      throw Error("Metro listener ownership changed")
    const endpoint = "tcp:" + r.port
    if (
      (await this.exec("adb", ["-s", b.id, "shell", "cat", "/proc/sys/kernel/random/boot_id"])) !==
      r.project.boot
    )
      throw Error("Emulator boot identity changed")
    const map = async () =>
      (await this.exec("adb", ["-s", b.id, "reverse", "--list"]))
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => parts.at(-2) === endpoint)
    const before = await map()
    if (before.length) {
      if (before.length === 1 && before[0].at(-1) === endpoint)
        return { mapped: true, existing: true, device: b.id, port: r.port, appConnected: false }
      throw Error("Existing device mapping is different; no change")
    }
    if (this.servers.get(s) !== r || r.phase !== "ready") throw Error("Dev server stopped")
    if (
      (await this.exec("adb", ["-s", b.id, "shell", "cat", "/proc/sys/kernel/random/boot_id"])) !==
      r.project.boot
    )
      throw Error("Emulator boot identity changed before mapping")
    if (this.servers.get(s) !== r || r.phase !== "ready") throw Error("Dev server stopped")
    const ownership = { serial: b.id, boot: r.project.boot, endpoint, runId: r.id, uncertain: true }
    this.reverse.set(s, ownership)
    await this.exec("adb", ["-s", b.id, "reverse", "--no-rebind", endpoint, endpoint])
    const after = await map()
    if (after.length !== 1 || after[0].at(-1) !== endpoint)
      throw Error("Reverse mapping dispatched but not confirmed; no retry")
    ownership.uncertain = false
    return {
      mapped: true,
      existing: false,
      device: b.id,
      port: r.port,
      appConnected: false,
      notice:
        "Confirmed session-created reverse mapping; explicit stop will check exact device and remove only this endpoint",
    }
  }
  async packageAdvice(s: string) {
    const p = this.projects.get(s)
    if (!p) throw Error("Confirm JS application package first")
    await this.guard(s, p)
    const raw = await this.h.workspace.read(p.handle, "package.json")
    if (!raw) throw Error("Missing package.json")
    const names = [
      "pnpm-lock.yaml",
      "yarn.lock",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "bun.lock",
      "bun.lockb",
    ]
    const found: string[] = []
    for (const f of names) {
      const r = await admitted(
        () => this.h.shell.execute("test", { args: ["-f", p.root + "/" + f], timeout: 2000 }),
        "shell:execute",
      )
      if (r.code === 0 && r.success) found.push(f)
    }
    return packageManager(JSON.parse(raw), found)
  }
  async expoConnect(
    s: string,
    runId: string,
    worktree: string,
    mode: ExpoMode,
    expectedApp?: string,
    signal?: AbortSignal,
  ) {
    const r = this.servers.get(s)
    if (
      !r ||
      r.phase !== "ready" ||
      r.project.framework !== "expo" ||
      r.id !== runId ||
      r.project.root !== worktree ||
      !r.pid ||
      this.busy.has(s)
    )
      throw Error("Start and confirm the exact Expo Metro run first")
    this.busy.add(s)
    try {
      const assertCurrent = async () => {
        await this.guard(s, r.project)
        if (this.servers.get(s) !== r || r.phase !== "ready")
          throw Error("Expo run changed/stopped")
        const own = await this.exec("lsof", [
          "-nP",
          "-a",
          "-p",
          String(r.pid),
          "-iTCP:" + r.port,
          "-sTCP:LISTEN",
          "-Fn",
        ])
        const listeners = own.split(/\r?\n/).filter((v) => v.startsWith("n"))
        if (
          !listeners.includes("n127.0.0.1:" + r.port) ||
          listeners.some((v) => !["n127.0.0.1:" + r.port, "n[::1]:" + r.port].includes(v))
        )
          throw Error("Exact loopback server ownership not confirmed")
      }
      const receipt = await openExpo(
        this.h,
        { runId: r.id, root: r.project.root, port: r.port, device: r.project.device },
        mode,
        expectedApp,
        assertCurrent,
        () => this.connectAndroid(s, r.project.device, true),
        signal,
      )
      this.expoReceipts.set(s, receipt)
      return receipt
    } finally {
      this.busy.delete(s)
    }
  }
  expoReceipt(s: string, runId: string) {
    const r = this.servers.get(s),
      receipt = this.expoReceipts.get(s)
    if (
      !r ||
      r.phase !== "ready" ||
      r.id !== runId ||
      receipt?.runId !== runId ||
      receipt.worktree !== r.project.root
    )
      throw Error("Open Expo on the current exact server before verifying a project marker")
    return receipt
  }
  async releaseAsync(s: string) {
    this.checkRelease(s)
    const p = this.projects.get(s)
    if (p && !(await this.h.workspace.release(p.handle)))
      throw Error("JS workspace release unverified")
    if (this.projects.get(s) !== p) throw Error("JS workspace changed during release")
    this.projects.delete(s)
    this.servers.delete(s)
    this.expoReceipts.delete(s)
    return { released: !!p }
  }
  checkRelease(s: string) {
    if (this.active(s) || this.busy.has(s) || this.preparationActive(s) || this.reverse.has(s))
      throw Error("Stop the session's Metro, preparation and owned reverse mapping first")
  }
  release(s: string) {
    this.checkRelease(s)
    const p = this.projects.get(s)
    if (p) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.delete(s)
    this.servers.delete(s)
    this.expoReceipts.delete(s)
  }
  dispose() {
    this.closed = true
    void this.projectPrep.dispose().catch(() => {})
    for (const r of this.servers.values()) void r.child?.dispose().catch(() => {})
    for (const p of this.projects.values()) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.clear()
    this.servers.clear()
  }
}
