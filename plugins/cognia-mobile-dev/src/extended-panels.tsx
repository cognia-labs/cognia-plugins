import { useEffect, useRef, useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Badge, Button, Separator } from "@cognia/plugin-ui"
import {
  InputField,
  LogDisclosure,
  LogView,
  Notice,
  SectionDisclosure,
  SelectField,
  StateBadge,
} from "./panel-ui"
import type { MobileRuntime, Binding } from "./runtime"
import { selector } from "./qa"

type Base = { runtime: MobileRuntime; session: string }
function useWork() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const run = async (fn: () => Promise<void>) => {
    if (!alive.current || busy) return
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return { busy, error, run }
}
export function AvdPanel({
  runtime,
  session,
  bound,
  disabled,
}: Base & { bound: boolean; disabled: boolean }) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    avd = runtime.avds,
    { busy, error, run } = useWork()
  const [names, setNames] = useState<string[]>([]),
    [name, setName] = useState(""),
    [port, setPort] = useState(5554),
    [record, setRecord] = useState(() => avd.status(session)),
    [result, setResult] = useState("")
  useEffect(() => {
    const ticker = setInterval(() => setRecord(avd.status(session)), 2000)
    return () => clearInterval(ticker)
  }, [avd, session])
  return (
    <SectionDisclosure
      title={t("avdTitle")}
      extra={record?.running ? <StateBadge state="running" /> : undefined}
    >
      <p className="text-xs text-muted-foreground">{t("avdWarn")}</p>
      {record?.running ? (
        <>
          <div className="space-y-1">
            <p className="break-all font-mono text-xs">
              {record.name} → {record.expectedSerial}
            </p>
            <Badge variant="outline">
              {t("expiresAt")} {new Date(record.expiresAt).toLocaleTimeString()}
            </Badge>
          </div>
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            size="sm"
            disabled={busy || disabled}
            onClick={() =>
              void run(async () => {
                const v = await avd.readiness(session)
                setResult(v.ready ? t("avdReady") + " " + record.expectedSerial : v.reason)
              })
            }
          >
            {t("avdCheck")}
          </Button>
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            size="sm"
            disabled={busy || bound || disabled}
            onClick={() =>
              void run(async () => {
                await runtime.stopAvd(session)
                setRecord(avd.status(session))
                setResult("")
              })
            }
          >
            {t("avdStop")}
          </Button>
          <LogDisclosure title={t("avdLog")} text={record.logs} />
        </>
      ) : (
        <>
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            size="sm"
            disabled={busy || bound || disabled}
            onClick={() =>
              void run(async () => {
                setNames(await avd.list())
                setName("")
              })
            }
          >
            {t("avdList")}
          </Button>
          <SelectField
            label={t("avdChoose")}
            disabled={busy || bound || disabled || !names.length}
            value={name}
            onChange={setName}
            options={names.map((n) => ({ value: n, label: n }))}
          />
          <SelectField
            label={t("avdPort")}
            disabled={busy || bound || disabled}
            value={String(port)}
            onChange={(v) => setPort(Number(v))}
            options={Array.from({ length: 16 }, (_, i) => String(5554 + 2 * i)).map((v) => ({
              value: v,
              label: v,
            }))}
          />
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            disabled={!name || busy || bound || disabled}
            onClick={() =>
              void run(async () => {
                await runtime.startAvd(session, name, port)
                setRecord(avd.status(session))
                setResult("")
              })
            }
          >
            {t("avdStart")}
          </Button>
        </>
      )}
      {record && !record.running && (
        <LogDisclosure title={record.exit ?? t("avdLog")} text={record.logs} />
      )}
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("busy")}
        </p>
      )}
      {result && <Notice>{result}</Notice>}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
