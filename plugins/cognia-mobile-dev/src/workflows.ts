import {
  validateVariant,
  variantTask,
  gradleCandidates,
  xcodeSchemes,
  parseApkMetadata,
  chooseApk,
  effectiveDensity,
  swiftEvidence,
} from "./native-project"
import { admitted } from "./admission"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"

type Host = Pick<PluginContext, "shell" | "workspace" | "network">
type Handle = Awaited<ReturnType<Host["workspace"]["acquire"]>>
type Child = ReturnType<Host["shell"]["spawn"]>
export type Form = {
  root: string
  directory: string
  target: string
  scheme: string
  appId: string
  variant?: string
  delivery?: "apk" | "bundle"
  moduleDirectory?: string
}
type Project = Form & {
  bindingId: string
  native: string
  identity: string
  nativeIdentity: string
  device: Binding
  boot: string
  handle: Handle
}
type State = "running" | "verified" | "launched-unverified" | "failed" | "cancelled"
type Stage = "checking" | "building" | "artifact" | "installing" | "launching" | "verifying"
type PreparationKind = "spm" | "pods" | "pods-locked" | "gradle"
type Preparation = {
  id: string
  project: Project
  kind: PreparationKind
  state: "running" | "prepared" | "failed" | "cancelled"
  logs: string[]
  omitted: number
  abort: AbortController
  message?: string
  done?: Promise<void>
}
type Job = {
  id: string
  state: State
  stage: Stage
  project: Project
  logs: string[]
  omitted: number
  evidence?: string
  artifact?: string
  pid?: string
  executable?: string
  component?: string
  abort: AbortController
  done?: Promise<void>
}
const app = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/
const safeName = /^[A-Za-z0-9_][A-Za-z0-9_. +()-]*$/
export function relative(s: string) {
  if (s === "." || s === "") return "."
  if (s.split("/").some((x) => !safeName.test(x) || x === "." || x === ".."))
    throw Error("Use a relative project path without traversal or options")
  return s
}
function absolute(s: string) {
  if (
    !s.startsWith("/") ||
    s === "/" ||
    s.split("/").some((x) => x === "." || x === "..") ||
    /[\0-\x1f\x7f]/.test(s)
  )
    throw Error("Choose an absolute, opened local worktree")
  return s.replace(/\/+$/, "")
}
function inside(base: string, p: string) {
  if (!p.startsWith(base + "/")) throw Error("Resolved path escapes the selected directory")
  return p
}
function detail(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
function clean(s: string) {
  return s
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/(Bearer\s+)[\w+/=.-]+/gi, "$1[redacted]")
    .replace(
      /(\b(?:password|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
}
function assertLive(signal: AbortSignal) {
  if (signal.aborted)
    throw Error("Cancelled; previously dispatched installs or launches are not undone")
}
export function androidOutput(raw: string, appId: string) {
  const x = JSON.parse(raw)
  const e = x.elements
  if (
    x.variantName !== "debug" ||
    x.applicationId !== appId ||
    !Array.isArray(e) ||
    e.length !== 1 ||
    e[0]?.filters?.length ||
    !safeName.test(e[0]?.outputFile ?? "") ||
    !e[0].outputFile.endsWith(".apk")
  )
    throw Error(
      "Expected one standalone debug APK for the selected application ID; splits/flavors are not installed",
    )
  return e[0].outputFile as string
}
export function iosProduct(raw: string, appId: string) {
  const rows = JSON.parse(raw)
  if (!Array.isArray(rows)) throw Error("Invalid Xcode build settings")
  const apps = rows
    .map((row) => row.buildSettings)
    .filter(
      (x) =>
        x?.PRODUCT_BUNDLE_IDENTIFIER === appId &&
        x.WRAPPER_EXTENSION === "app" &&
        x.PLATFORM_NAME === "iphonesimulator",
    )
  if (
    apps.length !== 1 ||
    typeof apps[0].WRAPPER_NAME !== "string" ||
    !safeName.test(apps[0].WRAPPER_NAME) ||
    !apps[0].WRAPPER_NAME.endsWith(".app") ||
    typeof apps[0].EXECUTABLE_NAME !== "string" ||
    !safeName.test(apps[0].EXECUTABLE_NAME)
  )
    throw Error("Scheme does not resolve to exactly one matching simulator app")
  return { name: String(apps[0].WRAPPER_NAME), executable: String(apps[0].EXECUTABLE_NAME) }
}
export class Workflows {
  private projects = new Map<string, Project>()
  private jobs = new Map<string, Job>()
  private preparations = new Map<string, Preparation>()
  private configuring = new Set<string>()
  private closed = false
  constructor(
    private h: Host,
    private device: (s: string) => Binding | undefined,
    private knownBoot: (s: string) => string | undefined = () => undefined,
  ) {}
  rootHint() {
    return this.h.workspace.getActiveRoot() ?? ""
  }
  project(s: string) {
    const p = this.projects.get(s)
    return (
      p && {
        bindingId: p.bindingId,
        root: p.root,
        directory: p.directory,
        target: p.target,
        scheme: p.scheme,
        variant: p.variant ?? "debug",
        delivery: p.delivery ?? "apk",
        moduleDirectory: p.moduleDirectory ?? "",
        appId: p.appId,
        device: p.device.id,
      }
    )
  }
  snapshot(s: string, includeLogs = true) {
    const j = this.jobs.get(s)
    return (
      j && {
        id: j.id,
        state: j.state,
        stage: j.stage,
        appId: j.project.appId,
        device: j.project.device.id,
        root: j.project.root,
        artifact: j.artifact,
        evidence: j.evidence,
        omittedLogChunks: j.omitted,
        logs: includeLogs ? [...j.logs] : [],
      }
    )
  }
  logPage(s: string, offset = 0) {
    const j = this.jobs.get(s)
    if (!j) return null
    const start = Math.min(j.logs.length, Math.max(j.omitted, Math.floor(offset)) - j.omitted)
    const logs = j.logs.slice(start, start + 16)
    return {
      runId: j.id,
      state: j.state,
      stage: j.stage,
      firstRetainedOffset: j.omitted,
      nextOffset: start + j.omitted + logs.length,
      logs,
    }
  }
  prepLogPage(s: string, offset = 0) {
    const j = this.preparations.get(s)
    if (!j) return null
    const start = Math.min(j.logs.length, Math.max(j.omitted, Math.floor(offset)) - j.omitted)
    const logs = j.logs.slice(start, start + 16)
    return {
      runId: j.id,
      state: j.state,
      kind: j.kind,
      message: j.message,
      firstRetainedOffset: j.omitted,
      nextOffset: start + j.omitted + logs.length,
      logs,
    }
  }
  private async exec(program: string, args: string[], cwd?: string, signal?: AbortSignal) {
    const r = await admitted(
      () => this.h.shell.execute(program, { args, timeout: 45000, ...(cwd ? { cwd } : {}) }),
      "shell:execute",
      signal,
    )
    if (!r.success || r.code !== 0)
      throw Error(program + " failed (" + r.code + "): " + clean(r.stderr || r.stdout))
    return r.stdout.trim()
  }
  private real(path: string) {
    return this.exec("realpath", [path])
  }
  private async identity(path: string) {
    try {
      return await this.exec("stat", ["-f", "%d:%i", path]).then((v) => {
        if (!/^\d+:\d+$/.test(v)) throw Error()
        return v
      })
    } catch {
      return this.exec("stat", ["-c", "%d:%i", path]).then((v) => {
        if (!/^\d+:\d+$/.test(v)) throw Error("Cannot identify checkout")
        return v
      })
    }
  }
  private async incarnation(d: Binding) {
    if (d.platform === "android") {
      const boot = await this.exec("adb", [
        "-s",
        d.id,
        "shell",
        "cat",
        "/proc/sys/kernel/random/boot_id",
      ])
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(boot))
        throw Error("Cannot verify emulator boot identity")
      return boot
    }
    const list = JSON.parse(
      await this.exec("xcrun", ["simctl", "list", "devices", "booted", "--json"]),
    )
    if (
      !Object.values(list.devices ?? {}).some(
        (rows) =>
          Array.isArray(rows) &&
          rows.some(
            (x) =>
              x?.isAvailable === true &&
              x.state === "Booted" &&
              String(x.udid).toLowerCase() === d.id,
          ),
      )
    )
      throw Error("Chosen simulator is no longer booted")
    return d.id
  }
  async configure(s: string, f: Form) {
    const d = this.device(s)
    if (
      this.closed ||
      !d ||
      !s ||
      this.configuring.has(s) ||
      this.jobs.get(s)?.state === "running" ||
      this.preparations.get(s)?.state === "running"
    )
      throw Error("Bind a device and wait for the current operation")
    this.configuring.add(s)
    let handle: Handle | undefined
    try {
      const root = absolute(f.root.trim())
      const directory = relative(f.directory.trim())
      const target = f.target.trim(),
        scheme = f.scheme.trim(),
        appId = f.appId.trim()
      if (!app.test(appId)) throw Error("Invalid application identifier")
      if (d.platform === "ios") {
        if (
          relative(target) === "." ||
          !/\.(xcodeproj|xcworkspace)$/.test(target) ||
          !safeName.test(scheme)
        )
          throw Error("Select an Xcode project/workspace and scheme")
      } else if (
        !/^:[A-Za-z_]\w*(?::[A-Za-z_]\w*)*$/.test(target) ||
        !/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)+$/.test(appId)
      )
        throw Error("Use a Gradle module such as :app and its debug application ID")
      // Authorize the canonical path, never just a lexical symlink beneath an opened folder.
      handle = await this.h.workspace.acquire({ kind: "local-path", path: root })
      const canonical = absolute(await this.real(root))
      if (canonical !== root) {
        await this.h.workspace.release(handle)
        handle = undefined
        handle = await this.h.workspace.acquire({ kind: "local-path", path: canonical })
      }
      if (handle.root !== canonical || handle.origin !== "local-path" || handle.ephemeral)
        throw Error("Host did not authorize this exact local checkout")
      const native =
        directory === "."
          ? canonical
          : inside(canonical, await this.real(canonical + "/" + directory))
      const p = {
        bindingId: crypto.randomUUID(),
        root: canonical,
        directory,
        target,
        scheme,
        appId,
        variant: d.platform === "android" ? validateVariant(f.variant ?? "debug") : undefined,
        delivery:
          d.platform === "android"
            ? f.delivery === "bundle"
              ? ("bundle" as const)
              : ("apk" as const)
            : undefined,
        moduleDirectory:
          d.platform === "android" && f.moduleDirectory?.trim()
            ? relative(f.moduleDirectory.trim())
            : undefined,
        native,
        identity: await this.identity(canonical),
        nativeIdentity: await this.identity(native),
        device: { ...d },
        boot: await this.incarnation(d),
        handle,
      }
      if (d.platform === "android" && this.knownBoot(s) && this.knownBoot(s) !== p.boot)
        throw Error("Emulator restarted after it was selected; release and bind again")
      const current = this.device(s)
      if (this.closed || !current || current.id !== d.id || current.platform !== d.platform)
        throw Error("Device changed during configuration")
      await this.checkedInput(p)
      if (this.closed || this.device(s)?.id !== d.id) throw Error("Binding changed")
      const old = this.projects.get(s)
      this.projects.set(s, p)
      this.jobs.delete(s)
      this.preparations.delete(s)
      handle = undefined
      if (old) await this.h.workspace.release(old.handle)
      return this.project(s)
    } finally {
      this.configuring.delete(s)
      if (handle) await this.h.workspace.release(handle)
    }
  }
  private async checkedInput(p: Project) {
    const path = p.native + "/" + (p.device.platform === "android" ? "gradlew" : p.target)
    return inside(p.native, await this.real(path))
  }
  private async guard(s: string, p: Project, signal: AbortSignal) {
    assertLive(signal)
    const d = this.device(s)
    if (
      this.closed ||
      this.projects.get(s) !== p ||
      !d ||
      d.id !== p.device.id ||
      d.platform !== p.device.platform
    )
      throw Error("Chat/device/project binding changed")
    if (
      (await this.identity(p.root)) !== p.identity ||
      (p.root !== p.native && (await this.identity(p.native)) !== p.nativeIdentity) ||
      (await this.real(p.native)) !== p.native
    )
      throw Error("Checkout replaced or moved; explicitly bind it again")
    if ((await this.incarnation(d)) !== p.boot)
      throw Error("Emulator restarted or serial was reused; bind again")
    assertLive(signal)
  }
  private log(j: Pick<Job, "logs" | "omitted">, s: string) {
    const v = clean(s)
    if (!v) return
    j.logs.push(v)
    // Retain complete run output; Agent requests page through it.
  }
  private async pump(j: Pick<Job, "logs" | "omitted">, stream: ReadableStream<string>) {
    const r = stream.getReader()
    try {
      for (;;) {
        const v = await r.read()
        if (v.done) return
        this.log(j, v.value)
      }
    } finally {
      r.releaseLock()
    }
  }
  private async build(
    j: Pick<Job, "project" | "abort" | "logs" | "omitted">,
    program: string,
    args: string[],
  ) {
    const child: Child = this.h.shell.spawn(program, args, {
      cwd: j.project.native,
      timeout: 600000,
      signal: j.abort.signal,
    })
    // Start consuming immediately: filling either pipe must not deadlock a build.
    try {
      const [, , code] = await Promise.all([
        child.ready,
        Promise.all([this.pump(j, child.stdout), this.pump(j, child.stderr)]),
        child.exited,
      ])
      assertLive(j.abort.signal)
      if (code !== 0)
        throw Error("Build exited " + code + " (or reached the host time limit); see build output")
    } finally {
      await child.dispose()
    }
  }
  start(s: string) {
    const p = this.projects.get(s)
    if (!p || this.closed || this.configuring.has(s))
      throw Error("Confirm the project in this chat first")
    if (this.jobs.get(s)?.state === "running" || this.preparations.get(s)?.state === "running")
      throw Error("A build or preparation is already in progress")
    if (
      [...this.jobs.values(), ...this.preparations.values()].some(
        (j) => j.state === "running" && j.project.native === p.native,
      )
    )
      throw Error("This checkout already has a build in progress")
    const j: Job = {
      id: crypto.randomUUID(),
      state: "running",
      stage: "checking",
      project: p,
      logs: [],
      omitted: 0,
      abort: new AbortController(),
    }
    this.jobs.set(s, j)
    j.done = this.pipeline(s, j).catch((e) => {
      j.state = j.abort.signal.aborted ? "cancelled" : "failed"
      j.evidence = detail(e)
      if (["installing", "launching", "verifying"].includes(j.stage))
        j.evidence += ". The last device command may have taken effect; check before repeating."
    })
    return j.id
  }
  wait(s: string) {
    return this.jobs.get(s)?.done
  }
  cancel(s: string) {
    const j = this.jobs.get(s)
    if (!j || j.state !== "running") throw Error("No running build")
    j.abort.abort()
  }
  private async pipeline(s: string, j: Job) {
    const p = j.project,
      d = p.device,
      signal = j.abort.signal
    await this.guard(s, p, signal)
    const input = await this.checkedInput(p)
    if (d.platform === "android") {
      if (!input.endsWith("/gradlew"))
        throw Error("Gradle wrapper must resolve to a gradlew inside the selected project")
      const module = p.moduleDirectory ?? p.target.slice(1).split(":").join("/")
      const variant = p.variant ?? "debug",
        delivery = p.delivery ?? "apk"
      j.stage = "building"
      assertLive(signal)
      await this.build(j, input, [
        "--console=plain",
        "--no-daemon",
        p.target + ":" + variantTask(variant, delivery === "apk" ? "assemble" : "bundle"),
      ])
      await this.guard(s, p, signal)
      j.stage = "artifact"
      if (delivery === "bundle") {
        const folder = inside(
          p.native,
          await this.real(p.native + "/" + module + "/build/outputs/bundle/" + variant),
        )
        const lines = (
          await this.exec("find", [
            folder,
            "-maxdepth",
            "1",
            "-type",
            "f",
            "-name",
            "*.aab",
            "-print",
          ])
        )
          .split(/\r?\n/)
          .filter(Boolean)
        if (lines.length !== 1)
          throw Error("Expected exactly one AAB in the selected variant's output directory")
        const aab = inside(folder, await this.real(lines[0]))
        if (
          (await this.exec("bundletool", [
            "dump",
            "manifest",
            "--bundle=" + aab,
            "--xpath=/manifest/@package",
          ])) !== p.appId
        )
          throw Error("AAB manifest does not match selected application ID")
        const tmp = await this.exec("mktemp", ["-d", "/tmp/cognia-mobile-build.XXXXXXXX"])
        if (!/^\/(?:private\/)?tmp\/cognia-mobile-build\.[a-z0-9]+$/i.test(tmp))
          throw Error("Invalid isolated APK set output directory")
        const output = tmp + "/device.apks"
        await this.guard(s, p, signal)
        await this.build(j, "bundletool", [
          "build-apks",
          "--bundle=" + aab,
          "--output=" + output,
          "--connected-device",
          "--device-id=" + d.id,
        ])
        const artifact = inside(await this.real(tmp), await this.real(output))
        j.artifact = artifact
        this.log(j, "\nBundletool generated exact-device APK set from " + aab + "\n")
        await this.guard(s, p, signal)
        j.stage = "installing"
        await this.build(j, "bundletool", [
          "install-apks",
          "--apks=" + artifact,
          "--device-id=" + d.id,
        ])
        await this.guard(s, p, signal)
        if (
          !(await this.exec("adb", ["-s", d.id, "shell", "pm", "path", p.appId]))
            .split(/\r?\n/)
            .some((x) => x.startsWith("package:"))
        )
          throw Error("APK set install returned without matching package readback")
      } else {
        const root = p.native + "/" + module + "/build/outputs/apk"
        let matches: Array<{ dir: string; meta: ReturnType<typeof parseApkMetadata> }> = []
        if (variant === "debug") {
          let standard: { dir: string; raw: string } | undefined
          try {
            const dir = inside(p.native, await this.real(root + "/debug"))
            const path = inside(dir, await this.real(dir + "/output-metadata.json"))
            const raw = await this.h.workspace.read(p.handle, path.slice(p.root.length + 1))
            if (raw) standard = { dir, raw }
          } catch {
            /* Nonstandard output layout. */
          }
          if (standard)
            matches = [
              { dir: standard.dir, meta: parseApkMetadata(standard.raw, variant, p.appId) },
            ]
        }
        if (!matches.length) {
          const outputs = inside(p.native, await this.real(root))
          const paths = (
            await this.exec("find", [
              outputs,
              "-type",
              "f",
              "-name",
              "output-metadata.json",
              "-print",
            ])
          )
            .split(/\r?\n/)
            .filter(Boolean)
          for (const path of [...new Set(paths)]) {
            const real = inside(outputs, await this.real(path)),
              raw = await this.h.workspace.read(p.handle, real.slice(p.root.length + 1))
            if (!raw) continue
            let data: unknown
            try {
              data = JSON.parse(raw)
            } catch {
              continue
            }
            if ((data as any)?.variantName !== variant) continue
            matches.push({
              dir: real.slice(0, real.lastIndexOf("/")),
              meta: parseApkMetadata(raw, variant, p.appId),
            })
          }
        }
        if (matches.length !== 1)
          throw Error(
            "Expected exactly one metadata document for selected variant and application ID",
          )
        const { meta, dir } = matches[0]
        let abis: string[] = [],
          density: number | undefined
        if (!meta.elements.some((e) => e.filters.length === 0)) {
          abis = (
            await this.exec("adb", ["-s", d.id, "shell", "getprop", "ro.product.cpu.abilist"])
          )
            .split(",")
            .filter((x) => /^[A-Za-z0-9_-]+$/.test(x))
          if (meta.elements.some((e) => e.filters.some((f) => f.filterType === "DENSITY")))
            density = effectiveDensity(
              await this.exec("adb", ["-s", d.id, "shell", "wm", "density"]),
            )
        }
        const chosen = chooseApk(meta, abis, density),
          apk = inside(dir, await this.real(dir + "/" + chosen.filename))
        if ((await this.exec("apkanalyzer", ["manifest", "application-id", apk])) !== p.appId)
          throw Error("APK manifest does not match selected application ID")
        j.artifact = apk
        this.log(j, "\nSelected APK: " + chosen.selection + "\n")
        await this.guard(s, p, signal)
        j.stage = "installing"
        const installed = await this.exec(
          "adb",
          ["-s", d.id, "install", "-r", apk],
          undefined,
          signal,
        )
        if (!installed.split(/\r?\n/).some((x) => x.trim() === "Success"))
          throw Error("adb did not confirm install")
      }
      await this.guard(s, p, signal)
      j.stage = "launching"
      const resolved = await this.exec("adb", [
        "-s",
        d.id,
        "shell",
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        "-p",
        p.appId,
      ])
      const component = resolved.split(/\r?\n/).at(-1) ?? "",
        [pkg, activity] = component.split("/")
      if (
        pkg !== p.appId ||
        !activity ||
        !/^\.?[A-Za-z_$][A-Za-z0-9_.$]*$/.test(activity) ||
        component.split("/").length !== 2
      )
        throw Error("No unique launcher activity resolved for the installed app")
      j.component = component
      assertLive(signal)
      const launched = await this.exec(
        "adb",
        ["-s", d.id, "shell", "am", "start", "-W", "-n", "'" + component + "'"],
        undefined,
        signal,
      )
      if (!/^Status:\s*ok\s*$/im.test(launched))
        throw Error("Activity Manager did not confirm launch")
    } else {
      const tmp = await this.exec("mktemp", ["-d", "/tmp/cognia-mobile-build.XXXXXXXX"])
      if (!/^\/(?:private\/)?tmp\/cognia-mobile-build\.[a-z0-9]+$/i.test(tmp))
        throw Error("Invalid isolated build directory")
      const out = tmp + "/Build/Products"
      const flags = [
        p.target.endsWith(".xcworkspace") ? "-workspace" : "-project",
        input,
        "-scheme",
        p.scheme,
        "-configuration",
        "Debug",
        "-destination",
        "platform=iOS Simulator,id=" + d.id,
        "-derivedDataPath",
        tmp,
        "CONFIGURATION_BUILD_DIR=" + out,
      ]
      j.stage = "building"
      assertLive(signal)
      await this.build(j, "xcodebuild", [...flags, "build"])
      await this.guard(s, p, signal)
      j.stage = "artifact"
      const product = iosProduct(
        await this.exec("xcodebuild", [...flags, "-showBuildSettings", "-json"], p.native),
        p.appId,
      )
      const dir = inside(await this.real(tmp), await this.real(out))
      const artifact = inside(dir, await this.real(dir + "/" + product.name))
      const plist = inside(artifact, await this.real(artifact + "/Info.plist"))
      if (
        (await this.exec("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist])) !==
        p.appId
      )
        throw Error("Built app's Info.plist does not match the selected bundle ID")
      j.artifact = artifact
      j.executable = product.executable
      await this.guard(s, p, signal)
      j.stage = "installing"
      await this.exec("xcrun", ["simctl", "install", d.id, artifact], undefined, signal)
      await this.guard(s, p, signal)
      j.stage = "launching"
      const reply = await this.exec("xcrun", ["simctl", "launch", d.id, p.appId], undefined, signal)
      const [id, pid] = reply.split(/:\s*/)
      if (id !== p.appId || !pid || !/^\d+$/.test(pid))
        throw Error("simctl did not return a launch PID for this bundle")
      j.pid = pid
    }
    j.stage = "verifying"
    await this.guard(s, p, signal)
    try {
      const evidence = await this.foreground(p)
      assertLive(signal)
      j.evidence = evidence
      j.state = evidence === p.appId ? "verified" : "launched-unverified"
    } catch (e) {
      assertLive(signal)
      j.evidence = "Launch accepted; foreground not confirmed: " + detail(e)
      j.state = "launched-unverified"
    }
  }
  private async foreground(p: Project) {
    const d = p.device
    if (d.platform === "android") {
      const r = await this.h.network.get<{ packageName?: string }>(
        "http://127.0.0.1:" + d.port + "/helper/" + d.id + "/foreground",
        { timeout: 5000 },
      )
      if (!r.ok || !r.data?.packageName) throw Error("No preview foreground evidence")
      return r.data.packageName
    }
    const r = await this.h.shell.execute("serve-sim", {
      args: ["state", "-d", d.id, "--url", "http://127.0.0.1:" + d.port],
      env: { SERVE_SIM_CONTROL: "0" },
      timeout: 10000,
    })
    if (!r.success || r.code !== 0) throw Error("Preview state unavailable")
    const state = JSON.parse(r.stdout)
    const id =
      state?.frontmostApp?.bundleIdentifier ?? state?.frontmostApp?.bundleId ?? state?.frontmostApp
    if (typeof id !== "string") throw Error("No bundle ID in foreground readback")
    return id
  }
  async relaunch(s: string, runId: string) {
    const p = this.projects.get(s),
      j = this.jobs.get(s)
    if (
      !p ||
      !j ||
      j.id !== runId ||
      !["verified", "launched-unverified"].includes(j.state) ||
      this.configuring.has(s) ||
      this.preparations.get(s)?.state === "running"
    )
      throw Error("No matching previously launched app")
    this.configuring.add(s)
    try {
      await this.guard(s, p, new AbortController().signal)
      const d = p.device
      if (d.platform === "android") {
        if (!j.component || !j.component.startsWith(p.appId + "/"))
          throw Error("Missing exact launcher activity")
        await this.exec("adb", ["-s", d.id, "shell", "am", "force-stop", p.appId])
        await this.guard(s, p, new AbortController().signal)
        const reply = await this.exec("adb", [
          "-s",
          d.id,
          "shell",
          "am",
          "start",
          "-W",
          "-n",
          "'" + j.component + "'",
        ])
        if (!/^Status:\s*ok\s*$/im.test(reply)) throw Error("Relaunch not confirmed; no retry")
      } else {
        const reply = await this.exec("xcrun", [
          "simctl",
          "launch",
          "--terminate-running-process",
          d.id,
          p.appId,
        ])
        if (!reply.startsWith(p.appId + ":")) throw Error("Relaunch not confirmed; no retry")
      }
      let foreground: string | null = null
      try {
        foreground = await this.foreground(p)
      } catch {}
      return {
        runId,
        device: d.id,
        appId: p.appId,
        dispatched: true,
        foreground,
        verified: foreground === p.appId,
        scope: "native app process relaunch, not JS hot reload",
      }
    } finally {
      this.configuring.delete(s)
    }
  }
  async appLogs(s: string) {
    const p = this.projects.get(s),
      j = this.jobs.get(s)
    if (!p || !j || !["verified", "launched-unverified"].includes(j.state))
      throw Error("No launched app from this chat's build")
    await this.guard(s, p, new AbortController().signal)
    if (p.device.platform === "android") {
      const pid = await this.exec("adb", ["-s", p.device.id, "shell", "pidof", "-s", p.appId])
      if (!/^\d+$/.test(pid)) throw Error("Bound app is not running")
      return {
        app: p.appId,
        scope: "current process, last 200 logcat entries",
        text: clean(
          await this.exec("adb", ["-s", p.device.id, "logcat", "--pid=" + pid, "-t", "200", "-d"]),
        ),
      }
    }
    if (!j.executable || !safeName.test(j.executable)) throw Error("No verified product executable")
    return {
      app: p.appId,
      scope: "simulator / executable name, last minute; may include an older run",
      text: clean(
        await this.exec("xcrun", [
          "simctl",
          "spawn",
          p.device.id,
          "log",
          "show",
          "--last",
          "1m",
          "--style",
          "compact",
          "--predicate",
          'process == "' + j.executable + '"',
        ]),
      ),
    }
  }
  async discoverTargets(s: string, rootInput: string, directoryInput: string, targetInput: string) {
    const d = this.device(s)
    if (
      !d ||
      this.closed ||
      this.configuring.has(s) ||
      this.jobs.get(s)?.state === "running" ||
      this.preparations.get(s)?.state === "running"
    )
      throw Error("Bind device and finish running work first")
    this.configuring.add(s)
    let handle: Handle | undefined
    try {
      const root = absolute(rootInput.trim()),
        directory = relative(directoryInput.trim())
      handle = await this.h.workspace.acquire({ kind: "local-path", path: root })
      const exact = absolute(await this.real(root))
      if (exact !== handle.root) {
        await this.h.workspace.release(handle)
        handle = undefined
        handle = await this.h.workspace.acquire({ kind: "local-path", path: exact })
      }
      if (handle.root !== exact || handle.ephemeral || handle.origin !== "local-path")
        throw Error("Host did not authorize exact checkout")
      const native =
        directory === "." ? exact : inside(exact, await this.real(exact + "/" + directory))
      if (this.closed || this.device(s)?.id !== d.id) throw Error("Device changed during discovery")
      if (d.platform === "android") {
        const wrapper = inside(native, await this.real(native + "/gradlew"))
        if (!wrapper.endsWith("/gradlew")) throw Error("Missing exact Gradle wrapper")
        return {
          platform: "android",
          candidates: gradleCandidates(
            await this.exec(wrapper, ["--console=plain", "--no-daemon", "tasks", "--all"], native),
          ),
          note: "Gradle task candidates; choose module/variant and explicit application ID",
        }
      }
      if (targetInput.trim()) {
        const target = relative(targetInput.trim())
        if (!/\.(xcodeproj|xcworkspace)$/.test(target))
          throw Error("Select existing Xcode project/workspace")
        const project = inside(native, await this.real(native + "/" + target))
        return {
          platform: "ios",
          target,
          schemes: xcodeSchemes(
            await this.exec(
              "xcodebuild",
              [
                target.endsWith(".xcworkspace") ? "-workspace" : "-project",
                project,
                "-list",
                "-json",
              ],
              native,
            ),
          ),
        }
      }
      const rows = (
        await this.exec("find", [
          native,
          "-maxdepth",
          "3",
          "-type",
          "d",
          "(",
          "-name",
          "*.xcodeproj",
          "-o",
          "-name",
          "*.xcworkspace",
          ")",
          "-print",
        ])
      )
        .split(/\r?\n/)
        .filter(
          (x) =>
            x.startsWith(native + "/") &&
            !x.includes("/Pods/") &&
            !x.includes("/node_modules/") &&
            !x.includes(".xcodeproj/"),
        )
      return { platform: "ios", projects: rows.map((x) => x.slice(native.length + 1)) }
    } finally {
      this.configuring.delete(s)
      if (handle) await this.h.workspace.release(handle)
    }
  }
  async dependencyEvidence(s: string) {
    const p = this.projects.get(s)
    if (!p) throw Error("Confirm native project first")
    await this.guard(s, p, new AbortController().signal)
    if (p.device.platform === "android")
      return {
        platform: "android",
        gradle: true,
        notes: [
          "Gradle dependencies task resolves/reports dependency graph; build resolves/compiles actual artifacts",
        ],
        actions: ["gradle"],
      }
    const path = p.directory === "." ? "" : p.directory + "/"
    const pod = (await this.h.workspace.read(p.handle, path + "Podfile").catch(() => null)) != null
    const lock =
      pod &&
      (await this.h.workspace.read(p.handle, path + "Podfile.lock").catch(() => null)) != null
    const evidence: string[] = []
    let swift = false
    if (p.target.endsWith(".xcodeproj")) {
      const pbx = inside(p.native, await this.real(p.native + "/" + p.target + "/project.pbxproj"))
      swift = swiftEvidence(
        JSON.parse(await this.exec("plutil", ["-convert", "json", "-o", "-", pbx])),
      )
      if (swift) evidence.push("Swift package reference in " + p.target + "/project.pbxproj")
    } else {
      const raw = await this.h.workspace
        .read(p.handle, path + p.target + "/contents.xcworkspacedata")
        .catch(() => null)
      if (raw && typeof DOMParser !== "undefined" && !raw.includes("<!DOCTYPE")) {
        const xml = new DOMParser().parseFromString(raw, "application/xml")
        if (!xml.querySelector("parsererror"))
          for (const ref of Array.from(xml.querySelectorAll("FileRef"))) {
            const loc = ref.getAttribute("location") ?? ""
            const hit = /^(?:group|container):(.+\.xcodeproj)$/.exec(loc)
            if (!hit || hit[1].startsWith("Pods/")) continue
            try {
              const name = relative(hit[1]),
                pbx = inside(p.native, await this.real(p.native + "/" + name + "/project.pbxproj"))
              if (
                swiftEvidence(
                  JSON.parse(await this.exec("plutil", ["-convert", "json", "-o", "-", pbx])),
                )
              ) {
                swift = true
                evidence.push("Swift package reference in " + name)
              }
            } catch {
              /* Report only positively observed evidence. */
            }
          }
      }
    }
    const resolvedPath = p.target.endsWith(".xcworkspace")
      ? p.target + "/xcshareddata/swiftpm/Package.resolved"
      : p.target + "/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
    const resolved = await this.h.workspace.read(p.handle, path + resolvedPath).catch(() => null)
    if (resolved) {
      try {
        const j = JSON.parse(resolved)
        if (Array.isArray(j.pins) || Array.isArray(j.object?.pins)) {
          swift = true
          evidence.push(resolvedPath)
        }
      } catch {}
    }
    if (pod)
      evidence.push(
        "Podfile in bound native directory; select its generated workspace when required",
      )
    if (lock) evidence.push("Podfile.lock")
    return {
      platform: "ios",
      swift,
      pod,
      locked: lock,
      evidence,
      actions: [...(swift ? ["spm"] : []), ...(pod ? [lock ? "pods-locked" : "pods"] : [])],
    }
  }
  preparation(s: string, includeLogs = true) {
    const j = this.preparations.get(s)
    return (
      j && {
        id: j.id,
        kind: j.kind,
        state: j.state,
        message: j.message,
        logs: includeLogs ? [...j.logs] : [],
        omittedLogChunks: j.omitted,
      }
    )
  }
  async prepare(s: string, kind: PreparationKind) {
    const p = this.projects.get(s)
    if (
      !p ||
      this.closed ||
      this.configuring.has(s) ||
      this.jobs.get(s)?.state === "running" ||
      this.preparations.get(s)?.state === "running" ||
      [...this.jobs.values(), ...this.preparations.values()].some(
        (j) => j.state === "running" && j.project.native === p.native,
      )
    )
      throw Error("No idle confirmed native project")
    this.configuring.add(s)
    try {
      const evidence = await this.dependencyEvidence(s)
      if (!evidence.actions.includes(kind))
        throw Error("Selected dependency action not supported by project evidence")
      const j: Preparation = {
        id: crypto.randomUUID(),
        project: p,
        kind,
        state: "running",
        logs: [],
        omitted: 0,
        abort: new AbortController(),
      }
      this.preparations.set(s, j)
      j.done = (async () => {
        await this.guard(s, p, j.abort.signal)
        const input = await this.checkedInput(p)
        if (kind === "spm")
          await this.build(j, "xcodebuild", [
            p.target.endsWith(".xcworkspace") ? "-workspace" : "-project",
            input,
            "-scheme",
            p.scheme,
            "-resolvePackageDependencies",
          ])
        else if (kind === "pods" || kind === "pods-locked")
          await this.build(j, "pod", [
            "install",
            ...(kind === "pods-locked" ? ["--deployment"] : []),
          ])
        else
          await this.build(j, input, ["--console=plain", "--no-daemon", p.target + ":dependencies"])
        await this.guard(s, p, j.abort.signal)
        j.state = "prepared"
        j.message =
          kind === "gradle"
            ? "Dependency graph task completed; next build still resolves actual artifacts"
            : "Selected dependency command completed; build still needs verification"
      })().catch((e) => {
        j.state = j.abort.signal.aborted ? "cancelled" : "failed"
        j.message = detail(e)
      })
      return j.id
    } finally {
      this.configuring.delete(s)
    }
  }
  cancelPreparation(s: string) {
    const j = this.preparations.get(s)
    if (!j || j.state !== "running") throw Error("No running dependency preparation")
    j.abort.abort()
  }
  operationBusy(s: string) {
    return (
      this.configuring.has(s) ||
      this.jobs.get(s)?.state === "running" ||
      this.preparations.get(s)?.state === "running"
    )
  }
  async releaseAsync(s: string) {
    if (this.operationBusy(s)) throw Error("Wait for native operation before release")
    const p = this.projects.get(s)
    if (p && !(await this.h.workspace.release(p.handle)))
      throw Error("Native workspace release unverified")
    if (this.projects.get(s) !== p) throw Error("Native workspace changed during release")
    this.projects.delete(s)
    this.jobs.delete(s)
    this.preparations.delete(s)
    return { released: !!p }
  }
  release(s: string) {
    if (
      this.configuring.has(s) ||
      this.jobs.get(s)?.state === "running" ||
      this.preparations.get(s)?.state === "running"
    )
      throw Error("Wait or cancel before releasing this device")
    const p = this.projects.get(s)
    if (p) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.delete(s)
    this.jobs.delete(s)
    this.preparations.delete(s)
  }
  dispose() {
    this.closed = true
    for (const j of this.jobs.values()) if (j.state === "running") j.abort.abort()
    for (const p of this.projects.values()) void this.h.workspace.release(p.handle).catch(() => {})
    this.projects.clear()
    this.jobs.clear()
    for (const j of this.preparations.values()) if (j.state === "running") j.abort.abort()
    this.preparations.clear()
  }
}
