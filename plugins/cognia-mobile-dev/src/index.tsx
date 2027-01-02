"use client"
import { MobileWorkflowController, createMobileWorkflowNodes } from "./native-workflow"
import { NativeWorkflowPanel } from "./native-workflow-panel"
import { FlutterPanel } from "./flutter-panel"
import { DeviceEnvironmentPanel } from "./device-environment-panel"
import { QaScenariosPanel } from "./qa-scenarios-panel"
import { ToolchainPanel } from "./native-tools-panel"
import {
  AndroidKeyPanel,
  CleanupPanel,
  JsPreparationPanel,
  QaArchivesPanel,
  SnapshotLifecyclePanel,
} from "./lifecycle-panels"
import { parseSetup, setupCommand, type SetupFeature } from "./toolchain"
import { selector } from "./qa"
import { AvdPanel, DevPanel, QaPanel } from "./extended-panels"
import { useEffect, useState } from "react"
import { BuildPanel } from "./build-panel"
import {
  definePlugin,
  definePluginManifest,
  definePluginTool,
  type ContextPanelRenderProps,
  type PluginToolContext,
} from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, PluginImage, ScrollArea, Separator } from "@cognia/plugin-ui"
import { LogDisclosure, Notice, PanelCard, SelectField, StateBadge } from "./panel-ui"
import raw from "../plugin.json"
import { MobileRuntime, type Device, type Binding, type Platform } from "./runtime"
export const manifest = definePluginManifest(raw)
let runtime: MobileRuntime | undefined
let disposeActivation: (() => void) | undefined
function nativeWorkflow(m: MobileRuntime) {
  if (!m.nativeWorkflow) throw Error("Cognia native Workflow unavailable; no direct fallback")
  return m.nativeWorkflow
}
function current() {
  if (!runtime) throw new Error("Mobile Dev inactive")
  return runtime
}
function session(c: PluginToolContext) {
  if (!c.sessionId || c.sandboxRuntimeRef || c.signal?.aborted)
    throw new Error("A local desktop chat binding is required")
  return c.sessionId
}
export function createTools(m: MobileRuntime) {
  return raw.tools.map((def) =>
    definePluginTool({
      name: def.name,
      definition: { ...def, retryable: false },
      execute: async (args, c) => {
        const s = session(c)
        switch (def.name) {
          case "mobile_status": {
            const job = m.flows.snapshot(s, false)
            const prep = m.flows.preparation(s, false)
            const avd = m.avds?.status(s)
            return {
              device: m.status(s) ?? null,
              project: m.flows.project(s) ?? null,
              nativePreparation: prep ? { id: prep.id, state: prep.state, kind: prep.kind } : null,
              flutterProject: m.flutter?.project(s) ?? null,
              flutterRun: m.flutter?.status(s) ?? null,
              qaActive: m.qa?.busy(s) ?? false,
              nativeWorkflow: m.nativeWorkflow?.status(s) ?? null,
              build: job
                ? { id: job.id, state: job.state, stage: job.stage, evidence: job.evidence }
                : null,
              ownedPreview: m.previews.state(s),
              ownedAvd: avd
                ? {
                    running: avd.running,
                    name: avd.name,
                    expectedSerial: avd.expectedSerial,
                    expiresAt: avd.expiresAt,
                    exit: avd.exit,
                  }
                : null,
              developmentProject: m.dev?.project(s) ?? null,
              developmentServer: m.dev?.status(s) ?? null,
              jsPreparation: m.dev.preparationStatus(s) ?? null,
              reverseMapping: m.dev.reverseStatus(s),
            }
          }
          case "mobile_build_run": {
            const p = m.flows.project(s)
            if (
              !p ||
              p.bindingId !== args.bindingId ||
              p.root !== args.worktree ||
              p.device !== args.device ||
              p.appId !== args.appId
            )
              throw Error("Project/device changed; review mobile_status and request approval again")
            const id = m.startBuild(s)
            return {
              started: true,
              runId: id,
              device: p.device,
              appId: p.appId,
              worktree: p.root,
              verification: "pending",
            }
          }
          case "mobile_build_cancel": {
            const j = m.flows.snapshot(s, false)
            if (!j || j.id !== args.runId) throw Error("Run no longer current")
            m.flows.cancel(s)
            return { cancelRequested: true, runId: j.id, alreadyDispatchedEffectsMayRemain: true }
          }
          case "mobile_build_log":
            return m.flows.logPage(s, typeof args.offset === "number" ? args.offset : 0)
          case "mobile_find":
            return m.find(s, selector(args.kind, args.value), c.signal)
          case "mobile_tap_match":
            return m.tapMatch(s, selector(args.kind, args.value), c.signal)
          case "mobile_wait":
            return m.waitFor(
              s,
              selector(args.kind, args.value),
              args.condition as "present" | "absent" | "unique",
              Number(args.timeoutMs ?? 12000),
              c.signal,
            )
          case "mobile_swipe":
            return m.swipe(
              s,
              {
                x1: Number(args.x1),
                y1: Number(args.y1),
                x2: Number(args.x2),
                y2: Number(args.y2),
              },
              c.signal,
            )
          case "mobile_dev_logs":
            return m.dev.logs(s, typeof args.offset === "number" ? args.offset : 0)
          case "mobile_device_inventory":
            return m.virtualDeviceInventory(args.platform as Platform)
          case "mobile_android_key":
            if (m.status(s)?.id !== args.device) throw Error("Exact device changed")
            return m.androidKey(s, String(args.key), c.signal)
          case "mobile_toolchain":
            return m.toolchain(
              args.platform as Platform,
              args.feature as SetupFeature | undefined,
              args.verifySdk === true,
              c.signal,
            )
          case "mobile_discover_targets": {
            const p = m.flows.project(s)
            if (!p) throw Error("Confirm native project in panel")
            return m.flows.discoverTargets(s, p.root, p.directory, p.target)
          }
          case "mobile_dependency_evidence":
            return m.flows.dependencyEvidence(s)
          case "mobile_native_prepare": {
            const p = m.flows.project(s)
            if (!p || p.bindingId !== args.bindingId) throw Error("Project changed")
            return {
              started: true,
              runId: await m.prepareNative(
                s,
                args.kind as "spm" | "pods" | "pods-locked" | "gradle",
              ),
            }
          }
          case "mobile_preparation_log":
            return m.flows.prepLogPage(s, typeof args.offset === "number" ? args.offset : 0)
          case "mobile_preparation_cancel": {
            const j = m.flows.preparation(s, false)
            if (!j || j.id !== args.runId) throw Error("Preparation no longer current")
            m.flows.cancelPreparation(s)
            return { cancelRequested: true }
          }
          case "mobile_cleanup": {
            const d = m.status(s),
              avd = m.avds.status(s)
            if (d && args.device !== d.id) throw Error("Exact device changed; review mobile_status")
            if (args.stopOwnedAvd === true && (!avd?.running || avd.id !== args.avdRunId))
              throw Error("Owned AVD changed; review mobile_status")
            return m.cleanup(s, args.stopOwnedAvd === true)
          }
          case "mobile_js_prepare_plan":
            return m.planJsPreparation(s, args.kind as "expo-prebuild" | "locked-install", c.signal)
          case "mobile_js_prepare_start":
            return m.startJsPreparation(s, String(args.planId), c.signal)
          case "mobile_js_prepare_status":
            return m.dev.preparationStatus(s) ?? null
          case "mobile_js_prepare_cancel":
            return m.dev.cancelPreparation(s, String(args.runId))
          case "mobile_snapshot_mutate": {
            if (m.status(s)?.id !== args.device) throw Error("Device changed")
            return m.mutateSnapshot(
              s,
              args.operation as "load" | "delete",
              String(args.tag),
              c.signal,
            )
          }
          case "mobile_qa_archive_save":
            return m.saveQaArchive(s, String(args.runId), c.signal)
          case "mobile_qa_archive_list":
            return m.artifacts.list(s)
          case "mobile_qa_archive_image": {
            const shot = await m.artifacts.image(s, String(args.runId), Number(args.stepIndex))
            return { content: [{ type: "image", mimeType: shot.mimeType, data: shot.data }] }
          }
          case "mobile_qa_archive_export":
            return m.artifacts.exportReport(
              s,
              String(args.runId),
              args.includeImages === true,
              c.signal
            )
          case "mobile_qa_archive_forget":
            return { forgotten: await m.artifacts.forget(s, String(args.runId)) }
          case "mobile_js_dependency_advice":
            return m.dev.packageAdvice(s)
          case "mobile_expo_verify_screen":
            return m.verifyExpoMarker(
              s,
              String(args.runId),
              selector(args.kind, args.value),
              c.signal,
            )
          case "mobile_native_relaunch":
            return m.relaunchNative(s, String(args.runId))
          case "mobile_expo_connect":
            return m.expoConnect(
              s,
              String(args.runId),
              String(args.worktree),
              args.client as "expo" | "custom",
              typeof args.appId === "string" ? args.appId : undefined,
              c.signal,
            )
          case "mobile_flutter_start": {
            const p = m.flutter.project(s)
            if (
              !p ||
              p.bindingId !== args.bindingId ||
              p.root !== args.worktree ||
              p.device !== args.device ||
              !["prepare", "run"].includes(String(args.mode))
            )
              throw Error("Flutter target changed")
            return m.startFlutter(s, args.mode === "prepare")
          }
          case "mobile_flutter_restart":
            return m.restartFlutter(s, String(args.runId), args.fullRestart === true)
          case "mobile_flutter_stop": {
            if (m.flutter.status(s)?.runId !== args.runId)
              throw Error("Flutter run no longer current")
            return m.stopFlutter(s)
          }
          case "mobile_flutter_logs":
            return m.flutter.logs(s, typeof args.offset === "number" ? args.offset : 0)
          case "mobile_environment_capabilities":
            return m.environment(s)
          case "mobile_environment_apply":
            return m.applyEnvironment(s, args.operation, c.signal)
          case "mobile_environment_snapshots":
            return m.listSnapshots(s, c.signal)
          case "mobile_native_workflow_preview_editor":
            return nativeWorkflow(m).previewEditor(s, String(args.workflowId))
          case "mobile_native_workflow_run_reviewed":
            return nativeWorkflow(m).runEditor(s, String(args.reviewId), c.signal)
          case "mobile_native_workflow_build_smoke":
            return nativeWorkflow(m).runBuildSmoke(
              s,
              String(args.bindingId),
              String(args.worktree),
              String(args.device),
              String(args.appId),
              c.signal,
            )
          case "mobile_native_workflow_status":
            return nativeWorkflow(m).status(s)
          case "mobile_native_workflow_cancel":
            return { cancelRequested: nativeWorkflow(m).cancel(s, String(args.runId)) }
          case "mobile_native_workflow_image": {
            const shot = nativeWorkflow(m).image(s, String(args.runId), String(args.stepId))
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    runId: args.runId,
                    stepId: args.stepId,
                    byteLength: shot.byteLength,
                  }),
                },
                { type: "image", mimeType: shot.mimeType, data: shot.data },
              ],
            }
          }
          case "mobile_native_workflow_observation":
            return nativeWorkflow(m).observation(s, String(args.runId), String(args.stepId))
          case "mobile_qa_list":
            return m.qa.list(s)
          case "mobile_qa_save":
            return m.qa.save(s, args.scenario)
          case "mobile_qa_delete":
            return m.qa.remove(s, String(args.scenarioId))
          case "mobile_qa_run":
            return nativeWorkflow(m).runScenario(
              s,
              String(args.scenarioId),
              Number(args.revision),
              c.signal,
            )
          case "mobile_qa_cancel":
            return { cancelRequested: m.nativeWorkflow?.cancel(s) || m.qa.cancel(s) }
          case "mobile_qa_reports":
            return m.qa.reports(s)
          case "mobile_qa_retry":
            return nativeWorkflow(m).runRetry(s, String(args.runId), c.signal)
          case "mobile_qa_compare":
            return m.qa.compare(s, String(args.firstRunId), String(args.secondRunId))
          case "mobile_qa_image": {
            const shot = m.qa.image(s, String(args.runId), Number(args.stepIndex))
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    runId: args.runId,
                    stepIndex: args.stepIndex,
                    byteLength: shot.byteLength,
                  }),
                },
                { type: "image", mimeType: shot.mimeType, data: shot.data },
              ],
            }
          }
          case "mobile_qa_forget":
            return m.qa.forget(s, String(args.runId))
          case "mobile_app_logs":
            return m.flows.appLogs(s)
          case "mobile_screenshot": {
            const shot = await m.screenshot(s)
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ device: m.status(s)?.id, bytes: shot.byteLength }),
                },
                { type: "image", data: shot.data, mimeType: shot.mimeType },
              ],
            }
          }
          case "mobile_observe":
            return m.observe(s)
          case "mobile_tap":
            return m.act(s, { kind: "tap", x: args.x as number, y: args.y as number }, c.signal)
          case "mobile_type":
            return m.act(s, { kind: "type", text: args.text as string }, c.signal)
          case "mobile_navigation":
            return m.act(
              s,
              { kind: "navigation", button: args.button as "home" | "back" },
              c.signal,
            )
          default:
            throw new Error("Unknown device tool")
        }
      },
    }),
  )
}
export function MobilePanel({ resource }: ContextPanelRenderProps) {
  return resource.kind === "session" ? (
    <SessionPanel key={resource.sessionId} session={resource.sessionId} />
  ) : null
}
function SessionPanel({ session: s }: { session: string }) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const initial = runtime?.status(s)
  const [p, setP] = useState<Platform>(
    () => initial?.platform ?? runtime?.setupPreference().platform ?? "ios",
  )
  const [devices, setDevices] = useState<Device[]>([]),
    [id, setId] = useState("")
  const [port, setPort] = useState<3200 | 3201>(() => initial?.port ?? 3200)
  const [bound, setBound] = useState<Binding | undefined>(() => initial)
  const [previewState, setPreviewState] = useState(() => runtime?.previews.state(s))
  useEffect(() => {
    if (!bound) return
    const timer = setInterval(() => {
      const next = runtime?.previews.state(s)
      setPreviewState((prev) =>
        prev?.ready === next?.ready && prev?.port === next?.port && prev?.device === next?.device && prev?.error === next?.error
          ? prev
          : next,
      )
    }, 1000)
    return () => clearInterval(timer)
  }, [s, bound])
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState("")
  const [tree, setTree] = useState<unknown>(null),
    [cold, setCold] = useState<Array<{ id: string; name: string; state: string }>>([]),
    [shot, setShot] = useState("")
  useEffect(() => {
    setShot("")
    setCold([])
  }, [p, s])
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setMessage("")
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setBound(runtime?.status(s))
      setPreviewState(runtime?.previews.state(s))
    }
  }
  return (
    <ScrollArea
      className="h-full min-h-0 w-full"
      type="auto"
      aria-label={t("panel.title")}
      role="region"
    >
      <section className="flex min-w-0 flex-col gap-3 p-3 text-sm">
        <PanelCard
          title={t("deviceSection")}
          extra={<StateBadge state={bound ? "bound" : "unbound"} />}
        >
          <p className="text-xs text-muted-foreground">{t("intro")}</p>
          {bound ? (
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{t(bound.platform)}</Badge>
                <span className="font-medium break-words">{bound.name}</span>
              </div>
              <div className="break-all font-mono text-xs text-muted-foreground">
                {bound.id} · 127.0.0.1:{bound.port}
              </div>
            </div>
          ) : (
            <>
              <SelectField
                label={t("platform")}
                value={p}
                disabled={busy}
                options={[
                  { value: "ios", label: t("ios") },
                  { value: "android", label: t("android") },
                ]}
                onChange={(v) => {
                  const platform = v as Platform
                  setP(platform)
                  setDevices([])
                  setId("")
                  setPort(platform === "ios" ? 3200 : 3201)
                }}
              />
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const next = await current().discover(p)
                    setDevices(next)
                    setId("")
                    if (!next.length) setMessage(t("empty"))
                  })
                }
              >
                {t("refresh")}
              </Button>
              <SelectField
                label={t("device")}
                placeholder={t("choose")}
                value={id}
                disabled={busy || !devices.length}
                options={devices.map((d) => ({ value: d.id, label: d.name + " (" + d.id + ")" }))}
                onChange={setId}
              />
              <SelectField
                label={t("port")}
                value={String(port)}
                disabled={busy}
                options={[3200, 3201].map((v) => ({ value: String(v), label: String(v) }))}
                onChange={(v) => setPort(Number(v) as 3200 | 3201)}
              />
              {p === "ios" && (
                <>
                  <Button
                    className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        setCold(
                          (await current().iosCandidates()).filter((v) => v.state === "Shutdown"),
                        )
                      })
                    }
                  >
                    {t("listCold")}
                  </Button>
                  {cold.map((d) => (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-auto min-h-8 justify-start whitespace-normal break-all"
                      key={d.id}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await current().bootIos(d.id)
                          setCold([])
                          setMessage(t("bootSent"))
                        })
                      }
                    >
                      {t("boot")} {d.name} · {d.id}
                    </Button>
                  ))}
                </>
              )}
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                disabled={busy || !id}
                onClick={() =>
                  void run(async () => {
                    const d = devices.find((x) => x.id === id)
                    if (!d) throw Error("No selected device")
                    await current().bind(s, { ...d, port }, "native")
                    setTree(null)
                  })
                }
              >
                {t("bind")}
              </Button>
            </>
          )}
          {busy && (
            <p role="status" className="text-xs text-muted-foreground">
              {t("busy")}
            </p>
          )}
          {message && <Notice>{message}</Notice>}
          {error && <Notice error>{error}</Notice>}
        </PanelCard>
        <ToolchainPanel runtime={current()} platform={bound?.platform ?? p} />
        <QaArchivesPanel runtime={current()} session={s} />
        <CleanupPanel
          runtime={current()}
          session={s}
          onChange={() => {
            setBound(current().status(s))
            setPreviewState(current().previews.state(s))
            if (!current().status(s)) {
              setDevices([])
              setId("")
              setTree(null)
              setShot("")
            }
          }}
        />
        {(p === "android" || bound?.platform === "android") && (
          <AvdPanel runtime={current()} session={s} bound={!!bound} disabled={busy} />
        )}
        {bound && (
          <>
            <BuildPanel key={s + bound.id} runtime={current()} session={s} device={bound} />
            <FlutterPanel key={"flutter:" + s + bound.id} runtime={current()} session={s} />
            <DevPanel runtime={current()} session={s} device={bound} />
            <JsPreparationPanel runtime={current()} session={s} />
            <PanelCard
              title={t("previewSection")}
              extra={previewState?.ready ? <StateBadge state="ready" /> : undefined}
            >
              {previewState?.error && <Notice error>{previewState.error}</Notice>}
              {bound.platform === "android" && (
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (current().previews.state(s)) await current().previews.stop(s)
                      else await current().startPreview(s)
                      setMessage(t("previewChanged"))
                    })
                  }
                >
                  {previewState ? t("stopServer") : t("startServer")}
                </Button>
              )}
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (!(await current().preview(s))) throw Error("Preview pane unavailable")
                    setMessage(t("opened"))
                  })
                }
              >
                {t("preview")}
              </Button>
              <div className="flex flex-wrap gap-2">
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const v = await current().screenshot(s)
                      setShot("data:" + v.mimeType + ";base64," + v.data)
                    })
                  }
                >
                  {t("screenshot")}
                </Button>
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run(async () => setTree((await current().observe(s)).tree))}
                >
                  {t("observe")}
                </Button>
              </div>
              {shot && (
                <PluginImage
                  src={shot}
                  alt={t("screenshot")}
                  className="max-h-96 w-full rounded-md border bg-muted/30 object-contain"
                />
              )}
              {tree !== null && (
                <LogDisclosure defaultOpen title={t("tree")} text={JSON.stringify(tree, null, 2)} />
              )}
              <p className="text-xs text-muted-foreground">{t("notice")}</p>
            </PanelCard>
            <QaPanel runtime={current()} session={s} />
            <AndroidKeyPanel runtime={current()} session={s} device={bound} />
            <NativeWorkflowPanel runtime={current()} session={s} />
            <QaScenariosPanel runtime={current()} session={s} />
            <DeviceEnvironmentPanel runtime={current()} session={s} device={bound} />
            <SnapshotLifecyclePanel
              key={bound.id}
              runtime={current()}
              session={s}
              device={bound}
              onInvalidated={(result, failed) => {
                setBound(undefined)
                setDevices([])
                setId("")
                setTree(null)
                setShot("")
                setPreviewState(current().previews.state(s))
                if (failed) setError(String(result))
                else setMessage(JSON.stringify(result))
              }}
            />
            <Separator />
            <Button
              className="h-auto min-h-8 max-w-full whitespace-normal break-words"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const receipt = await current().cleanup(s)
                  if (!receipt.complete) throw Error(JSON.stringify(receipt))
                  setTree(null)
                  setShot("")
                  setDevices([])
                  setId("")
                })
              }
            >
              {t("release")}
            </Button>
          </>
        )}
      </section>
    </ScrollArea>
  )
}
export default definePlugin({
  manifest,
  activate(ctx) {
    disposeActivation?.()
    const m = new MobileRuntime(ctx)
    runtime = m
    const controller = new MobileWorkflowController(m, ctx.workflow, () =>
      ctx.ui.navigate("/workflows"),
    )
    m.nativeWorkflow = controller
    const nodes: Array<() => void> = []
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      for (const fn of nodes.reverse()) fn()
      m.dispose()
      if (runtime === m) runtime = undefined
    }
    disposeActivation = dispose
    try {
      for (const node of createMobileWorkflowNodes(controller))
        nodes.push(ctx.workflow.registerNode(node))
      for (const tool of createTools(m)) ctx.agent.registerTool(tool)
      ctx.lifecycle.onDispose(dispose, "mobile-dev:runtime")
      // Native settings Test invokes this manifest command with an unsaved config candidate.
      return {
        onCommand: async (command, _args, context) => {
          if (command !== setupCommand) return false
          const preference =
            context?.configCandidate === undefined
              ? m.setupPreference()
              : parseSetup(context.configCandidate)
          const report = await m.toolchain(
            preference.platform,
            preference.feature,
            true,
            context?.signal,
          )
          const problems = [...new Set([...report.missing, ...report.unverified])].join(", ")
          return {
            handled: true,
            payload: { ok: report.selectedChecksReady, report },
            message: report.selectedChecksReady
              ? ctx.i18n.t("setupTestPass")
              : ctx.i18n.t("setupTestFail") + " " + problems,
          }
        },
      }
    } catch (e) {
      dispose()
      throw e
    }
  },
  deactivate() {
    disposeActivation?.()
    disposeActivation = undefined
  },
})
