import { NativeDiscovery, NativePreparation } from "./native-tools-panel"
import { useEffect, useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Button, CardDescription, Separator } from "@cognia/plugin-ui"
import {
  SelectField,
  InputField,
  LogDisclosure,
  LogView,
  Notice,
  PanelCard,
  StateBadge,
} from "./panel-ui"
import type { Binding, MobileRuntime } from "./runtime"
import type { Form } from "./workflows"

export function BuildPanel({
  runtime,
  session,
  device,
}: {
  runtime: MobileRuntime
  session: string
  device: Binding
}) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    w = runtime.flows
  const [form, setForm] = useState<Form>(
    () =>
      w.project(session) ?? {
        root: w.rootHint(),
        directory: ".",
        target: device.platform === "ios" ? "" : ":app",
        scheme: "",
        appId: "",
        variant: "debug",
        delivery: "apk",
        moduleDirectory: "",
      },
  )
  const [project, setProject] = useState(() => w.project(session)),
    [editing, setEditing] = useState(!project),
    [pending, setPending] = useState(false)
  const [job, setJob] = useState(() => w.snapshot(session)),
    [error, setError] = useState(""),
    [appLogs, setLogs] = useState(""),
    [relaunchReceipt, setRelaunchReceipt] = useState<unknown>(null)
  const active = job?.state === "running"
  useEffect(() => {
    const id = setInterval(() => {
      const next = w.snapshot(session)
      setJob((prev) =>
        next?.state === "running" ||
        next?.id !== prev?.id ||
        next?.state !== prev?.state ||
        next?.stage !== prev?.stage
          ? next
          : prev,
      )
    }, 750)
    return () => clearInterval(id)
  }, [w, session])
  const work = async (fn: () => Promise<void> | void) => {
    setError("")
    setPending(true)
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
      setJob(w.snapshot(session))
    }
  }
  const field = (key: keyof Form, label: string) => (
    <InputField
      key={key}
      label={t(label)}
      monospace
      value={form[key] ?? ""}
      disabled={pending || active}
      onChange={(value) => setForm((prev) => ({ ...prev, [key]: value }))}
    />
  )
  return (
    <PanelCard title={t("buildTitle")} extra={job ? <StateBadge state={job.state} /> : null}>
      {editing ? (
        <>
          {field("root", "root")}
          {field("directory", "dir")}
          {field("target", device.platform === "ios" ? "target" : "module")}
          {device.platform === "ios" && field("scheme", "scheme")}
          {field("appId", "appId")}
          {device.platform === "android" && (
            <>
              {field("variant", "variant")}
              {field("moduleDirectory", "moduleDirectory")}
              <SelectField
                label={t("delivery")}
                value={form.delivery ?? "apk"}
                options={[
                  { value: "apk", label: t("deliveryApk") },
                  { value: "bundle", label: t("deliveryBundle") },
                ]}
                disabled={pending || active}
                onChange={(delivery) =>
                  setForm((prev) => ({ ...prev, delivery: delivery as "apk" | "bundle" }))
                }
              />
            </>
          )}
          <NativeDiscovery
            runtime={runtime}
            session={session}
            form={form}
            onChoose={(v) => setForm((prev) => ({ ...prev, ...v }))}
          />
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            disabled={pending || active}
            variant="outline"
            onClick={() =>
              void work(async () => {
                await w.configure(session, form)
                setProject(w.project(session))
                setEditing(false)
                setLogs("")
              })
            }
          >
            {t("pin")}
          </Button>
        </>
      ) : (
        project && (
          <>
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-medium text-xs">{t("chosen")}</span>
              <pre className="m-0 rounded-md bg-muted/30 p-2 whitespace-pre-wrap break-all font-mono text-xs">
                {project.root +
                  " · " +
                  project.directory +
                  "\n" +
                  project.target +
                  (project.scheme ? " / " + project.scheme : "") +
                  "\n" +
                  project.appId +
                  (project.variant ? " · " + project.variant + " / " + project.delivery : "") +
                  " → " +
                  project.device}
              </pre>
            </div>
            <CardDescription className="text-xs">{t("trust")}</CardDescription>
            <p className="text-xs text-muted-foreground">{t("window")}</p>
            <div className="flex flex-col gap-2">
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                disabled={pending || active}
                onClick={() =>
                  void work(() => {
                    setLogs("")
                    runtime.startBuild(session)
                  })
                }
              >
                {t("runBuild")}
              </Button>
              <div className="flex flex-wrap gap-2">
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  size="sm"
                  disabled={!active || pending}
                  variant="outline"
                  onClick={() => void work(() => w.cancel(session))}
                >
                  {t("cancelBuild")}
                </Button>
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  size="sm"
                  disabled={active || pending}
                  variant="outline"
                  onClick={() => {
                    setError("")
                    setEditing(true)
                  }}
                >
                  {t("edit")}
                </Button>
              </div>
            </div>
          </>
        )
      )}
      {job && (
        <>
          <Separator />
          <div role="status" className="flex min-w-0 flex-col gap-1">
            <p className="text-xs font-medium">{t("stage." + job.stage)}</p>
            {job.evidence && <p className="break-words text-xs">{job.evidence}</p>}
            {job.artifact && (
              <p className="break-all font-mono text-xs text-muted-foreground">{job.artifact}</p>
            )}
          </div>
          <LogDisclosure title={t("logs")} text={job.logs.join("")}>
            <p className="text-xs text-muted-foreground">{t("limit")}</p>
            {job.omittedLogChunks > 0 && (
              <Notice>
                {t("omitted")} {job.omittedLogChunks}
              </Notice>
            )}
          </LogDisclosure>
          {["verified", "launched-unverified"].includes(job.state) && (
            <Button
              className="h-auto min-h-8 max-w-full whitespace-normal break-words"
              size="sm"
              disabled={pending}
              variant="outline"
              onClick={() =>
                void work(async () => {
                  const v = await w.appLogs(session)
                  setLogs(v.scope + "\n" + v.text)
                })
              }
            >
              {t("appLogs")}
            </Button>
          )}
        </>
      )}
      {job && ["verified", "launched-unverified"].includes(job.state) && (
        <Button
          variant="outline"
          disabled={pending || active}
          onClick={() =>
            void work(async () => setRelaunchReceipt(await runtime.relaunchNative(session, job.id)))
          }
        >
          {t("nativeRelaunch")}
        </Button>
      )}
      {relaunchReceipt !== null && (
        <LogView label={t("nativeRelaunch")} text={JSON.stringify(relaunchReceipt, null, 2)} />
      )}
      {appLogs && <LogView label={t("appLogs")} text={appLogs} />}
      {error && <Notice error>{error}</Notice>}
      {project && !editing && (
        <NativePreparation key={project.bindingId} runtime={runtime} session={session} />
      )}
    </PanelCard>
  )
}
