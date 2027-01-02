import { useEffect, useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Button, Separator } from "@cognia/plugin-ui"
import {
  InputField,
  LogDisclosure,
  LogView,
  Notice,
  SectionDisclosure,
  StateBadge,
} from "./panel-ui"
import type { MobileRuntime } from "./runtime"
export function FlutterPanel({ runtime, session }: { runtime: MobileRuntime; session: string }) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    f = runtime.flutter
  const [project, setProject] = useState(() => f.project(session)),
    [root, setRoot] = useState(() => f.project(session)?.root ?? runtime.flows.rootHint()),
    [entry, setEntry] = useState(() => f.project(session)?.entry ?? "lib/main.dart"),
    [flavor, setFlavor] = useState(() => f.project(session)?.flavor ?? "")
  const [status, setStatus] = useState(() => f.status(session)),
    [editing, setEdit] = useState(!project),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [logs, setLogs] = useState(""),
    [expand, setExpand] = useState(false),
    [receipt, setReceipt] = useState<unknown>(null)
  const active = status && (status.ownsProcess || ["preparing", "starting", "running"].includes(status.phase))
  useEffect(() => {
    const timer = setInterval(() => {
      setStatus(f.status(session))
      if (expand) setLogs(f.output(session))
    }, 750)
    return () => clearInterval(timer)
  }, [f, session, expand])
  const run = async (fn: () => Promise<void> | void) => {
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setStatus(f.status(session))
    }
  }
  return (
    <SectionDisclosure
      title={t("flutterTitle")}
      extra={status ? <StateBadge state={status.phase} /> : undefined}
    >
      <p className="text-xs text-muted-foreground">{t("flutterNotice")}</p>
      {editing ? (
        <>
          <InputField
            label={t("flutterRoot")}
            value={root}
            onChange={setRoot}
            disabled={busy || !!active}
            monospace
          />
          <InputField
            label={t("flutterEntry")}
            value={entry}
            onChange={setEntry}
            disabled={busy || !!active}
            monospace
          />
          <InputField
            label={t("flutterFlavor")}
            value={flavor}
            onChange={setFlavor}
            disabled={busy || !!active}
          />
          <Button
            disabled={busy || !!active}
            onClick={() =>
              void run(async () => {
                await f.configure(session, root, entry, flavor)
                setProject(f.project(session))
                setEdit(false)
                setReceipt(null)
              })
            }
          >
            {t("flutterConfirm")}
          </Button>
        </>
      ) : (
        project && (
          <>
            <pre className="m-0 whitespace-pre-wrap break-all font-mono text-xs">
              {project.root +
                "\n" +
                project.entry +
                (project.flavor ? " · " + project.flavor : "") +
                "\n→ " +
                project.device}
            </pre>
            <Button
              variant="outline"
              disabled={busy || !!active}
              onClick={() =>
                void run(async () => {
                  await runtime.startFlutter(session, true)
                  setReceipt(null)
                })
              }
            >
              {t("flutterPrepare")}
            </Button>
            <Button
              disabled={busy || !!active}
              onClick={() =>
                void run(async () => {
                  await runtime.startFlutter(session, false)
                  setReceipt(null)
                })
              }
            >
              {t("flutterRun")}
            </Button>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={busy || !active}
                onClick={() => void run(async () => setReceipt(await runtime.stopFlutter(session)))}
              >
                {t("flutterStop")}
              </Button>
              <Button variant="outline" disabled={busy || !!active} onClick={() => setEdit(true)}>
                {t("edit")}
              </Button>
            </div>
            {status?.phase === "running" && (
              <>
                <Separator />
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    disabled={busy || !!status.pending}
                    onClick={() =>
                      void run(async () =>
                        setReceipt(await runtime.restartFlutter(session, status.runId, false)),
                      )
                    }
                  >
                    {t("flutterReload")}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={busy || !!status.pending}
                    onClick={() =>
                      void run(async () =>
                        setReceipt(await runtime.restartFlutter(session, status.runId, true)),
                      )
                    }
                  >
                    {t("flutterRestart")}
                  </Button>
                </div>
              </>
            )}
            {status?.message && <Notice>{status.message}</Notice>}
            {status?.pending?.uncertain && <Notice error>{t("flutterUncertain")}</Notice>}
            {receipt !== null && (
              <LogView label={t("flutterReceipt")} text={JSON.stringify(receipt, null, 2)} />
            )}
            <LogDisclosure
              title={t("flutterLogs")}
              text={logs}
              onOpenChange={(open) => {
                setExpand(open)
                if (open) setLogs(f.output(session))
              }}
            />
          </>
        )
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
