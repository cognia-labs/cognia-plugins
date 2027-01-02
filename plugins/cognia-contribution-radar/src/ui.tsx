import { useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import type { PluginContext } from "@cognia/plugin-sdk"
import { Badge, Button } from "@cognia/plugin-ui"
import { CircleCheck, CircleHelp, CircleMinus, EyeOff } from "lucide-react"
import type { Assessment } from "./proposal"
import metadata from "../plugin.json"
import type { Target } from "./targets"

const locales = metadata.i18n.locales
export type Strings = typeof locales.en
export const english = locales.en
export function useStrings(ctx: PluginContext): Strings {
  const locale = useSyncExternalStore(
    ctx.i18n.onLocaleChange,
    ctx.i18n.getCurrentLocale,
    ctx.i18n.getCurrentLocale
  )
  return locale.startsWith("zh") ? locales["zh-CN"] : english
}
export function date(t: Strings, value: number | string) {
  return new Date(value).toLocaleString(t === english ? "en" : "zh-CN")
}
export const panel = "rounded-lg border bg-card p-3 text-card-foreground"
export const hint = "text-xs text-muted-foreground leading-relaxed"
export function StateBadge({ t, state }: { t: Strings; state: Assessment["state"] | "ignored" }) {
  const icon = {
    recommended: CircleCheck,
    verify: CircleHelp,
    excluded: CircleMinus,
    ignored: EyeOff,
  }
  const colors = {
    recommended: "bg-success/10 border-success/30",
    verify: "bg-warning/10 border-warning/40",
    excluded: "bg-muted",
    ignored: "text-muted-foreground",
  }
  const Icon = icon[state]
  return (
    <Badge variant="outline" className={colors[state]}>
      <Icon aria-hidden className="size-3" />
      {t[state]}
    </Badge>
  )
}

export function Select({
  label,
  value,
  change,
  children,
}: {
  label: string
  value: string
  change: (value: string) => void
  children: ReactNode
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs font-medium">
      {label}
      <select
        className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm font-normal text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        value={value}
        onChange={(e) => change(e.currentTarget.value)}
      >
        {children}
      </select>
    </label>
  )
}

function explain(t: Strings, e: unknown) {
  if (!(e instanceof Error)) return t.error
  if (e.name === "ConstraintError") return t.pending
  if (e.name === "ZodError") return t.reviewFields
  switch (e.message) {
    case "repository":
      return t.wrongRepo
    case "verify":
      return t.stale
    case "author":
    case "access":
    case "root":
    case "project":
    case "pending":
    case "mismatch":
    case "matches":
    case "changed":
    case "inFlight":
      return t[e.message]
    default:
      return t.error
  }
}
export function useAction(t: Strings) {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const run = async (action: () => Promise<unknown>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (e) {
      setError(explain(t, e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return {
    busy,
    run,
    error: error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : null,
    clear: () => setError(""),
  }
}
export function TargetInfo({ t, target }: { t: Strings; target: Target }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm [overflow-wrap:anywhere]">
      <dt className={hint}>{t.workspace}</dt>
      <dd>{target.projectName}</dd>
      <dt className={hint}>{t.projectTitle}</dt>
      <dd>
        {target.key} · {target.name}
      </dd>
      <dt className={hint}>{t.rootName}</dt>
      <dd>{target.rootName}</dd>
      <dt className={hint}>{t.expectedAccount}</dt>
      <dd>
        {target.expectedLogin ? "@" + target.expectedLogin + " · " : ""}
        {t.notAuthorized}
      </dd>
    </dl>
  )
}
export function External({
  ctx,
  url,
  t,
  children,
}: {
  ctx: PluginContext
  url: string
  t: Strings
  children: ReactNode
}) {
  const [error, setError] = useState(false)
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="link"
        className="h-auto max-w-full whitespace-normal px-0 text-left"
        onClick={async () => {
          try {
            setError(!(await ctx.ui.openExternalUrl(url)))
          } catch {
            setError(true)
          }
        }}
      >
        {children}
      </Button>
      {error && <span role="alert">{t.linkFailed}</span>}
    </>
  )
}
export function Jump({
  ctx,
  href,
  children,
  icon,
  primary,
}: {
  ctx: PluginContext
  href: string
  children: string
  icon?: ReactNode
  primary?: boolean
}) {
  const t = useStrings(ctx)
  const [error, setError] = useState(false)
  return (
    <>
      <Button
        size="sm"
        variant={icon ? "ghost" : primary ? "default" : "outline"}
        className={icon ? "size-8 p-0" : primary ? "w-full" : undefined}
        aria-label={icon ? children : undefined}
        title={icon ? children : undefined}
        onClick={() => setError(ctx.ui.navigate(href) === false)}
      >
        {icon ?? children}
      </Button>
      {error && <span role="alert">{t.linkFailed}</span>}
    </>
  )
}
export const botsPath = (id: string) => "/bots?bot=" + encodeURIComponent(id)
