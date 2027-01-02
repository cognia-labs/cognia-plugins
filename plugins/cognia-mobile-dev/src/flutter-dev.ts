import { releaseOwnedChild } from "./owned-child"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
import { parseDocument } from "yaml"
import { admitted } from "./admission"
type Host = Pick<PluginContext, "shell" | "workspace">
type Handle = Awaited<ReturnType<Host["workspace"]["acquire"]>>
type Child = ReturnType<Host["shell"]["spawn"]>
type Project = {
  id: string
  root: string
  entry: string
  flavor: string
  identity: string
  handle: Handle
  device: Binding
  boot?: string
}
type Phase = "preparing" | "prepared" | "starting" | "running" | "stopped" | "exited" | "failed"
type Pending = {
  id: number
  method: "app.restart" | "app.stop"
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
  uncertain: boolean
}
type Run = {
  id: string
  project: Project
  phase: Phase
  child?: Child
  pid?: number
  appId?: string
  startedAt: number
  logs: string[]
  message?: string
  pending?: Pending
  lastResult?: unknown
}
export function detectFlutter(raw: string) {
  const doc = parseDocument(raw)
  if (doc.errors.length) throw Error("Invalid pubspec.yaml")
  const p = doc.toJS({ maxAliasCount: 100 })
  if (!p || typeof p.name !== "string" || p.dependencies?.flutter?.sdk !== "flutter")
    throw Error("Select a Flutter application package (pubspec declares Flutter SDK)")
  return p.name as string
}
function entryPath(s: string) {
  if (
    !s.endsWith(".dart") ||
    s
      .split("/")
      .some((v) => !v || v === "." || v === ".." || /[\0-\x1f\x7f\\]/.test(v) || v.startsWith("-"))
  )
    throw Error("Select a relative Dart entrypoint inside the package")
  return s
}
function redact(text: string) {
  return text.replace(
    /((?:wss?|https?):\/\/(?:127\.0\.0\.1|localhost):\d+\/)[A-Za-z0-9_\-=]{6,}(?=[/\s]|$)/g,
    "$1[redacted]",
  )
}
export class FlutterDevelopment {
  private projects = new Map<string, Project>()
  private runs = new Map<string, Run>()
  private busy = new Set<string>()
  private closed = false
  private seq = 0
  constructor(
    private h: Host,
    private device: (s: string) => Binding | undefined,
    private boot: (s: string) => string | undefined,
  ) {}
  private async exec(p: string, args: string[]) {
    const r = await admitted(
      () => this.h.shell.execute(p, { args, timeout: 20000 }),
      "shell:execute",
    )
    if (!r.success || r.code !== 0) throw Error(p + " failed (" + r.code + "): " + redact(r.stderr))
    return r.stdout.trim()
  }
  private async identity(p: string) {
    try {
      const x = await this.exec("stat", ["-f", "%d:%i", p])
      if (/^\d+:\d+$/.test(x)) return x
    } catch {}
    const x = await this.exec("stat", ["-c", "%d:%i", p])
    if (!/^\d+:\d+$/.test(x)) throw Error("Cannot verify checkout identity")
    return x
  }
  project(s: string) {
    const p = this.projects.get(s)
    return (
      p && { bindingId: p.id, root: p.root, entry: p.entry, flavor: p.flavor, device: p.device.id }
    )
  }
  status(s: string) {
    const r = this.runs.get(s)
    return (
      r && {
        runId: r.id,
        phase: r.phase,
        ownsProcess: !!r.child,
        root: r.project.root,
        device: r.project.device.id,
        entry: r.project.entry,
        flavor: r.project.flavor,
        daemonAppId: r.appId,
        expiresAt: r.startedAt + 600000,
        message: r.message,
        pending: r.pending ? { method: r.pending.method, uncertain: r.pending.uncertain } : null,
        lastResult: r.lastResult,
        chunks: r.logs.length,
      }
    )
  }
  output(s: string) {
    return this.runs.get(s)?.logs.join("") ?? ""
  }
  logs(s: string, offset = 0) {
    const r = this.runs.get(s)
    if (!r) return null
    const i = Math.max(0, Math.min(r.logs.length, Math.floor(offset)))
    const logs = r.logs.slice(i, i + 16)
    return { runId: r.id, offset: i, nextOffset: i + logs.length, logs }
  }
  active(s: string) {
    return !!this.runs.get(s)?.child
  }
  async configure(s: string, root: string, entry: string, flavor: string) {
    const d = this.device(s)
    root = root.trim().replace(/\/+$/, "")
    entry = entryPath(entry.trim())
    flavor = flavor.trim()
    if (!d || this.closed || this.active(s) || this.busy.has(s))
      throw Error("Bind a device and stop existing Flutter work")
    if (
      !root.startsWith("/") ||
      !root ||
      root.split("/").some((v) => v === "." || v === "..") ||
      /[\0-\x1f\x7f]/.test(root) ||
      (flavor && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(flavor))
    )
      throw Error("Choose an opened application directory and optional exact flavor")
    this.busy.add(s)
    let handle: Handle | undefined
    try {
      handle = await this.h.workspace.acquire({ kind: "local-path", path: root })
      const canonical = await this.exec("realpath", [root])
      if (canonical !== handle.root) {
        await this.h.workspace.release(handle)
        handle = undefined
        handle = await this.h.workspace.acquire({ kind: "local-path", path: canonical })
      }
      if (handle.ephemeral || handle.origin !== "local-path" || handle.root !== canonical)
        throw Error("Host did not authorize the exact Flutter package")
      const raw = await this.h.workspace.read(handle, "pubspec.yaml")
      if (!raw) throw Error("Missing pubspec.yaml")
      detectFlutter(raw)
      if (!(await this.exec("realpath", [canonical + "/" + entry])).startsWith(canonical + "/"))
        throw Error("Dart entrypoint escapes package")
      const p: Project = {
        id: crypto.randomUUID(),
        root: canonical,
        entry,
        flavor,
        identity: await this.identity(canonical),
        handle,
        device: { ...d },
        boot: this.boot(s),
      }
      if (this.closed || this.device(s)?.id !== d.id) throw Error("Device selection changed")
      const old = this.projects.get(s)
      this.projects.set(s, p)
      this.runs.delete(s)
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
      this.device(s)?.id !== p.device.id ||
      this.boot(s) !== p.boot
    )
      throw Error("Flutter package/device binding changed")
    if (
      (await this.exec("realpath", [p.root])) !== p.root ||
      (await this.identity(p.root)) !== p.identity
    )
      throw Error("Flutter package replaced; confirm again")
    if (
      p.device.platform === "android" &&
      (await this.exec("adb", [
        "-s",
        p.device.id,
        "shell",
        "cat",
        "/proc/sys/kernel/random/boot_id",
      ])) !== p.boot
    )
      throw Error("Emulator boot identity changed")
    if (p.device.platform === "ios") {
      const list = JSON.parse(
        await this.exec("xcrun", ["simctl", "list", "devices", "booted", "--json"]),
      )
      if (
        !Object.values(list.devices ?? {}).some(
          (rows) =>
            Array.isArray(rows) &&
            rows.some(
              (v) =>
                v?.state === "Booted" &&
                v.isAvailable === true &&
                String(v.udid).toLowerCase() === p.device.id,
            ),
        )
      )
        throw Error("Selected iOS simulator no longer running")
    }
  }
  private log(r: Run, text: string) {
    if (text) r.logs.push(redact(text))
  }
  private failPending(r: Run, message: string) {
    if (r.pending) {
      clearTimeout(r.pending.timer)
      if (!r.pending.uncertain) r.pending.reject(Error(message))
      r.pending = undefined
    }
  }
  private event(r: Run, j: any) {
    if (j === null || typeof j !== "object") return
    const matching = r.pending
    if (typeof j.id === "number" && matching && matching.id === j.id) {
      const p = matching
      r.pending = undefined
      clearTimeout(p.timer)
      if (j.error) {
        r.lastResult = { method: p.method, confirmed: false, reason: "daemon error" }
        if (!p.uncertain) p.reject(Error("Flutter daemon rejected " + p.method))
        return
      }
      const result = j.result
      const ok = p.method === "app.restart" ? result?.code === 0 : result === true
      r.lastResult = {
        method: p.method,
        confirmed: ok,
        response:
          p.method === "app.restart"
            ? {
                code: result?.code,
                message: typeof result?.message === "string" ? redact(result.message) : undefined,
              }
            : result,
      }
      if (!p.uncertain) {
        if (ok) p.resolve(r.lastResult)
        else p.reject(Error("Flutter daemon did not confirm " + p.method))
      }
      return
    }
    const p = j.params
    if (j.event === "app.start") {
      if (r.phase !== "starting") return
      if (
        !p ||
        typeof p.appId !== "string" ||
        !p.appId ||
        String(p.deviceId).toLowerCase() !== r.project.device.id.toLowerCase() ||
        p.directory !== r.project.root ||
        p.launchMode !== "run" ||
        p.mode !== "debug"
      ) {
        r.phase = "failed"
        r.message =
          "Flutter daemon announced unexpected device, project or mode; owned process stopped"
        void this.releaseChild(r)
        return
      }
      r.appId = p.appId
      r.message = "Flutter app starting; awaiting matching app.started"
    } else if (j.event === "app.started") {
      if (r.phase === "starting" && r.appId && p?.appId === r.appId) {
        r.phase = "running"
        r.message = "Flutter daemon confirmed app start; business UI not verified"
      }
    } else if (j.event === "app.stop" && r.appId && p?.appId === r.appId) {
      r.phase = "stopped"
      r.message = "Flutter daemon reported app stopped"
    } else if (j.event === "app.log" && p?.appId === r.appId && typeof p.log === "string")
      this.log(r, p.log + "\n")
    else if (j.event === "daemon.logMessage" && typeof p?.message === "string")
      this.log(r, p.message + "\n")
    else if (j.event === "app.progress" && p?.appId === r.appId && typeof p.message === "string")
      this.log(r, p.message + "\n")
    // Never expose app.debugPort/wsUri authentication capabilities as logs.
  }
  private async consume(r: Run, stream: ReadableStream<string>, machine: boolean) {
    const reader = stream.getReader()
    let carry = ""
    try {
      for (;;) {
        const v = await reader.read()
        if (v.done) break
        if (!machine) {
          this.log(r, v.value)
          continue
        }
        carry += v.value
        for (;;) {
          const newline = carry.indexOf("\n")
          if (newline < 0) break
          const line = carry.slice(0, newline).replace(/\r$/, "")
          carry = carry.slice(newline + 1)
          let parsed: unknown
          try {
            parsed = JSON.parse(line)
          } catch {
            /* plain diagnostic */
          }
          if (Array.isArray(parsed)) for (const item of parsed) this.event(r, item)
          else if (line) this.log(r, line + "\n")
        }
      }
      if (carry.trim()) {
        let parsed: unknown
        try {
          parsed = JSON.parse(carry)
        } catch {}
        if (Array.isArray(parsed)) for (const item of parsed) this.event(r, item)
        else this.log(r, carry)
      }
    } finally {
      reader.releaseLock()
    }
  }
  async start(s: string, prepare = false) {
    const p = this.projects.get(s)
    if (
      !p ||
      this.closed ||
      this.active(s) ||
      this.busy.has(s) ||
      [...this.runs.values()].some(
        (r) => !!r.child && r.project.root === p.root,
      )
    )
      throw Error("Confirm a Flutter app package and stop existing work")
    this.busy.add(s)
    let r: Run | undefined
    try {
      await this.guard(s, p)
      if (!prepare) {
        const marker = await this.h.workspace
          .read(p.handle, ".dart_tool/package_config.json")
          .catch(() => null)
        if (!marker) throw Error("Flutter dependencies not prepared; run explicit pub get first")
        if (!(await this.exec("realpath", [p.root + "/" + p.entry])).startsWith(p.root + "/"))
          throw Error("Dart entrypoint changed outside bound package")
      }
      if (
        this.closed ||
        [...this.runs.values()].some(
          (v) =>
            !!v.child && v.project.root === p.root,
        )
      )
        throw Error("Flutter package reservation changed")
      let exactDevice = p.device.id
      if (!prepare) {
        const devices = JSON.parse(await this.exec("flutter", ["devices", "--machine"]))
        if (!Array.isArray(devices)) throw Error("Unexpected Flutter device list")
        const matches = devices.filter(
          (v) =>
            typeof v?.id === "string" &&
            v.id.toLowerCase() === p.device.id.toLowerCase() &&
            v.isSupported === true,
        )
        if (matches.length !== 1) throw Error("Flutter cannot identify selected supported device")
        exactDevice = matches[0].id
        await this.guard(s, p)
      }
      const args = prepare
        ? ["pub", "get"]
        : [
            "run",
            "--machine",
            "--no-pub",
            "--debug",
            "-d",
            exactDevice,
            "--target",
            p.entry,
            ...(p.flavor ? ["--flavor", p.flavor] : []),
          ]
      const child = this.h.shell.spawn("flutter", args, {
        cwd: p.root,
        env: { CI: "true", FLUTTER_SUPPRESS_ANALYTICS: "true" },
        timeout: 600000,
      })
      r = {
        id: crypto.randomUUID(),
        project: p,
        phase: prepare ? "preparing" : "starting",
        child,
        startedAt: Date.now(),
        logs: [],
      }
      this.runs.set(s, r)
      const current = r
      void Promise.all([
        this.consume(current, child.stdout, !prepare),
        this.consume(current, child.stderr, false),
        child.exited,
      ])
        .then(([, , code]) => {
          if (current.phase === "preparing") {
            current.phase = code === 0 ? "prepared" : "failed"
            current.message = "flutter pub get exited " + code
          } else if (current.phase === "starting" || current.phase === "running") {
            current.phase = code === 0 ? "exited" : "failed"
            current.message = "Flutter process exited (" + code + "); app state may remain"
          }
        })
        .catch((e) => {
          if (current.phase !== "stopped") {
            current.phase = "failed"
            current.message = String(e)
          }
        })
        .then(async () => {
          this.failPending(current, "Flutter process receipt ended before confirming command")
          await this.releaseChild(current)
        })
      r.pid = await child.ready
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
  private async releaseChild(r: Run) {
    const child = r.child
    if (!child) return true
    try {
      await releaseOwnedChild(child)
      if (r.child === child) r.child = undefined
      return true
    } catch {
      r.phase = "failed"
      r.message = "Owned Flutter process stop unconfirmed; retry Stop on this handle"
      return false
    }
  }
  private async request(
    r: Run,
    method: "app.restart" | "app.stop",
    fullRestart = false,
    timeout = 45000,
  ) {
    if (!r.child || !r.appId || r.phase !== "running" || r.pending)
      throw Error(
        "No confirmed idle Flutter daemon app; an earlier command may still be outstanding",
      )
    const id = ++this.seq
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (r.pending?.id === id) {
          r.pending.uncertain = true
          r.lastResult = { method, confirmed: false, reason: "reply timeout" }
          reject(
            Error(
              "Flutter command dispatched but response not confirmed; no retry until late reply or stop",
            ),
          )
        }
      }, timeout)
      r.pending = { id, method, resolve, reject, timer, uncertain: false }
    })
    void response.catch(() => {})
    // A command is issued once. A failed write has uncertain delivery too.
    const writer = r.child.stdin.getWriter()
    try {
      await writer.write(
        JSON.stringify([
          {
            id,
            method,
            params: {
              appId: r.appId,
              ...(method === "app.restart" ? { fullRestart, reason: "manual" } : {}),
            },
          },
        ]) + "\n",
      )
    } catch (e) {
      const request = (r as Run).pending
      if (request?.id === id) {
        clearTimeout(request.timer)
        request.uncertain = true
        request.reject(Error("Flutter command delivery unknown; no retry"))
        r.lastResult = { method, confirmed: false, reason: "write error" }
      }
    } finally {
      writer.releaseLock()
    }
    return response
  }
  async restart(s: string, runId: string, fullRestart: boolean) {
    const r = this.runs.get(s)
    if (!r || r.id !== runId) throw Error("Select this chat's current Flutter run")
    await this.guard(s, r.project)
    return this.request(r, "app.restart", fullRestart)
  }
  async stop(s: string) {
    const r = this.runs.get(s)
    if (!r || !this.active(s)) return null
    let confirmed = false
    if (r.phase === "running" && !r.pending) {
      try {
        await this.guard(s, r.project)
        await this.request(r, "app.stop", false, 8000)
        confirmed = true
      } catch {
        /* Stop owned child, not an arbitrary app or device. */
      }
    }
    this.failPending(r, "Flutter process stopping before confirmation")
    if (!(await this.releaseChild(r))) throw Error(r.message)
    r.phase = "stopped"
    r.message = confirmed
      ? "Flutter daemon confirmed app.stop"
      : "Owned process stopped; app state not confirmed"
    return { processStopped: true, appStopConfirmed: confirmed }
  }
  operationBusy(s: string) {
    return this.busy.has(s) || !!this.runs.get(s)?.pending
  }
  async releaseAsync(s: string) {
    this.checkRelease(s)
    const p = this.projects.get(s)
    if (p && !(await this.h.workspace.release(p.handle)))
      throw Error("Flutter workspace release unverified")
    if (this.projects.get(s) !== p) throw Error("Flutter workspace changed during release")
    this.projects.delete(s)
    this.runs.delete(s)
    return { released: !!p }
  }
  checkRelease(s: string) {
    if (this.active(s) || this.busy.has(s))
      throw Error("Stop Flutter preparation/run before release")
  }
  release(s: string) {
    this.checkRelease(s)
    const p = this.projects.get(s)
    if (p) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.delete(s)
    this.runs.delete(s)
  }
  dispose() {
    this.closed = true
    for (const r of this.runs.values()) {
      this.failPending(r, "Plugin disposed")
      void r.child?.dispose().catch(() => {})
    }
    for (const p of this.projects.values()) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.clear()
    this.runs.clear()
  }
}
