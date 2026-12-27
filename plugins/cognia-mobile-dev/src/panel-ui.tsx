import { useId, type ReactNode } from "react"
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@cognia/plugin-ui"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"

export function SelectField({
  label,
  value,
  onChange,
  options,
  disabled,
  placeholder,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  options: Array<{ value: string; label: string }>
  disabled?: boolean
  placeholder?: string
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label id={id + "-label"} htmlFor={id}>
        {label}
      </Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} aria-labelledby={id + "-label"} size="sm" className="w-full min-w-0">
          <SelectValue placeholder={placeholder ?? label} />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
export function InputField({
  label,
  value,
  onChange,
  disabled,
  monospace = false,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  disabled?: boolean
  monospace?: boolean
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        className={monospace ? "h-8 font-mono text-xs" : "h-8"}
        value={value}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}
export function PanelCard({
  title,
  children,
  extra,
}: {
  title: string
  children: ReactNode
  extra?: ReactNode
}) {
  return (
    <Card className="min-w-0 gap-3 py-3">
      <CardHeader className="flex items-center justify-between gap-2 px-3">
        <CardTitle className="truncate text-sm" role="heading" aria-level={3}>
          {title}
        </CardTitle>
        {extra}
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3 px-3">{children}</CardContent>
    </Card>
  )
}
export function SectionDisclosure({
  title,
  children,
  extra,
}: {
  title: string
  children: ReactNode
  extra?: ReactNode
}) {
  return (
    <Collapsible asChild>
      <Card className="min-w-0 gap-0 py-0">
        <CardHeader className="flex flex-row items-center gap-1 px-2 py-1.5">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start group">
              <span
                aria-hidden="true"
                className="text-muted-foreground transition-transform group-data-[state=open]:rotate-90"
              >
                ▸
              </span>
              <span className="truncate">{title}</span>
            </Button>
          </CollapsibleTrigger>
          {extra}
        </CardHeader>
        <CollapsibleContent>
          <CardContent className="flex min-w-0 flex-col gap-3 px-3 pb-3">{children}</CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}
export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <Alert
      variant={error ? "destructive" : "default"}
      role={error ? "alert" : "status"}
      className="min-w-0 px-3 py-2"
    >
      <AlertDescription className="min-w-0 break-words text-xs">{children}</AlertDescription>
    </Alert>
  )
}
export function StateBadge({ state }: { state: string }) {
  const t = usePluginTranslations("cognia-mobile-dev")
  const variant =
    state === "verified" || state === "ready" || state === "bound" || state === "conditionSatisfied"
      ? "success"
      : state === "failed"
        ? "destructive"
        : state === "running" ||
            state === "starting" ||
            state === "launched-unverified" ||
            state === "requested" ||
            state === "conditionTimeout" ||
            state === "dispatched"
          ? "warning"
          : "secondary"
  return (
    <Badge variant={variant} className="shrink-0">
      {t("state." + state)}
    </Badge>
  )
}
export function LogView({ text, label }: { text: string; label: string }) {
  return (
    <ScrollArea
      className="h-56 w-full min-w-0 rounded-md border bg-muted/20"
      type="auto"
      aria-label={label}
      role="region"
    >
      <pre
        tabIndex={0}
        className="m-0 select-text whitespace-pre-wrap break-all p-2 font-mono text-xs"
      >
        {text}
      </pre>
    </ScrollArea>
  )
}
export function LogDisclosure({
  title,
  text,
  children,
  onOpenChange,
  defaultOpen,
}: {
  title: string
  text: string
  children?: ReactNode
  onOpenChange?: (open: boolean) => void
  defaultOpen?: boolean
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} onOpenChange={onOpenChange} className="min-w-0">
      <CollapsibleTrigger asChild>
        <Button size="sm" variant="ghost" className="group w-full justify-start px-1">
          <span
            aria-hidden="true"
            className="text-muted-foreground transition-transform group-data-[state=open]:rotate-90"
          >
            ▸
          </span>
          <span className="truncate">{title}</span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-2 pt-1">
        {children}
        <LogView text={text} label={title} />
      </CollapsibleContent>
    </Collapsible>
  )
}
