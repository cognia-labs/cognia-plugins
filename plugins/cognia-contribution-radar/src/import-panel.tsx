import { useState } from "react"
import { Button, Input } from "@cognia/plugin-ui"
import type { IssueWire } from "@cognia/plugin-sdk/api/issues"
import type { Candidate } from "./github"
import type { Target } from "./targets"
import { RecordedRefusal, type Imports } from "./imports"
import type { Intent } from "./notebook"
import { type Strings, TargetInfo, hint, panel, useAction, date } from "./ui"
import { Quoted } from "./evidence"

type Props = {
  t: Strings
  imports: Imports
  item: Candidate
  target: Target
  revision: number
  intent?: Intent
}
export function ImportPanel({ t, imports, item, target, revision, intent }: Props) {
  const [matches, setMatches] = useState<IssueWire[]>()
  const [selected, select] = useState("")
  const [attempt, setAttempt] = useState("")
  const { busy, run, error } = useAction(t)
  const check = () =>
    run(async () => {
      setMatches(undefined)
      select("")
      setAttempt("")
      setMatches(await imports.find(target, item))
    })
  const apply = (action: () => Promise<unknown>) =>
    run(async () => {
      setMatches(undefined)
      try {
        await action()
      } catch (e) {
        if (!(e instanceof RecordedRefusal)) throw e
      }
    })
  return (
    <div className={panel + " space-y-3"}>
      {intent && (
        <div role="status" className="space-y-1">
          <h4 className="font-semibold">{t.pending}</h4>
          <p>{t.pendingHint}</p>
          <p className="select-text break-all">
            {t.attempt} · {intent.id}
          </p>
          <p className={hint}>
            {date(t, intent.createdAt)} · {t.revision} {intent.revision}
          </p>
        </div>
      )}
      <Button size="sm" variant="outline" disabled={busy} onClick={check}>
        {matches ? t.recheck : t.check}
      </Button>
      {matches && (
        <>
          <TargetInfo t={t} target={target} />
          <p className="break-all text-xs">
            {item.url} · {t.revision} {revision}
          </p>
          <p>{t.localOnly}</p>
          {matches.length > 0 ? (
            <fieldset className="min-w-0 space-y-2" disabled={busy}>
              <legend className="pb-2 font-medium">{t.match}</legend>
              {matches.map((m) => (
                <div key={m.id} className="space-y-2">
                  <label className="flex items-start gap-2 [overflow-wrap:anywhere]">
                    <input
                      className="mt-1 shrink-0"
                      type="radio"
                      name="localIssue"
                      value={m.id}
                      checked={selected === m.id}
                      onChange={() => select(m.id)}
                    />
                    <span>
                      {m.identifier || m.id} · {m.title}
                    </span>
                  </label>
                  {selected === m.id && <Quoted text={m.description || t.notSet} />}
                </div>
              ))}
              <Button
                disabled={!selected}
                onClick={() => apply(() => imports.bind(target, item, revision, selected))}
              >
                {t.reuse}
              </Button>
            </fieldset>
          ) : intent ? (
            <div className="space-y-2">
              <p role="status">{t.noMatches}</p>
              <label className="block">
                {t.absence}
                <Input
                  autoComplete="off"
                  value={attempt}
                  onChange={(e) => setAttempt(e.currentTarget.value)}
                />
              </label>
              <Button
                variant="outline"
                disabled={busy || attempt !== intent.id}
                onClick={() => apply(() => imports.confirmAbsent(target, item, intent.id))}
              >
                {t.absent}
              </Button>
            </div>
          ) : (
            <>
              <p>{t.none}</p>
              <Button
                disabled={busy}
                onClick={() => apply(() => imports.create(target, item, revision))}
              >
                {t.create}
              </Button>
            </>
          )}
        </>
      )}
      {busy && <p role="status">{t.busy}</p>}
      {error}
    </div>
  )
}
