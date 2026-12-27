import { useEffect, useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, PluginImage, Separator } from "@cognia/plugin-ui"
import { InputField, LogDisclosure, LogView, Notice, SectionDisclosure } from "./panel-ui"
import type { MobileRuntime } from "./runtime"
import type { MobileWorkflowController } from "./native-workflow"

export function NativeWorkflowPanel({
  runtime,
  session,
}: {
  runtime: MobileRuntime
  session: string
}) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    wf = runtime.nativeWorkflow
  const [editor, setEditor] = useState(""),
    [review, setReview] = useState<ReturnType<MobileWorkflowController["previewEditor"]> | null>(
      null,
    ),
    [status, setStatus] = useState(() => wf?.status(session)),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [image, setImage] = useState(""),
    [observation, setObservation] = useState<unknown>(null)
  useEffect(() => {
    const timer = setInterval(() => setStatus(wf?.status(session)), 700)
    return () => clearInterval(timer)
  }, [wf, session])
  const work = async (fn: () => Promise<void> | void) => {
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setStatus(wf?.status(session))
    }
  }
  if (!wf) return <Notice>{t("nativeWorkflowMissing")}</Notice>
  const active = !!status && "active" in status && status.active === true
  const p = runtime.flows.project(session)
  return (
    <SectionDisclosure
      title={t("nativeWorkflowTitle")}
      extra={
        status ? <Badge variant={active ? "warning" : "outline"}>{status.hostStatus}</Badge> : null
      }
    >
      <p className="text-xs text-muted-foreground">{t("nativeWorkflowNotice")}</p>
      <Button variant="outline" size="sm" onClick={() => wf.openLibrary()}>
        {t("nativeWorkflowOpen")}
      </Button>
      <InputField
        label={t("nativeWorkflowEditorId")}
        value={editor}
        onChange={(v) => {
          setEditor(v)
          setReview(null)
        }}
        disabled={busy || active}
        monospace
      />
      <Button
        variant="outline"
        disabled={busy || active || !editor.trim()}
        onClick={() => void work(() => setReview(wf.previewEditor(session, editor)))}
      >
        {t("nativeWorkflowPreview")}
      </Button>
      {review && (
        <>
          <Notice>
            {t("nativeWorkflowPreviewReady")} · {review.name}
            <br />
            {review.device.name} · {review.device.id}
          </Notice>
          <div className="flex flex-col gap-1">
            {review.steps.map((step, i) => (
              <div key={i} className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{i + 1}</Badge>
                <span className="text-xs break-words">{step.label}</span>
              </div>
            ))}
          </div>
          <LogDisclosure
            title={t("nativeWorkflowEvidence")}
            text={JSON.stringify(review, null, 2)}
            defaultOpen
          />
          <p className="text-xs">{t("nativeWorkflowApproval")}</p>
          <Button
            disabled={busy || active}
            onClick={() =>
              void work(async () => {
                setImage("")
                setObservation(null)
                await wf.runEditor(session, review.reviewId)
                setReview(null)
              })
            }
          >
            {t("nativeWorkflowRun")}
          </Button>
        </>
      )}
      <Separator />
      {p ? (
        <>
          <p className="break-all font-mono text-xs text-muted-foreground">
            {p.root + " · " + p.appId + " → " + p.device}
          </p>
          <Button
            disabled={busy || active || runtime.qa.busy(session)}
            onClick={() =>
              void work(async () => {
                setImage("")
                setObservation(null)
                await wf.runBuildSmoke(session, p.bindingId, p.root, p.device, p.appId)
              })
            }
          >
            {t("nativeWorkflowBuild")}
          </Button>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t("nativeWorkflowNoProject")}</p>
      )}
      {active && status && (
        <Button variant="outline" onClick={() => wf.cancel(session, status.nativeRunId)}>
          {t("nativeWorkflowCancel")}
        </Button>
      )}
      {status && (
        <>
          <div role="status" className="min-w-0 space-y-1 break-all font-mono text-xs">
            <div>
              {t("nativeWorkflowRunId")}: {status.nativeRunId}
            </div>
            <div>
              {t("nativeWorkflowGraphId")}: {status.workflowId}
            </div>
            {"verdict" in status && (
              <Badge
                variant={
                  status.verdict === "passed"
                    ? "success"
                    : status.verdict === "failed"
                      ? "destructive"
                      : "outline"
                }
              >
                {status.verdict}
              </Badge>
            )}
          </div>
          <LogDisclosure
            title={t("nativeWorkflowEvidence")}
            text={JSON.stringify(status, null, 2)}
          />
          {status.steps
            .filter(
              (step) =>
                step.status === "passed" &&
                !(step.output && typeof step.output === "object" && "qaRunId" in step.output),
            )
            .map((step) =>
              step.kind === "action.screenshot" ? (
                <Button
                  key={step.stepId}
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void work(() => {
                      const shot = wf.image(session, status.nativeRunId, step.stepId)
                      setImage("data:" + shot.mimeType + ";base64," + shot.data)
                    })
                  }
                >
                  {t("nativeWorkflowImage")} · {step.stepId}
                </Button>
              ) : step.kind === "action.observe" || step.kind === "action.find" ? (
                <Button
                  key={step.stepId}
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void work(() =>
                      setObservation(wf.observation(session, status.nativeRunId, step.stepId)),
                    )
                  }
                >
                  {t("nativeWorkflowObservation")} · {step.stepId}
                </Button>
              ) : null,
            )}
        </>
      )}
      {image && (
        <PluginImage
          src={image}
          alt={t("nativeWorkflowImage")}
          className="max-h-80 w-full object-contain"
        />
      )}
      {observation !== null && (
        <LogView
          label={t("nativeWorkflowObservation")}
          text={JSON.stringify(observation, null, 2)}
        />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
