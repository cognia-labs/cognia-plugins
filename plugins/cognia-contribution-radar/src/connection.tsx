import { useState } from "react"
import type { PluginContext } from "@cognia/plugin-sdk"
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
} from "@cognia/plugin-ui"
import type { Targets, Target } from "./targets"
import type { Subscription } from "./store"
import { type Strings, Select, hint, panel, useAction, TargetInfo } from "./ui"

type Workspaces = Awaited<ReturnType<PluginContext["project"]["listProjects"]>>
type Props = {
  t: Strings
  targets: Targets
  sub: Subscription
  projects: Workspaces
  select: (id: string) => void
}

function ConnectionForm({ t, targets, sub, projects, select }: Props) {
  const choices = projects.filter((p) => !sub.projectId || p.id === sub.projectId)
  const [workspace, setWorkspace] = useState(choices.length === 1 ? choices[0].id : "")
  const [key, setKey] = useState("")
  const [expected, setExpected] = useState("")
  const [selectedRoot, setRoot] = useState("")
  const [preview, setPreview] = useState<Target>()
  const { busy, run, error, clear } = useAction(t)
  const roots = choices.find((p) => p.id === workspace)?.roots.filter((r) => r.path.trim()) ?? []
  const root = roots.length === 1 ? roots[0].id : selectedRoot
  const reset = () => {
    setPreview(undefined)
    clear()
  }
  if (!choices.length) return <p role="status">{t.noWorkspace}</p>
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        void run(async () => {
          if (preview) select((await targets.subscribe(preview)).id)
          else setPreview(await targets.resolve(sub.id, workspace, key, root, expected))
        })
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <Select
          label={t.workspace}
          value={workspace}
          change={(v) => {
            setWorkspace(v)
            setRoot("")
            reset()
          }}
        >
          <option disabled value="">
            {t.chooseWorkspace}
          </option>
          {choices.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Select
          label={t.rootName}
          value={root}
          change={(v) => {
            setRoot(v)
            reset()
          }}
        >
          <option disabled value="">
            {t.chooseRoot}
          </option>
          {roots.map((r) => (
            <option value={r.id} key={r.id}>
              {r.label ? r.label + " · " : ""}
              {r.path}
            </option>
          ))}
        </Select>
        {workspace && !roots.length && <p role="status">{t.noWorkspace}</p>}
        <label className="block space-y-1 text-xs font-medium">
          {t.projectKey}
          <Input
            autoComplete="off"
            required
            value={key}
            onChange={(e) => {
              setKey(e.currentTarget.value)
              reset()
            }}
          />
        </label>
        <label className="block space-y-1 text-xs font-medium">
          {t.expectedAccount}
          <Input
            autoComplete="off"
            value={expected}
            maxLength={100}
            placeholder={t.optional}
            onChange={(e) => {
              setExpected(e.currentTarget.value)
              reset()
            }}
          />
        </label>
        <p className={hint}>{t.tentative}</p>
      </fieldset>
      {preview && (
        <div className={panel + " space-y-2"}>
          <p className="break-all font-medium">
            {sub.repo?.fullName} · @{sub.repo?.login}
          </p>
          <TargetInfo t={t} target={preview} />
          {!preview.repoBinding && <p className={hint}>{t.explicit}</p>}
        </div>
      )}
      {error}
      <Button type="submit" disabled={busy || !workspace || !root || !key.trim()}>
        {preview ? t.saveTarget : t.checkTarget}
      </Button>
    </form>
  )
}

export function Connection(props: Props) {
  const { t } = props
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          {t.connect}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t.close} className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t.connect}</DialogTitle>
          <DialogDescription>{t.targetHint}</DialogDescription>
        </DialogHeader>
        {open && (
          <ConnectionForm
            {...props}
            select={(id) => {
              props.select(id)
              setOpen(false)
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
export function Disconnect({
  t,
  target,
  targets,
  select,
}: Pick<Props, "t" | "targets" | "select"> & { target: Target }) {
  const [open, setOpen] = useState(false)
  const { busy, run, error } = useAction(t)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost">
          {t.disconnect}
        </Button>
      </DialogTrigger>
      <DialogContent closeLabel={t.close}>
        <DialogHeader>
          <DialogTitle>{t.disconnect}</DialogTitle>
          <DialogDescription>{t.disconnectHint}</DialogDescription>
        </DialogHeader>
        <TargetInfo t={t} target={target} />
        {error}
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await targets.unsubscribe(target)
              select("")
              setOpen(false)
            })
          }
        >
          {t.confirmDisconnect}
        </Button>
      </DialogContent>
    </Dialog>
  )
}
