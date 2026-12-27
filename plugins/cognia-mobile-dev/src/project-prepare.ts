import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
import { admitted } from "./admission"
type Host = Pick<PluginContext, "workspace" | "shell">
type Handle = Awaited<ReturnType<Host["workspace"]["acquire"]>>
type Child = ReturnType<Host["shell"]["spawn"]>
export type PrepareProject = {
  bindingId: string
  root: string
  framework: "expo" | "react-native"
  device: Binding
  handle: Handle
}
export type ProjectPrepareKind = "expo-prebuild" | "locked-install"
type Guard = () => Promise<void>
export type ProjectPreparePlan = {
  planId: string
  bindingId: string
  root: string
  device: string
  platform: Binding["platform"]
  kind: ProjectPrepareKind
  executable: string
  args: string[]
  lockfile?: string
  managerVersion?: string
  warning: string
}
type Evidence = {
  plan: ProjectPreparePlan
  packageJson: string
  lock: string
  cliIdentity: string
  handle: Handle
}
type Run = {
  runId: string
  plan: ProjectPreparePlan
  state: "running" | "completed" | "failed" | "cancelled"
  logs: string[]
  abort: AbortController
  child?: Child
  message?: string
  code?: number
  done?: Promise<void>
}
const env = {
  CI: "1",
  EXPO_NO_TELEMETRY: "1",
  COREPACK_ENABLE_NETWORK: "0",
  COREPACK_ENABLE_AUTO_PIN: "0",
}
const checkSignal = (signal?: AbortSignal) => {
  if (signal?.aborted) throw Error("Preparation cancelled before dispatch")
}
export class ProjectPreparation {
  private plans = new Map<string, Evidence>()
  private runs = new Map<string, Run>()
  private pending = new Set<string>()
  private closed = false
  constructor(private h: Host) {}
  active(bindingId: string) {
    return this.pending.has(bindingId) || this.runs.get(bindingId)?.state === "running"
  }
  private async exec(
    project: PrepareProject,
    executable: string,
    args: string[],
    signal?: AbortSignal,
  ) {
    checkSignal(signal)
    const r = await admitted(
      () => this.h.shell.execute(executable, { args, cwd: project.root, timeout: 15000, env }),
      "shell:execute",
      signal,
    )
    checkSignal(signal)
    if (!r.success || r.code !== 0) throw Error(executable + " check failed (" + r.code + ")")
    return r.stdout.trim()
  }
  private async evidence(
    project: PrepareProject,
    kind: ProjectPrepareKind,
    guard: Guard,
    signal?: AbortSignal,
  ): Promise<Evidence> {
    if (this.closed || (kind !== "expo-prebuild" && kind !== "locked-install"))
      throw Error("Unsupported project preparation")
    if (
      project.handle.root !== project.root ||
      project.handle.ephemeral ||
      project.handle.origin !== "local-path"
    )
      throw Error("Local worktree authorization required")
    await guard()
    checkSignal(signal)
    // Mutating a nested JS package can invoke a hoisted CLI or alter shared workspace state.
    if (
      (await this.exec(project, "git", ["rev-parse", "--show-toplevel"], signal)) !== project.root
    )
      throw Error(
        "Only a standalone exact Git worktree root is supported; prepare nested monorepo packages in their owning workspace",
      )
    const packageJson = await this.h.workspace.read(project.handle, "package.json")
    if (!packageJson) throw Error("Missing exact package.json")
    const pkg = JSON.parse(packageJson)
    if (pkg.workspaces !== undefined)
      throw Error("Shared package workspace requires separate preparation approval")
    const files = (
      await this.exec(
        project,
        "git",
        [
          "ls-files",
          "--",
          "package-lock.json",
          "npm-shrinkwrap.json",
          "pnpm-lock.yaml",
          "yarn.lock",
          "pnpm-workspace.yaml",
          ".yarnrc.yml",
        ],
        signal,
      )
    )
      .split(/\r?\n/)
      .filter(Boolean)
    if (files.includes("pnpm-workspace.yaml")) throw Error("Shared pnpm workspace is not supported")
    // Check untracked workspace/lock files too; do not infer absence from a read error.
    const list = await this.exec(
      project,
      "git",
      [
        "ls-files",
        "--others",
        "--exclude-standard",
        "--",
        "package-lock.json",
        "npm-shrinkwrap.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "pnpm-workspace.yaml",
      ],
      signal,
    )
    if (list)
      throw Error("Untracked package manager evidence; review and track the exact lockfile first")
    const locks = files.filter((f) =>
      ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"].includes(f),
    )
    const deps = { ...pkg.devDependencies, ...pkg.dependencies }
    const framework =
      typeof deps.expo === "string"
        ? "expo"
        : typeof deps["react-native"] === "string"
          ? "react-native"
          : null
    if (framework !== project.framework) throw Error("Framework changed; rebind project")
    let executable: string,
      args: string[],
      lock = "",
      lockfile: string | undefined,
      managerVersion: string | undefined,
      cliIdentity: string,
      warning: string
    if (kind === "expo-prebuild") {
      if (framework !== "expo") throw Error("Expo prebuild requires an existing Expo package")
      executable = project.root + "/node_modules/.bin/expo"
      cliIdentity = await this.exec(project, "realpath", [executable], signal)
      if (!cliIdentity.startsWith(project.root + "/"))
        throw Error("Expo CLI resolves outside the authorized package")
      args = ["prebuild", "--platform", project.device.platform, "--no-install"]
      warning =
        "Runs this project's installed Expo CLI/config plugins. May modify native and package files, or obtain a template; no clean or automatic dependency installation; verify changes before build."
    } else {
      const m = /^(npm|pnpm|yarn)@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? "")
      if (!m || locks.length !== 1)
        throw Error(
          "Exactly one tracked lockfile and an exact packageManager version required; no automatic package-manager selection",
        )
      const manager = m[1]
      managerVersion = m[2]
      lockfile = locks[0]
      if (
        !(
          {
            npm: ["package-lock.json", "npm-shrinkwrap.json"],
            pnpm: ["pnpm-lock.yaml"],
            yarn: ["yarn.lock"],
          }[manager] ?? []
        ).includes(lockfile)
      )
        throw Error("Lockfile does not match pinned package manager")
      if (
        (await this.exec(project, "realpath", [project.root + "/" + lockfile], signal)) !==
        project.root + "/" + lockfile
      )
        throw Error("Lockfile resolves outside exact package")
      lock = (await this.h.workspace.read(project.handle, lockfile)) ?? ""
      if (!lock) throw Error("Missing lockfile content")
      executable = manager
      cliIdentity = await this.exec(project, "which", [manager], signal)
      if (!cliIdentity.startsWith("/") || cliIdentity.includes("\n"))
        throw Error("Package manager path unverified")
      if ((await this.exec(project, cliIdentity, ["--version"], signal)) !== managerVersion)
        throw Error("Installed package manager does not match exact pinned version")
      executable = cliIdentity
      args =
        manager === "npm"
          ? ["ci", "--workspaces=false"]
          : manager === "pnpm"
            ? ["install", "--frozen-lockfile", "--ignore-workspace"]
            : ["install", managerVersion.startsWith("1.") ? "--frozen-lockfile" : "--immutable"]
      warning =
        "Explicit locked project dependency installation may download packages, execute project lifecycle scripts, and replace node_modules/cache. No global install or unlock; review this trusted worktree first."
    }
    // Bind approval to package and lock contents, even for prebuild when a lock exists.
    if (kind === "expo-prebuild" && locks.length > 1) throw Error("Ambiguous project lockfiles")
    if (kind === "expo-prebuild" && locks.length === 1) {
      lockfile = locks[0]
      if (
        (await this.exec(project, "realpath", [project.root + "/" + lockfile], signal)) !==
        project.root + "/" + lockfile
      )
        throw Error("Lockfile resolves outside project")
      lock = (await this.h.workspace.read(project.handle, lockfile)) ?? ""
      if (!lock) throw Error("Missing lockfile content")
    }
    await guard()
    checkSignal(signal)
    return {
      plan: {
        planId: crypto.randomUUID(),
        bindingId: project.bindingId,
        root: project.root,
        device: project.device.id,
        platform: project.device.platform,
        kind,
        executable,
        args,
        lockfile,
        managerVersion,
        warning,
      },
      packageJson,
      lock,
      cliIdentity,
      handle: project.handle,
    }
  }
  async inspect(
    project: PrepareProject,
    kind: ProjectPrepareKind,
    guard: Guard,
    signal?: AbortSignal,
  ) {
    if (this.active(project.bindingId)) throw Error("Preparation already active")
    const e = await this.evidence(project, kind, guard, signal)
    this.plans.set(project.bindingId, e)
    return { ...e.plan, args: [...e.plan.args] }
  }
  status(bindingId: string) {
    const r = this.runs.get(bindingId)
    return (
      r && {
        runId: r.runId,
        plan: { ...r.plan, args: [...r.plan.args] },
        state: r.state,
        logs: [...r.logs],
        message: r.message,
        code: r.code,
      }
    )
  }
  async start(planId: string, project: PrepareProject, guard: Guard, signal?: AbortSignal) {
    const approved = this.plans.get(project.bindingId)
    if (
      !approved ||
      approved.plan.planId !== planId ||
      this.active(project.bindingId) ||
      this.closed
    )
      throw Error("Review exact preparation plan again")
    if ([...this.runs.values()].some((r) => r.state === "running" && r.plan.root === project.root))
      throw Error("Another preparation owns this worktree")
    this.pending.add(project.bindingId)
    try {
      const current = await this.evidence(project, approved.plan.kind, guard, signal)
      const { planId: _a, ...a } = approved.plan,
        { planId: _b, ...b } = current.plan
      if (
        this.closed ||
        this.plans.get(project.bindingId) !== approved ||
        approved.handle !== current.handle ||
        JSON.stringify(a) !== JSON.stringify(b) ||
        approved.packageJson !== current.packageJson ||
        approved.lock !== current.lock ||
        approved.cliIdentity !== current.cliIdentity
      )
        throw Error("Approved project or dependency evidence changed; inspect again")
      await guard()
      checkSignal(signal)
      if (
        [...this.runs.values()].some((r) => r.state === "running" && r.plan.root === project.root)
      )
        throw Error("Worktree reservation changed")
      this.plans.delete(project.bindingId)
      const r: Run = {
        runId: crypto.randomUUID(),
        plan: approved.plan,
        state: "running",
        logs: [],
        abort: new AbortController(),
      }
      this.runs.set(project.bindingId, r)
      const onAbort = () => r.abort.abort()
      signal?.addEventListener("abort", onAbort, { once: true })
      r.done = (async () => {
        checkSignal(signal)
        checkSignal(r.abort.signal)
        const child = await admitted(
          () =>
            Promise.resolve(
              this.h.shell.spawn(r.plan.executable, r.plan.args, {
                cwd: r.plan.root,
                env,
                timeout: 600000,
                signal: r.abort.signal,
              }),
            ),
          "shell:spawn",
          r.abort.signal,
        )
        r.child = child
        const pump = async (stream: ReadableStream<string>) => {
          const reader = stream.getReader()
          try {
            for (;;) {
              const n = await reader.read()
              if (n.done) break
              r.logs.push(n.value)
            }
          } finally {
            reader.releaseLock()
          }
        }
        try {
          await child.ready
          const [, , code] = await Promise.all([
            pump(child.stdout),
            pump(child.stderr),
            child.exited,
          ])
          r.code = code
          if (code !== 0) throw Error("Preparation process exited " + code)
          checkSignal(r.abort.signal)
          await guard()
          checkSignal(r.abort.signal)
          r.state = "completed"
          r.message =
            "Command exited 0 for approved worktree; native output and app build still require verification"
        } finally {
          await child.dispose().catch(() => {})
          r.child = undefined
        }
      })()
        .catch((e) => {
          r.state = r.abort.signal.aborted ? "cancelled" : "failed"
          r.message = String(e) + "; possible partial files remain, inspect before retry"
        })
        .finally(() => signal?.removeEventListener("abort", onAbort))
      return this.status(project.bindingId)
    } finally {
      this.pending.delete(project.bindingId)
    }
  }
  async cancel(bindingId: string, runId: string) {
    const r = this.runs.get(bindingId)
    if (!r || r.runId !== runId || r.state !== "running")
      throw Error("No matching active preparation")
    r.abort.abort()
    await r.child?.dispose()
    await r.done
    return this.status(bindingId)
  }
  async dispose() {
    this.closed = true
    this.plans.clear()
    for (const r of this.runs.values())
      if (r.state === "running") {
        r.abort.abort()
        void r.child?.dispose().catch(() => {})
      }
    await Promise.all([...this.runs.values()].map((r) => r.done))
  }
}
