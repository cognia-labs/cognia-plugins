import { useEffect, useState } from "react"
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Textarea,
} from "@cognia/plugin-ui"
import type { IssueWire } from "@cognia/plugin-sdk/api/issues"
import type { Imports } from "./imports"
import type { Candidate, Repository } from "./github"
import type { Feed } from "./store"
import type { Target } from "./targets"
import { lastIntent, currentRevision, needsReview, readyToImport, type Note } from "./notebook"
import { assess, draftWithModel, fields, template, type Draft } from "./proposal"
import {
  type Strings,
  TargetInfo,
  Jump,
  hint,
  panel,
  useAction,
  english,
  date,
  botsPath,
} from "./ui"
import { EvidencePanel, Quoted, SnapshotText } from "./evidence"
import { ImportPanel } from "./import-panel"

type Base = { imports: Imports; t: Strings; feed: Feed; item: Candidate }
type Props = Base & { target?: Target; note?: Note; waiting: boolean }
type Connected = Base & { target: Target; note: Note; repo: Repository }
const keys = ["goal", "scope", "exclude", "acceptance", "tests"] as const

function History({ t, note }: { t: Strings; note: Note }) {
  return (
    <details>
      <summary className="cursor-pointer font-medium">
        {t.history} ({note.revisions.length})
      </summary>
      {note.revisions
        .slice()
        .reverse()
        .map((r) => (
          <details key={r.number} className="my-2 border-l pl-3">
            <summary className="cursor-pointer">
              {t.revision} {r.number} · {date(t, r.confirmedAt)}
            </summary>
            <SnapshotText {...{ t, item: r.item, repo: r.repo }} />
            {keys.map((key) => (
              <div className="my-2" key={key}>
                <h5 className="font-medium">{t[key]}</h5>
                <Quoted text={r.draft[key]} />
              </div>
            ))}
          </details>
        ))}
    </details>
  )
}
function LocalIssue({
  t,
  imports,
  target,
  id,
  scan,
  revision,
}: {
  t: Strings
  imports: Imports
  target: Target
  id: string
  scan?: string
  revision: number
}) {
  const [local, setLocal] = useState<IssueWire | null>()
  const { ctx } = imports.radar
  useEffect(() => {
    let live = true
    const read = () =>
      ctx.issues
        .get(id)
        .then((value) => {
          if (live)
            setLocal(
              value?.id === id &&
                value.projectId === target.projectId &&
                value.issueProjectId === target.issueProjectId
                ? value
                : null
            )
        })
        .catch(() => {
          if (live) setLocal(null)
        })
    void read()
    window.addEventListener("focus", read)
    return () => {
      live = false
      window.removeEventListener("focus", read)
    }
  }, [ctx, id, target.projectId, target.issueProjectId, scan])
  return (
    <div className={panel + " space-y-2"}>
      <h4 className="font-semibold">{t.localCopy}</h4>
      <p className={hint}>{t.linkedFrom.replace("{revision}", String(revision))}</p>
      {local ? (
        <>
          <p>
            {local.identifier} · {local.title}
          </p>
          <Quoted text={local.description || t.notSet} />
          <Jump ctx={ctx} href={"/issues?id=" + encodeURIComponent(id)}>
            {t.openIssue}
          </Jump>
        </>
      ) : (
        <p role="status">{local === null ? t.localMissing : t.loading}</p>
      )}
      <p className={hint}>{t.localProtected}</p>
    </div>
  )
}
function Editor({ t, imports, target, note, feed, item, repo }: Connected) {
  const { ctx, signal } = imports.radar
  const [draft, setDraft] = useState<Draft>(() => note.draft ?? template(item, repo, t !== english))
  const [status, setStatus] = useState<string>("")
  const [ask, setAsk] = useState(false)
  const [related, setRelated] = useState<"related" | "relatedUnknown">()
  const { busy, run, error, clear } = useAction(t)
  const previous = currentRevision(note)
  const changed = previous && needsReview(note, item, repo, target)
  const intent = lastIntent(note)
  const pending = intent && !intent.localId
  const valid = fields.safeParse(draft)
  const edited = valid.success && JSON.stringify(valid.data) !== JSON.stringify(previous?.draft)
  const canConfirm =
    assess(item, feed).state === "recommended" &&
    valid.success &&
    !pending &&
    !note.ignored &&
    (!previous || changed || edited)
  const canImport = valid.success && !edited && readyToImport(note, item, feed, target)
  useEffect(() => {
    let mounted = true
    imports
      .related(target, item)
      .then((yes) => {
        if (mounted) setRelated(yes ? "related" : undefined)
      })
      .catch(() => {
        if (mounted) setRelated("relatedUnknown")
      })
    return () => {
      mounted = false
    }
  }, [imports, target.id, item.key, feed.scanId])

  const generate = () =>
    run(async () => {
      setAsk(false)
      const result = await draftWithModel(ctx, item, draft, true, signal.signal)
      setStatus(t[result.status])
      if (result.status === "suggestion") setDraft(result.draft)
    })
  return (
    <div className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TargetInfo {...{ t, target }} />
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => run(() => imports.notes.ignore(target, item, !note.ignored))}
        >
          {note.ignored ? t.restore : t.ignore}
        </Button>
      </div>
      {related && (
        <p role="status" className="rounded-md bg-muted p-2">
          {t[related]}
        </p>
      )}
      {intent?.localId && (
        <LocalIssue
          {...{ t, imports, target }}
          id={intent.localId}
          revision={intent.revision}
          scan={feed.scanId}
        />
      )}
      {changed && (
        <div className={panel + " space-y-3"}>
          <p role="alert" className="font-medium">
            {t.changes}
          </p>
          <h4 className="font-semibold">
            {t.previous} · {t.revision} {previous.number}
          </h4>
          <p className={hint}>
            {t.rootName} · {previous.rootPath} · {t.expectedAccount} ·{" "}
            {previous.expectedLogin || t.notAuthorized}
          </p>
          <SnapshotText t={t} item={previous.item} repo={previous.repo} />
          <h4 className="font-semibold">{t.latest}</h4>
          <p className={hint}>
            {t.rootName} · {target.rootPath} · {t.expectedAccount} ·{" "}
            {target.expectedLogin || t.notAuthorized}
          </p>
          <SnapshotText {...{ t, item, repo }} />
        </div>
      )}
      {previous && <History {...{ t, note }} />}
      {note.imports.at(-1)?.deniedAt && (
        <p role="alert" className="text-destructive">
          {t.denied}
        </p>
      )}
      {pending && (
        <ImportPanel {...{ t, imports, item, target, intent }} revision={intent.revision} />
      )}
      {!note.ignored && !pending && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-semibold">
              {t.reviewTitle} · {previous ? t.revision + " " + previous.number : t.draft}
            </h4>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || ask}
              onClick={() => {
                setAsk(true)
                setStatus("")
              }}
            >
              {t.model}
            </Button>
          </div>
          {ask && (
            <div className={panel + " space-y-2"}>
              <p>{t.consent}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={generate}>
                  {t.send}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setAsk(false)
                    setStatus(t.declined)
                  }}
                >
                  {t.cancel}
                </Button>
              </div>
            </div>
          )}
          {status && <p role="status">{status}</p>}
          <fieldset className="min-w-0 space-y-2" disabled={busy || ask}>
            {keys.map((k) => (
              <label key={k} className="block space-y-1 font-medium">
                {t[k]}
                <Textarea
                  required
                  rows={2}
                  className="font-normal"
                  maxLength={4000}
                  value={draft[k]}
                  onChange={(e) => {
                    setDraft({ ...draft, [k]: e.currentTarget.value })
                    setStatus("")
                    clear()
                  }}
                />
              </label>
            ))}
            {!valid.success && <p role="alert">{t.reviewFields}</p>}
            {previous && edited && <p role="status">{t.draftChanged}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={!valid.success}
                onClick={() =>
                  run(async () => {
                    await imports.notes.save(target, item, draft)
                    setStatus(t.saved)
                  })
                }
              >
                {t.save}
              </Button>
              <Button
                disabled={!canConfirm}
                onClick={() =>
                  run(async () => {
                    await imports.notes.confirm(target, item, draft, repo)
                    setStatus("")
                  })
                }
              >
                {t.confirm}
              </Button>
            </div>
          </fieldset>
          {previous && !intent && !changed && !edited && !canImport && (
            <div className="space-y-2">
              <p role="status">{t.verifyAgain}</p>
              <Jump ctx={ctx} href={botsPath(feed.id)}>
                {t.refresh}
              </Jump>
            </div>
          )}
          {!busy && !ask && canImport && previous && (
            <ImportPanel
              key={[previous.number, feed.scanId, note.imports.length].join("-")}
              {...{ t, imports, item, target }}
              revision={previous.number}
            />
          )}
        </>
      )}
      {busy && <p role="status">{t.busy}</p>}
      {error}
    </div>
  )
}

export function Review({ imports, t, feed, item, target, note, waiting }: Props) {
  const [open, setOpen] = useState(false)
  const { repo } = feed
  if (!repo) return null
  if (waiting)
    return (
      <p role="status" className={hint}>
        {t.awaitingHost}
      </p>
    )
  const ctx = imports.radar.ctx
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          size="sm"
          aria-describedby={"radar-issue-" + item.id}
          variant={target ? "default" : "outline"}
        >
          {target ? t.review : t.showAll}
        </Button>
      </DialogTrigger>
      <DialogContent
        closeLabel={t.close}
        className="max-h-[90vh] overflow-y-auto text-sm [overflow-wrap:anywhere] sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="pr-6">
            #{item.number} · {item.title}
          </DialogTitle>
          <DialogDescription>{target ? t.proposalHint : t.needsTarget}</DialogDescription>
        </DialogHeader>
        {open && (
          <>
            <EvidencePanel {...{ item, feed, repo, ctx, t }} />
            {target && note && <Editor {...{ t, imports, feed, item, target, repo, note }} />}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
