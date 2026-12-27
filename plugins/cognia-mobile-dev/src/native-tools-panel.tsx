import { useState, useEffect } from "react"
import { Badge, Button, Separator } from "@cognia/plugin-ui"
import { setupFeatures, type SetupFeature } from "./toolchain"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  LogDisclosure,
  LogView,
  Notice,
  SectionDisclosure,
  SelectField,
  StateBadge,
} from "./panel-ui"
import type { MobileRuntime, Platform } from "./runtime"
import type { Form } from "./workflows"
import type { GradleCandidate } from "./native-project"
type Base = { runtime: MobileRuntime; session: string }
export function NativeDiscovery({
  runtime,
  session,
  form,
  onChoose,
}: Base & { form: Form; onChoose: (f: Partial<Form>) => void }) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<{
      platform: string
      projects?: string[]
      schemes?: string[]
      candidates?: GradleCandidate[]
    } | null>(null)
  return (
    <SectionDisclosure title={t("discoverTargets")}>
      <p className="text-xs text-muted-foreground">
        {t(
          runtime.status(session)?.platform === "android"
            ? "gradleDiscoveryNotice"
            : "xcodeDiscoveryNotice",
        )}
      </p>
      <Button
        variant="outline"
        disabled={busy || !form.root}
        onClick={() =>
          void (async () => {
            setBusy(true)
            setError("")
            try {
              setResult(
                await runtime.flows.discoverTargets(
                  session,
                  form.root,
                  form.directory,
                  form.target,
                ),
              )
            } catch (e) {
              setError(String(e))
            } finally {
              setBusy(false)
            }
          })()
        }
      >
        {t("discoverNow")}
      </Button>
      {result?.projects && (
        <SelectField
          label={t("target")}
          value={form.target}
          options={result.projects.map((v) => ({ value: v, label: v }))}
          onChange={(target) => onChoose({ target })}
        />
      )}
      {result?.schemes && (
        <SelectField
          label={t("scheme")}
          value={form.scheme}
          options={result.schemes.map((v) => ({ value: v, label: v }))}
          onChange={(scheme) => onChoose({ scheme })}
        />
      )}
      {result?.candidates && (
        <SelectField
          label={t("candidateVariant")}
          value=""
          options={result.candidates.map((v, i) => ({
            value: String(i),
            label: v.module + " · " + v.variant + " · " + v.action,
          }))}
          onChange={(i) => {
            const c = result.candidates?.[Number(i)]
            if (c)
              onChoose({
                target: c.module,
                variant: c.variant,
                delivery: c.action === "bundle" ? "bundle" : "apk",
              })
          }}
        />
      )}
      {result && (
        <LogDisclosure title={t("discoveryOutput")} text={JSON.stringify(result, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
export function NativePreparation({ runtime, session }: Base) {
  const t = usePluginTranslations("cognia-mobile-dev"),
    w = runtime.flows
  const [evidence, setEvidence] = useState<Awaited<ReturnType<typeof w.dependencyEvidence>> | null>(
      null,
    ),
    [status, setStatus] = useState(() => w.preparation(session)),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  const active = status?.state === "running"
  useEffect(() => {
    const timer = setInterval(() => setStatus(w.preparation(session)), 1000)
    return () => clearInterval(timer)
  }, [w, session])
  const work = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      setStatus(w.preparation(session))
    }
  }
  return (
    <SectionDisclosure
      title={t("dependencyPrep")}
      extra={status ? <StateBadge state={status.state} /> : undefined}
    >
      <p className="text-xs text-muted-foreground">{t("dependencyNotice")}</p>
      <Button
        variant="outline"
        disabled={busy || active}
        onClick={() => void work(async () => setEvidence(await w.dependencyEvidence(session)))}
      >
        {t("dependencyDetect")}
      </Button>
      {evidence && (
        <>
          <LogDisclosure title={t("dependencyEvidence")} text={JSON.stringify(evidence, null, 2)} />
          {evidence.actions.map((k) => (
            <Button
              key={k}
              variant="outline"
              disabled={busy || active}
              onClick={() =>
                void work(async () => {
                  await runtime.prepareNative(
                    session,
                    k as "spm" | "pods" | "pods-locked" | "gradle",
                  )
                })
              }
            >
              {t("dependency." + k)}
            </Button>
          ))}
          {!evidence.actions.length && <Notice>{t("dependencyNone")}</Notice>}
        </>
      )}
      {status && (
        <>
          <Separator />
          {status.message && <Notice>{status.message}</Notice>}
          <LogDisclosure title={t("logs")} text={status.logs.join("")} />
        </>
      )}
      {active && (
        <Button variant="outline" disabled={busy} onClick={() => w.cancelPreparation(session)}>
          {t("cancelBuild")}
        </Button>
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
export function ToolchainPanel({
  runtime,
  platform,
}: {
  runtime: MobileRuntime
  platform: Platform
}) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [feature, setFeature] = useState<SetupFeature>(() => runtime.setupPreference().feature)
  const [manual, setManual] = useState<{
    platform: Platform
    feature: SetupFeature
    serial: number
  } | null>(null)
  const [state, setState] = useState<Awaited<ReturnType<MobileRuntime["toolchain"]>> | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    const abort = new AbortController()
    setBusy(true)
    setState(null)
    setError("")
    // First entry: PATH-only and selected platform. Explicit recheck also
    // verifies the selected SDK executable without booting or installing.
    void runtime
      .toolchain(
        platform,
        feature,
        manual?.platform === platform && manual.feature === feature,
        abort.signal,
      )
      .then(
        (next) => {
          if (!abort.signal.aborted) {
            setState(next)
            setBusy(false)
          }
        },
        (e) => {
          if (!abort.signal.aborted) {
            setError(String(e))
            setBusy(false)
          }
        },
      )
    return () => abort.abort()
  }, [runtime, platform, feature, manual])
  const [inventory, setInventory] = useState<{ platform: Platform; data: unknown } | null>(null)
  const [inventoryBusy, setInventoryBusy] = useState(false)
  const report = state?.platform === platform && state.feature === feature ? state : null
  const openDocs = async (name: string) => {
    setError("")
    try {
      await runtime.openToolchainHelp(platform, name)
    } catch (e) {
      setError(String(e))
    }
  }
  return (
    <SectionDisclosure
      title={t("toolchainTitle")}
      extra={
        <Badge
          variant={
            busy
              ? "secondary"
              : report?.selectedPathReady &&
                  report.unverified.length === 0 &&
                  report.missing.length === 0
                ? "outline"
                : "warning"
          }
        >
          {t(
            busy
              ? "setupChecking"
              : report?.selectedChecksReady
                ? "setupChecked"
                : report?.selectedPathReady &&
                    report.unverified.length === 0 &&
                    report.missing.length === 0
                  ? "setupPathReady"
                  : "setupNeedsAttention",
          )}
        </Badge>
      }
    >
      <p className="text-xs text-muted-foreground">{t("toolchainNotice")}</p>
      <SelectField
        label={t("setupFeatureTitle")}
        value={feature}
        options={setupFeatures.map((v) => ({ value: v, label: t("setupFeature." + v) }))}
        onChange={(v) => {
          setManual(null)
          setFeature(v as SetupFeature)
        }}
      />
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => setManual((v) => ({ platform, feature, serial: (v?.serial ?? 0) + 1 }))}
      >
        {t("toolchainRun")}
      </Button>
      <Button
        variant="outline"
        disabled={busy || inventoryBusy}
        onClick={() =>
          void (async () => {
            setInventoryBusy(true)
            setError("")
            try {
              setInventory({ platform, data: await runtime.virtualDeviceInventory(platform) })
            } catch (e) {
              setError(String(e))
            } finally {
              setInventoryBusy(false)
            }
          })()
        }
      >
        {t("inventoryCheck")}
      </Button>
      {inventory?.platform === platform && (
        <LogView label={t("inventoryCheck")} text={JSON.stringify(inventory.data, null, 2)} />
      )}
      {report && (
        <div className="flex min-w-0 flex-col gap-2">
          {report.tools.map((v) => (
            <div key={v.name} className="flex min-w-0 flex-col gap-1 border-b pb-2">
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-xs break-all">{v.name}</code>
                <Badge
                  variant={v.status === "found" ? "outline" : v.required ? "warning" : "secondary"}
                >
                  {t("setupStatus." + v.status)}
                </Badge>
                <Badge variant="secondary">
                  {t(v.required ? "setupRequired" : "setupOptional")}
                </Badge>
              </div>
              <span className="text-xs text-muted-foreground">
                {t("setupCategory." + v.category)}
              </span>
              {v.path && <code className="break-all text-xs text-muted-foreground">{v.path}</code>}
              {v.status !== "found" && (
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto px-0 justify-start whitespace-normal"
                  onClick={() => void openDocs(v.name)}
                  aria-label={t("setupDocs") + " " + v.name}
                >
                  {t("setupDocs")}
                </Button>
              )}
            </div>
          ))}
          {report.sdk && (
            <Notice error={report.sdk.status !== "found"}>
              <p>
                {report.sdk.kind}: {t("setupStatus." + report.sdk.status)}
              </p>
              <p>{t(report.sdk.kind === "simctl" ? "setupXcodeScope" : "setupAdbScope")}</p>
              {report.sdk.status !== "found" && (
                <Button
                  variant="link"
                  size="sm"
                  onClick={() => void openDocs(report.sdk?.kind ?? "")}
                >
                  {t("setupDocs")}
                </Button>
              )}
            </Notice>
          )}
          <p className="text-xs text-muted-foreground">{t("setupProjectNote")}</p>
        </div>
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