export function DevPanel({ runtime, session, device }: Base & { device: Binding }) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    dev = runtime.dev,
    { busy, error, run } = useWork()
  const [project, setProject] = useState(() => dev.project(session)),
    [path, setPath] = useState(
      () =>
        dev.project(session)?.root ??
        runtime.flows.project(session)?.root ??
        runtime.flows.rootHint(),
    ),
    [port, setPort] = useState(() => dev.status(session)?.port ?? 8081),
    [state, setState] = useState(() => dev.status(session)),
    [editing, setEdit] = useState(!project),
    [logs, setLogs] = useState(""),
    [expand, setExpand] = useState(false),
    [connection, setConnection] = useState("")
  const [expoMode, setExpoMode] = useState<"expo" | "custom">("expo"),
    [customApp, setCustomApp] = useState(() => runtime.flows.project(session)?.appId ?? ""),
    [advice, setAdvice] = useState<unknown>(null),
    [expoResult, setExpoResult] = useState<unknown>(null),
    [expoMarker, setExpoMarker] = useState("")
  const active = !!state?.ownsProcess || state?.phase === "starting" || state?.phase === "ready"
  useEffect(() => {
    const id = setInterval(() => {
      setState(dev.status(session))
      if (expand) setLogs(dev.output(session))
    }, 1000)
    return () => clearInterval(id)
  }, [dev, session, expand])
  return (
    <SectionDisclosure
      title={t("devTitle")}
      extra={state ? <StateBadge state={state.phase} /> : undefined}
    >
      <p className="text-xs text-muted-foreground">{t("metroNotice")}</p>
      {editing ? (
        <>
          <InputField
            label={t("devRoot")}
            value={path}
            onChange={setPath}
            disabled={active || busy}
            monospace
          />
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            disabled={active || busy || !path}
            onClick={() =>
              void run(async () => {
                await dev.configure(session, path)
                setProject(dev.project(session))
                setState(undefined)
                setEdit(false)
                setConnection("")
              })
            }
          >
            {t("devConfirm")}
          </Button>
        </>
      ) : (
        project && (
          <>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{project.framework}</Badge>
                <strong className="break-words text-sm">{project.name}</strong>
              </div>
              <p className="break-all font-mono text-xs text-muted-foreground">
                {project.root}
                <br />
                {project.device}
              </p>
            </div>
            <SelectField
              label={t("metroPort")}
              disabled={active || busy}
              value={String(port)}
              onChange={(v) => setPort(Number(v))}
              options={[8081, 8082, 8083, 8084].map((v) => ({
                value: String(v),
                label: String(v),
              }))}
            />
            <Button
              className="h-auto min-h-8 max-w-full whitespace-normal break-words"
              disabled={active || busy}
              onClick={() =>
                void run(async () => {
                  setConnection("")
                  await dev.start(session, port)
                  setState(dev.status(session))
                })
              }
            >
              {t("metroStart")}
            </Button>
            <div className="flex flex-wrap gap-2">
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                variant="outline"
                size="sm"
                disabled={!active || busy}
                onClick={() =>
                  void run(async () => {
                    await dev.stop(session)
                    setState(dev.status(session))
                  })
                }
              >
                {t("metroStop")}
              </Button>
              <Button
                className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                variant="outline"
                size="sm"
                disabled={active || busy}
                onClick={() => setEdit(true)}
              >
                {t("edit")}
              </Button>
            </div>
            {state && (
              <>
                <Separator />
                <div role="status" className="space-y-1 break-words text-xs">
                  <div className="font-mono">127.0.0.1:{state.port}</div>
                  {state.message && <p>{state.message}</p>}
                  {active && (
                    <Badge variant="outline">
                      {t("expiresAt")} {new Date(state.expiresAt).toLocaleTimeString()}
                    </Badge>
                  )}
                </div>
              </>
            )}
            {device.platform === "android" && state?.phase === "ready" && (
              <>
                <p className="text-xs text-muted-foreground">{t("metroReverse")}</p>
                <Button
                  className="h-auto min-h-8 max-w-full whitespace-normal break-words"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async () =>
                      setConnection(JSON.stringify(await runtime.connectMetro(session), null, 2)),
                    )
                  }
                >
                  {t("metroConnect")}
                </Button>
              </>
            )}
            {project && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void run(async () => setAdvice(await dev.packageAdvice(session)))}
              >
                {t("jsDependencyAdvice")}
              </Button>
            )}
            {advice !== null && (
              <LogView label={t("jsDependencyAdvice")} text={JSON.stringify(advice, null, 2)} />
            )}
            {project?.framework === "expo" && state?.phase === "ready" && (
              <>
                <Separator />
                <SelectField
                  label={t("expoClient")}
                  value={expoMode}
                  options={[
                    { value: "expo", label: t("expoGo") },
                    { value: "custom", label: t("expoCustom") },
                  ]}
                  disabled={busy}
                  onChange={(v) => setExpoMode(v as "expo" | "custom")}
                />
                {expoMode === "custom" && (
                  <InputField
                    label={t("expoAppId")}
                    value={customApp}
                    onChange={setCustomApp}
                    disabled={busy}
                    monospace
                  />
                )}
                <Notice>{t("expoNotice")}</Notice>
                <Button
                  disabled={busy || (expoMode === "custom" && !customApp.trim())}
                  onClick={() =>
                    void run(async () =>
                      setExpoResult(
                        await runtime.expoConnect(
                          session,
                          state.runId,
                          project.root,
                          expoMode,
                          customApp.trim(),
                        ),
                      ),
                    )
                  }
                >
                  {t("expoConnect")}
                </Button>
                {expoResult !== null && (
                  <>
                    <LogView
                      label={t("connectionResult")}
                      text={JSON.stringify(expoResult, null, 2)}
                    />
                    <InputField
                      label={t("expoMarker")}
                      value={expoMarker}
                      onChange={setExpoMarker}
                      disabled={busy}
                    />
                    <Button
                      variant="outline"
                      disabled={busy || !expoMarker.trim()}
                      onClick={() =>
                        void run(async () =>
                          setExpoResult(
                            await runtime.verifyExpoMarker(
                              session,
                              state.runId,
                              selector("label", expoMarker),
                            ),
                          ),
                        )
                      }
                    >
                      {t("expoVerify")}
                    </Button>
                  </>
                )}
              </>
            )}
            {connection && <LogView label={t("connectionResult")} text={connection} />}
            <LogDisclosure
              title={t("metroLogs")}
              text={logs}
              onOpenChange={(open) => {
                setExpand(open)
                if (open) setLogs(dev.output(session))
              }}
            />
          </>
        )
      )}
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("busy")}
        </p>
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
export function QaPanel({ runtime, session }: Base) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    { busy, error, run } = useWork()
  const [kind, setKind] = useState<"label" | "id">("label"),
    [value, setValue] = useState(""),
    [result, setResult] = useState<unknown>(null)
  const query = () => selector(kind, value)
  const data =
    result && typeof result === "object" ? (result as Record<string, unknown>) : undefined
  return (
    <SectionDisclosure title={t("qaTitle")}>
      <p className="text-xs text-muted-foreground">{t("qaNotice")}</p>
      <SelectField
        label={t("qaKind")}
        value={kind}
        disabled={busy}
        options={[
          { value: "label", label: t("qaLabel") },
          { value: "id", label: t("qaId") },
        ]}
        onChange={(v) => setKind(v as "label" | "id")}
      />
      <InputField label={t("qaValue")} value={value} onChange={setValue} disabled={busy} />
      <div className="flex flex-col gap-2">
        <Button
          className="h-auto min-h-8 max-w-full whitespace-normal break-words"
          variant="outline"
          size="sm"
          disabled={busy || !value}
          onClick={() => void run(async () => setResult(await runtime.find(session, query())))}
        >
          {t("qaFind")}
        </Button>
        <Button
          className="h-auto min-h-8 max-w-full whitespace-normal break-words"
          variant="outline"
          size="sm"
          disabled={busy || !value}
          onClick={() => void run(async () => setResult(await runtime.tapMatch(session, query())))}
        >
          {t("qaTap")}
        </Button>
        <div className="flex flex-wrap gap-2">
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            size="sm"
            disabled={busy || !value}
            onClick={() =>
              void run(async () =>
                setResult(await runtime.waitFor(session, query(), "present", 12000)),
              )
            }
          >
            {t("qaPresent")}
          </Button>
          <Button
            className="h-auto min-h-8 max-w-full whitespace-normal break-words"
            variant="outline"
            size="sm"
            disabled={busy || !value}
            onClick={() =>
              void run(async () =>
                setResult(await runtime.waitFor(session, query(), "absent", 12000)),
              )
            }
          >
            {t("qaAbsent")}
          </Button>
        </div>
      </div>
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("busy")}
        </p>
      )}
      {error && <Notice error>{error}</Notice>}
      {result !== null && (
        <>
          <div role="status" className="flex flex-wrap gap-2">
            {typeof data?.satisfied === "boolean" && (
              <StateBadge state={data.satisfied ? "conditionSatisfied" : "conditionTimeout"} />
            )}
            {data?.dispatched === true && <StateBadge state="dispatched" />}
            {typeof data?.count === "number" && (
              <Badge variant="outline">
                {t("matchCount")}: {data.count}
              </Badge>
            )}
          </div>
          <LogView label={t("qaResult")} text={JSON.stringify(result, null, 2)} />
        </>
      )}
    </SectionDisclosure>
  )
}
