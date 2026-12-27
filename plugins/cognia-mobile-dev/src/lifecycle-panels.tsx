import { useEffect, useState } from "react"
import { Badge, Button, PluginImage } from "@cognia/plugin-ui"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import type { Binding, MobileRuntime } from "./runtime"
import type { ProjectPrepareKind, ProjectPreparePlan } from "./project-prepare"
import { LogView, Notice, SectionDisclosure, SelectField } from "./panel-ui"

type Base = { runtime: MobileRuntime; session: string }
export function JsPreparationPanel({ runtime, session }: Base) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [project, setProject] = useState(() => runtime.dev.project(session))
  const [status, setStatus] = useState(() => runtime.dev.preparationStatus(session))
  const [kind, setKind] = useState<ProjectPrepareKind>("locked-install")
  const [plan, setPlan] = useState<ProjectPreparePlan | null>(null)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  useEffect(() => {
    const id = setInterval(() => {
      setProject(runtime.dev.project(session))
      setStatus(runtime.dev.preparationStatus(session))
    }, 750)
    return () => clearInterval(id)
  }, [runtime, session])
  useEffect(() => {
    setPlan(null)
  }, [project?.bindingId, kind])
  const perform = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      setStatus(runtime.dev.preparationStatus(session))
    }
  }
  if (!project) return null
  const active = status?.state === "running"
  return (
    <SectionDisclosure
      title={t("jsPrepTitle")}
      extra={active ? <Badge variant="warning">{t("setupChecking")}</Badge> : undefined}
    >
      <p className="text-xs text-muted-foreground">{t("jsPrepNotice")}</p>
      <code className="text-xs break-all">
        {project.root} · {project.device}
      </code>
      <SelectField
        label={t("jsPrepOperation")}
        value={kind}
        disabled={busy || active}
        onChange={(v) => setKind(v as ProjectPrepareKind)}
        options={[
          { value: "locked-install", label: t("jsPrepLocked") },
          ...(project.framework === "expo"
            ? [{ value: "expo-prebuild", label: t("jsPrepExpo") }]
            : []),
        ]}
      />
      <Button
        variant="outline"
        disabled={busy || active}
        onClick={() =>
          void perform(async () => setPlan(await runtime.planJsPreparation(session, kind)))
        }
      >
        {t("jsPrepReview")}
      </Button>
      {plan && plan.bindingId === project.bindingId && (
        <>
          <Notice>{plan.warning}</Notice>
          <LogView label={t("jsPrepPlan")} text={JSON.stringify(plan, null, 2)} />
          <Button
            disabled={busy || active}
            onClick={() =>
              void perform(async () => {
                await runtime.startJsPreparation(session, plan.planId)
                setPlan(null)
              })
            }
          >
            {t("jsPrepConfirm")}
          </Button>
        </>
      )}
      {status && (
        <>
          <LogView label={t("jsPrepStatus")} text={JSON.stringify(status, null, 2)} />
          {active && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await runtime.dev.cancelPreparation(session, status.runId)
                })
              }
            >
              {t("jsPrepCancel")}
            </Button>
          )}
        </>
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
type Listing = Awaited<ReturnType<MobileRuntime["listSnapshots"]>>
export function SnapshotLifecyclePanel({
  runtime,
  session,
  device,
  onInvalidated,
}: Base & { device: Binding; onInvalidated: (result: unknown, failed: boolean) => void }) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [listing, setListing] = useState<Listing | null>(null)
  const [tag, setTag] = useState(""),
    [operation, setOperation] = useState<"load" | "delete">("load")
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState<unknown>(null)
  const perform = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError("")
    let outcome: unknown
    let failed = false
    try {
      outcome = await fn()
    } catch (e) {
      failed = true
      outcome = String(e)
      setError(String(e))
    } finally {
      setBusy(false)
      if (!runtime.status(session)) onInvalidated(outcome, failed)
    }
  }
  if (device.platform !== "android") return null
  const owned = listing?.snapshots.filter((x) => x.owned) ?? []
  return (
    <SectionDisclosure title={t("snapshotLifecycleTitle")}>
      <Notice>{t("snapshotLifecycleNotice")}</Notice>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() =>
          void perform(async () => {
            setListing(await runtime.listSnapshots(session))
            setTag("")
          })
        }
      >
        {t("envListSnapshots")}
      </Button>
      {listing && <LogView label={t("envListSnapshots")} text={JSON.stringify(listing, null, 2)} />}
      {!!owned.length && (
        <>
          <SelectField
            label={t("snapshotOwned")}
            value={tag}
            disabled={busy}
            options={owned.map((row) => ({ value: row.tag, label: row.tag }))}
            onChange={setTag}
          />
          <SelectField
            label={t("snapshotOperation")}
            value={operation}
            disabled={busy}
            options={[
              { value: "load", label: t("snapshotRestore") },
              { value: "delete", label: t("snapshotDelete") },
            ]}
            onChange={(v) => setOperation(v as "load" | "delete")}
          />
          {tag && (
            <Notice>
              {device.id} · {tag} · {t(operation === "load" ? "snapshotRestore" : "snapshotDelete")}
            </Notice>
          )}
          <Button
            disabled={busy || !owned.some((row) => row.tag === tag)}
            variant={operation === "delete" ? "destructive" : "default"}
            onClick={() =>
              void perform(async () => {
                const result = await runtime.mutateSnapshot(session, operation, tag)
                setReceipt(result)
                setListing(null)
                setTag("")
                return result
              })
            }
          >
            {t("snapshotConfirm")}
          </Button>
        </>
      )}
      {receipt !== null && (
        <LogView label={t("envReceipt")} text={JSON.stringify(receipt, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
type Report = Awaited<ReturnType<MobileRuntime["artifacts"]["list"]>>[number]
export function QaArchivesPanel({ runtime, session }: Base) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [memory, setMemory] = useState<Report[]>([]),
    [saved, setSaved] = useState<Report[]>([])
  const [source, setSource] = useState(""),
    [target, setTarget] = useState(""),
    [image, setImage] = useState("")
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<unknown>(null)
  const reload = async () => {
    setMemory(runtime.qa.reports(session))
    setSaved(await runtime.artifacts.list(session))
  }
  const perform = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError("")
    try {
      setResult(await fn())
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const report = saved.find((r) => r.runId === target)
  return (
    <SectionDisclosure title={t("archiveTitle")}>
      <Notice>{t("archiveNotice")}</Notice>
      <Button variant="outline" disabled={busy} onClick={() => void perform(reload)}>
        {t("archiveRefresh")}
      </Button>
      <SelectField
        label={t("archiveMemory")}
        value={source}
        disabled={busy || !memory.length}
        options={memory.map((r) => ({ value: r.runId, label: r.scenarioName + " · " + r.runId }))}
        onChange={setSource}
      />
      <Button
        disabled={
          busy || !memory.some((r) => r.runId === source) || saved.some((r) => r.runId === source)
        }
        onClick={() =>
          void perform(async () => {
            const result = await runtime.saveQaArchive(session, source)
            await reload()
            setTarget(source)
            return result
          })
        }
      >
        {t("archiveSave")}
      </Button>
      <SelectField
        label={t("archiveSaved")}
        value={target}
        disabled={busy || !saved.length}
        options={saved.map((r) => ({ value: r.runId, label: r.scenarioName + " · " + r.runId }))}
        onChange={(v) => {
          setTarget(v)
          setImage("")
        }}
      />
      {report && (
        <>
          <LogView label={t("qaResult")} text={JSON.stringify(report, null, 2)} />
          {report.steps
            .filter((step) => step.evidence?.artifact)
            .map((step) => (
              <Button
                variant="outline"
                key={step.index}
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const shot = await runtime.artifacts.image(session, report.runId, step.index)
                    setImage("data:" + shot.mimeType + ";base64," + shot.data)
                    return { step: step.index, bytes: shot.byteLength }
                  })
                }
              >
                {t("qaViewImage")} {step.index + 1}
              </Button>
            ))}
          {image && (
            <PluginImage
              src={image}
              alt={t("qaViewImage")}
              className="max-h-80 w-full object-contain"
            />
          )}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void perform(() => runtime.artifacts.exportReport(session, target, false))
            }
          >
            {t("archiveExport")}
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void perform(() => runtime.artifacts.exportReport(session, target, true))
            }
          >
            {t("archiveExportImages")}
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                const result = await runtime.artifacts.forget(session, target)
                await reload()
                setTarget("")
                setImage("")
                return { forgotten: result }
              })
            }
          >
            {t("archiveForget")}
          </Button>
        </>
      )}
      {result !== null && result !== undefined && (
        <LogView label={t("envReceipt")} text={JSON.stringify(result, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
export function CleanupPanel({ runtime, session, onChange }: Base & { onChange: () => void }) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState<unknown>(null)
  const cleanup = async (stop: boolean) => {
    setBusy(true)
    setError("")
    try {
      setReceipt(await runtime.cleanup(session, stop))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      onChange()
    }
  }
  return (
    <SectionDisclosure title={t("cleanupTitle")}>
      <Notice>{t("cleanupNotice")}</Notice>
      <Button variant="outline" disabled={busy} onClick={() => void cleanup(false)}>
        {t("cleanupRelease")}
      </Button>
      {runtime.avds.status(session)?.running && (
        <>
          <code className="text-xs break-all">
            {runtime.avds.status(session)?.name} · {runtime.avds.status(session)?.expectedSerial}
          </code>
          <Button variant="outline" disabled={busy} onClick={() => void cleanup(true)}>
            {t("cleanupAvd")}
          </Button>
        </>
      )}
      {receipt !== null && (
        <LogView label={t("envReceipt")} text={JSON.stringify(receipt, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}

export function AndroidKeyPanel({ runtime, session, device }: Base & { device: Binding }) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [key, setKey] = useState("enter"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState<unknown>(null)
  if (device.platform !== "android") return null
  const send = async () => {
    setBusy(true)
    setError("")
    try {
      setReceipt(await runtime.androidKey(session, key))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <SectionDisclosure title={t("androidKeyTitle")}>
      <p className="text-xs text-muted-foreground">{t("androidKeyNotice")}</p>
      <SelectField
        label={t("androidKeySelect")}
        value={key}
        disabled={busy}
        onChange={setKey}
        options={[
          "enter",
          "backspace",
          "tab",
          "escape",
          "up",
          "down",
          "left",
          "right",
          "center",
        ].map((v) => ({ value: v, label: v }))}
      />
      <Button variant="outline" disabled={busy} onClick={() => void send()}>
        {t("androidKeySend")}
      </Button>
      {receipt !== null && (
        <LogView label={t("envReceipt")} text={JSON.stringify(receipt, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
