import { useState } from "react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Button } from "@cognia/plugin-ui"
import { InputField, LogView, Notice, SectionDisclosure, SelectField } from "./panel-ui"
import type { MobileRuntime, Binding } from "./runtime"
export function DeviceEnvironmentPanel({
  runtime,
  session,
  device,
}: {
  runtime: MobileRuntime
  session: string
  device: Binding
}) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const [kind, setKind] = useState("orientation"),
    [orientation, setOrientation] = useState("portrait"),
    [lat, setLat] = useState(""),
    [lon, setLon] = useState(""),
    [battery, setBattery] = useState(""),
    [plugged, setPlugged] = useState(""),
    [speed, setSpeed] = useState(""),
    [delay, setDelay] = useState(""),
    [label, setLabel] = useState("")
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<unknown>(null)
  const options = (values: string[], prefix?: string) =>
    values.map((v) => ({ value: v, label: prefix ? t(prefix + v) : v }))
  const kinds =
    device.platform === "ios"
      ? ["orientation", "location", "clear-location"]
      : ["orientation", "location", "battery", "reset-battery", "network", "save-snapshot"]
  const perform = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError("")
    try {
      setResult(await fn())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const operation = () => {
    switch (kind) {
      case "orientation":
        return { kind, orientation }
      case "location":
        if (!lat.trim() || !lon.trim()) throw Error("Enter latitude and longitude")
        return { kind, latitude: Number(lat), longitude: Number(lon) }
      case "battery":
        return {
          kind,
          ...(battery.trim() ? { level: Number(battery) } : {}),
          ...(plugged ? { plugged } : {}),
        }
      case "network":
        return { kind, ...(speed ? { speed } : {}), ...(delay ? { delay } : {}) }
      case "save-snapshot":
        return { kind, ...(label.trim() ? { label: label.trim() } : {}) }
      case "clear-location":
      case "reset-battery":
        return { kind }
      default:
        throw Error("Unknown environment action")
    }
  }
  return (
    <SectionDisclosure title={t("envTitle")}>
      <p className="text-xs text-muted-foreground">{t("envNotice")}</p>
      <SelectField
        label={t("envAction")}
        value={kind}
        disabled={busy}
        options={options(kinds, "envKind.")}
        onChange={setKind}
      />
      {kind === "orientation" && (
        <SelectField
          label={t("envOrientation")}
          value={orientation}
          disabled={busy}
          options={options([
            "portrait",
            "portrait_upside_down",
            "landscape_left",
            "landscape_right",
          ])}
          onChange={setOrientation}
        />
      )}
      {kind === "location" && (
        <>
          <InputField label={t("envLat")} value={lat} disabled={busy} onChange={setLat} />
          <InputField label={t("envLon")} value={lon} disabled={busy} onChange={setLon} />
        </>
      )}
      {kind === "battery" && (
        <>
          <InputField
            label={t("envBattery")}
            value={battery}
            disabled={busy}
            onChange={setBattery}
          />
          <SelectField
            label={t("envPlugged")}
            value={plugged}
            disabled={busy}
            options={options(["ac", "usb", "wireless", "none"])}
            onChange={setPlugged}
          />
        </>
      )}
      {kind === "network" && (
        <>
          <SelectField
            label={t("envSpeed")}
            value={speed}
            disabled={busy}
            options={options(["gsm", "edge", "lte", "full"])}
            onChange={setSpeed}
          />
          <SelectField
            label={t("envDelay")}
            value={delay}
            disabled={busy}
            options={options(["gprs", "edge", "umts", "none"])}
            onChange={setDelay}
          />
        </>
      )}
      {kind === "save-snapshot" && (
        <>
          <InputField
            label={t("envSnapshotLabel")}
            value={label}
            onChange={setLabel}
            disabled={busy}
          />
          <Notice>{t("envSnapshotNotice")}</Notice>
        </>
      )}
      <Button
        disabled={busy}
        onClick={() => void perform(async () => runtime.applyEnvironment(session, operation()))}
      >
        {t("envApply")}
      </Button>
      {device.platform === "android" && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void perform(() => runtime.listSnapshots(session))}
        >
          {t("envListSnapshots")}
        </Button>
      )}
      {result !== null && (
        <LogView label={t("envReceipt")} text={JSON.stringify(result, null, 2)} />
      )}
      {error && <Notice error>{error}</Notice>}
    </SectionDisclosure>
  )
}
