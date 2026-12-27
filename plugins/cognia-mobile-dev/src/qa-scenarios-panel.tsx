import { useEffect, useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, PluginImage, Separator } from "@cognia/plugin-ui"
import { InputField, LogView, Notice, SectionDisclosure, SelectField } from "./panel-ui"
import type { MobileRuntime } from "./runtime"
type Draft = {
  kind: "tap" | "wait" | "assert" | "screenshot"
  selectorKind: "label" | "id"
  value: string
  condition: "present" | "absent" | "unique"
}
const blank = (): Draft => ({
  kind: "assert",
  selectorKind: "label",
  value: "",
  condition: "present",
})
type Scenario = Awaited<ReturnType<MobileRuntime["qa"]["list"]>>[number]
type Report = ReturnType<MobileRuntime["qa"]["reports"]>[number]
export function QaScenariosPanel({
  runtime,
  session,
}: {
  runtime: MobileRuntime
  session: string
}) {
  const q = runtime.qa,
    t = usePluginTranslations("cognia-mobile-dev")
  const [rows, setRows] = useState<Scenario[]>([]),
    [selected, setSelected] = useState(""),
    [name, setName] = useState(""),
    [steps, setSteps] = useState<Draft[]>([blank()])
  const [reports, setReports] = useState<Report[]>([]),
    [reportId, setReport] = useState(""),
    [image, setImage] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [compareId, setCompare] = useState(""),
    [comparison, setComparison] = useState<unknown>(null)
  const reload = async () => setRows(await q.list(session))
  useEffect(() => {
    void reload().catch((e) => setError(String(e)))
    const timer = setInterval(() => setReports(q.reports(session)), 800)
    return () => clearInterval(timer)
  }, [q, session])
  const perform = async (fn: () => Promise<void> | void) => {
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setReports(q.reports(session))
    }
  }
  const pick = (id: string) => {
    const a = rows.find((v) => v.id === id)
    if (!a) return
    setSelected(a.id)
    setName(a.name)
    setSteps(
      a.steps.map((step) =>
        step.kind === "screenshot"
          ? { ...blank(), kind: "screenshot" }
          : {
              kind: step.kind,
              selectorKind: step.selector.kind,
              value: step.selector.value,
              condition: step.kind === "tap" ? "present" : step.condition,
            },
      ),
    )
  }
  const update = (i: number, values: Partial<Draft>) =>
    setSteps((v) => v.map((step, n) => (i === n ? { ...step, ...values } : step)))
  const options = (keys: string[], prefix: string) =>
    keys.map((v) => ({ value: v, label: t(prefix + v) }))
  const report = reports.find((v) => v.runId === reportId)
  const disabled = busy || q.busy(session)
  return (
    <SectionDisclosure title={t("qaScenarios")}>
      <p className="text-xs text-muted-foreground">{t("qaScenarioNotice")}</p>
      <SelectField
        label={t("qaSaved")}
        value={selected}
        options={rows.map((v) => ({ value: v.id, label: v.name }))}
        disabled={disabled || !rows.length}
        onChange={pick}
      />
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => {
          setSelected("")
          setName("")
          setSteps([blank()])
        }}
      >
        {t("qaNew")}
      </Button>
      <InputField label={t("qaName")} value={name} disabled={disabled} onChange={setName} />
      {steps.map((step, i) => (
        <div key={i} className="flex min-w-0 flex-col gap-2 rounded-md border p-2">
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline">{i + 1}</Badge>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || i === 0}
              onClick={() =>
                setSteps((v) => {
                  const x = [...v]
                  ;[x[i - 1], x[i]] = [x[i], x[i - 1]]
                  return x
                })
              }
            >
              {t("qaUp")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || i === steps.length - 1}
              onClick={() =>
                setSteps((v) => {
                  const x = [...v]
                  ;[x[i], x[i + 1]] = [x[i + 1], x[i]]
                  return x
                })
              }
            >
              {t("qaDown")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || steps.length === 1}
              onClick={() => setSteps((v) => v.filter((_, n) => n !== i))}
            >
              {t("qaRemove")}
            </Button>
          </div>
          <SelectField
            label={t("qaStepKind")}
            value={step.kind}
            options={options(["assert", "wait", "tap", "screenshot"], "qaStep.")}
            disabled={disabled}
            onChange={(v) => update(i, { kind: v as Draft["kind"] })}
          />
          {step.kind !== "screenshot" && (
            <>
              <SelectField
                label={t("qaKind")}
                value={step.selectorKind}
                options={[
                  { value: "label", label: t("qaLabel") },
                  { value: "id", label: t("qaId") },
                ]}
                disabled={disabled}
                onChange={(v) => update(i, { selectorKind: v as Draft["selectorKind"] })}
              />
              <InputField
                label={t("qaValue")}
                value={step.value}
                disabled={disabled}
                onChange={(v) => update(i, { value: v })}
              />
              {(step.kind === "wait" || step.kind === "assert") && (
                <SelectField
                  label={t("qaCondition")}
                  value={step.condition}
                  options={options(["present", "absent", "unique"], "qaCondition.")}
                  disabled={disabled}
                  onChange={(v) => update(i, { condition: v as Draft["condition"] })}
                />
              )}
            </>
          )}
        </div>
      ))}
      <Button
        variant="outline"
        disabled={disabled}
        onClick={() => setSteps((v) => [...v, blank()])}
      >
        {t("qaAdd")}
      </Button>
      <Button
        disabled={disabled || !name.trim()}
        onClick={() =>
          void perform(async () => {
            const scenario = await q.save(session, {
              id: selected || crypto.randomUUID(),
              ...(selected ? { revision: rows.find((v) => v.id === selected)?.revision } : {}),
              name,
              steps: steps.map((step) =>
                step.kind === "screenshot"
                  ? { kind: "screenshot" }
                  : step.kind === "tap"
                    ? { kind: "tap", selector: { kind: step.selectorKind, value: step.value } }
                    : {
                        kind: step.kind,
                        selector: { kind: step.selectorKind, value: step.value },
                        condition: step.condition,
                        ...(step.kind === "wait" ? { timeoutMs: 12000 } : {}),
                      },
              ),
            })
            setSelected(scenario.id)
            await reload()
          })
        }
      >
        {t("qaSave")}
      </Button>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={disabled || !selected}
          onClick={() =>
            void perform(async () => {
              const a = rows.find((v) => v.id === selected)
              if (!a) throw Error("Select saved scenario")
              if (!runtime.nativeWorkflow)
                throw Error("Native Workflow unavailable; no direct fallback")
              const r = await runtime.nativeWorkflow.runScenario(session, a.id, a.revision)
              setReport(r.runId)
              setImage("")
            })
          }
        >
          {t("qaRun")}
        </Button>
        <Button
          variant="outline"
          disabled={!q.busy(session)}
          onClick={() => runtime.nativeWorkflow?.cancel(session) || q.cancel(session)}
        >
          {t("qaCancel")}
        </Button>
        <Button
          variant="outline"
          disabled={disabled || !selected}
          onClick={() =>
            void perform(async () => {
              await q.remove(session, selected)
              setSelected("")
              setName("")
              setSteps([blank()])
              await reload()
            })
          }
        >
          {t("qaDelete")}
        </Button>
      </div>
      {error && <Notice error>{error}</Notice>}
      {!!reports.length && (
        <>
          <Separator />
          <SelectField
            label={t("qaReports")}
            value={reportId}
            options={reports.map((r) => ({
              value: r.runId,
              label: r.scenarioName + " · " + r.device.name + " · " + r.status,
            }))}
            onChange={(v) => {
              setReport(v)
              setImage("")
              setCompare("")
              setComparison(null)
            }}
          />
          {report && (
            <>
              <Notice>
                <b>{report.status}</b> · {report.device.name} ({report.device.id})<br />
                {report.scope}
              </Notice>
              <LogView label={t("qaResult")} text={JSON.stringify(report, null, 2)} />
              <div className="flex flex-wrap gap-2">
                {report.steps
                  .filter((step) => step.kind === "screenshot")
                  .map((step) => (
                    <Button
                      key={step.index}
                      variant="outline"
                      size="sm"
                      disabled={disabled}
                      onClick={() =>
                        void perform(() => {
                          const shot = q.image(session, report.runId, step.index)
                          setImage("data:" + shot.mimeType + ";base64," + shot.data)
                        })
                      }
                    >
                      {t("qaViewImage")} {step.index + 1}
                    </Button>
                  ))}
              </div>
              {image && (
                <PluginImage
                  src={image}
                  alt={t("qaViewImage")}
                  className="max-h-80 w-full object-contain"
                />
              )}
              <Button
                variant="outline"
                disabled={disabled || report.status === "passed"}
                onClick={() =>
                  void perform(async () => {
                    if (!runtime.nativeWorkflow)
                      throw Error("Native Workflow unavailable; no direct fallback")
                    const r = await runtime.nativeWorkflow.runRetry(session, report.runId)
                    setReport(r.runId)
                    setImage("")
                  })
                }
              >
                {t("qaRetryReadOnly")}
              </Button>
              <Button
                variant="outline"
                disabled={disabled}
                onClick={() =>
                  void perform(() => {
                    q.forget(session, report.runId)
                    setReport("")
                    setImage("")
                  })
                }
              >
                {t("qaForget")}
              </Button>
              <SelectField
                label={t("qaCompareWith")}
                value={compareId}
                options={reports
                  .filter((r) => r.runId !== report.runId)
                  .map((r) => ({
                    value: r.runId,
                    label: r.scenarioName + " / " + r.device.name + " / " + r.status,
                  }))}
                disabled={disabled}
                onChange={setCompare}
              />
              <Button
                variant="outline"
                disabled={!compareId || disabled}
                onClick={() =>
                  void perform(() => setComparison(q.compare(session, report.runId, compareId)))
                }
              >
                {t("qaCompare")}
              </Button>
              {comparison !== null && (
                <LogView label={t("qaResult")} text={JSON.stringify(comparison, null, 2)} />
              )}
            </>
          )}
        </>
      )}
    </SectionDisclosure>
  )
}
