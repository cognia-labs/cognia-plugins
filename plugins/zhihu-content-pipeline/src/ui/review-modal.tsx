"use client"

/**
 * Review panel — the 选题 gate, the research the crew gathered, and the drafts
 * it saved, rendered as a plugin modal.
 *
 * Opened by the `/zhihu` slash command via
 * `ctx.modal.openModal(ReviewModal, undefined, { size: "lg" })`. The host
 * draws the dialog frame, its width and its close button; this body sets no
 * width of its own (a fixed one overflowed a 375px screen) and bounds only its
 * height, scrolling inside it. Tables are read through the activate-published
 * pipeline DB with `useLiveQuery`; host calls go through the published
 * `ReviewHost` (`db/runtime.ts`).
 */

import { useId, useRef, useState } from "react"
import { ChevronDownIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon } from "lucide-react"
import type { PluginModalProps } from "@cognia/plugin-sdk"
import { usePluginTranslations, type PluginTranslate } from "@cognia/plugin-sdk/api/i18n"
import {
  Button,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  cn,
  useLiveQuery,
} from "@cognia/plugin-ui"
import { getPipelineDb, getReviewHost } from "../db/runtime"
import {
  MissingReviewItemError,
  MissingTopicError,
  type PipelineDb,
  type ReviewPage,
  type PageCursor,
  type TopicRow,
  type DraftRow,
  type ResearchRow,
} from "../db/tables"
import { PLUGIN_ID } from "../ids"
import { startWritingForTopic, WriterLinkError } from "./start-writing"

/** 36px on touch-first narrow screens, compact from `sm` up. */
const TOUCH_BUTTON = "h-9 sm:h-8"

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

type Loaded<T> = { value: T } | { error: unknown }

function loadFailure(t: PluginTranslate, error: unknown) {
  if (error instanceof MissingReviewItemError)
    return t(error.kind === "draft" ? "review.draftGone" : "review.researchGone")
  return t("review.loadFailed", { message: messageOf(error) })
}

async function load<T>(read: Promise<T>): Promise<Loaded<T>> {
  try {
    return { value: await read }
  } catch (error) {
    return { error }
  }
}

function Body({
  db,
  view,
  id,
  bodyId,
}: {
  db: PipelineDb
  view: "drafts" | "research"
  id: string
  bodyId: string
}) {
  const t = usePluginTranslations(PLUGIN_ID)
  const result = useLiveQuery(
    () => load<ResearchRow | DraftRow>(view === "drafts" ? db.getDraft(id) : db.getResearch(id)),
    [db, view, id]
  )
  if (!result) return <p>{t("review.loading")}</p>
  if ("error" in result) {
    return (
      <p id={bodyId} role="alert">
        {loadFailure(t, result.error)}
      </p>
    )
  }
  const row = result.value
  if ("markdownBody" in row) {
    return (
      <pre
        id={bodyId}
        className="max-h-80 overflow-auto rounded-md bg-muted p-2 text-xs break-words whitespace-pre-wrap"
        data-testid="zhihu-review-draft-body"
      >
        {row.markdownBody}
      </pre>
    )
  }
  return (
    <div id={bodyId}>
      <p className="break-words whitespace-pre-wrap">{row.content}</p>
      {row.sourceUrl ? (
        <a
          href={row.sourceUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex min-h-9 items-center gap-1 break-all text-muted-foreground underline-offset-4 focus-visible:underline focus-visible:outline-none sm:min-h-0 [@media(hover:hover)]:hover:underline"
        >
          <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
          {t("review.researchSource")}: {row.sourceUrl}
        </a>
      ) : null}
    </div>
  )
}

const VIEWS = ["candidates", "research", "drafts"] as const

export function ReviewModal({ onClose }: PluginModalProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const db = getPipelineDb()
  const host = getReviewHost()
  const headingId = useId()
  const actionVersion = useRef(0)
  const [actionError, setActionError] = useState<string | MissingReviewItemError | null>(null)
  const [retryTopic, setRetryTopic] = useState<TopicRow | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [view, setView] = useState<ReviewPage["view"]>("candidates")
  const [history, setHistory] = useState<PageCursor[]>([])
  const before = history.at(-1)
  const request = useLiveQuery(
    async () =>
      db ? { before, view, result: await load(db.reviewPage(view, before)) } : undefined,
    [db, view, before]
  )
  const result = request?.view === view && request.before === before ? request.result : undefined
  const page = result && "value" in result ? result.value : undefined
  const next = page?.next
  const loadError = result && "error" in result ? loadFailure(t, result.error) : undefined

  function resetAction() {
    actionVersion.current += 1
    setActionError(null)
    setRetryTopic(null)
    return actionVersion.current
  }

  function navigate(section: ReviewPage["view"], cursors: PageCursor[]) {
    resetAction()
    setView(section)
    setHistory(cursors)
    setExpanded(new Set())
  }

  async function onStart(topic: TopicRow) {
    if (!db || !host) return
    const action = resetAction()
    setStarting(topic.id)
    try {
      await startWritingForTopic(topic, {
        startSeededSession: (input) => host.session.startSeededSession(input),
        db,
        switchSession: (id) => host.session.switchSession(id),
        sessionTitle: (title) => t("session.title", { title }),
      })
      if (action === actionVersion.current) onClose()
    } catch (error) {
      if (action !== actionVersion.current) return
      if (error instanceof WriterLinkError) {
        const removed = error.cause instanceof MissingTopicError
        if (!removed) setRetryTopic(topic)
        setActionError(
          t("review.linkFailed", {
            sessionId: error.sessionId,
            message: removed ? t("review.topicGone") : error.message,
          })
        )
      } else {
        setActionError(
          error instanceof MissingTopicError
            ? t("review.topicGone")
            : t("review.startFailed", { message: messageOf(error) })
        )
      }
    } finally {
      setStarting(null)
    }
  }

  async function onCopy(id: string) {
    if (!db || !host) return
    const action = resetAction()
    try {
      const draft = await db.getDraft(id)
      if (action !== actionVersion.current) return
      await host.clipboard.writeText(draft.markdownBody)
      if (action === actionVersion.current) host.ui.showToast(t("review.draftCopied"), "success")
    } catch (error) {
      if (action !== actionVersion.current) return
      setActionError(
        error instanceof MissingReviewItemError
          ? error
          : t("review.draftCopyFailed", { message: messageOf(error) })
      )
    }
  }

  async function onOpenSession(sessionId: string) {
    if (!host) return
    const action = resetAction()
    try {
      await host.session.switchSession(sessionId)
      if (action === actionVersion.current) onClose()
    } catch (error) {
      if (action !== actionVersion.current) return
      setActionError(t("review.draftOpenFailed", { message: messageOf(error) }))
    }
  }

  const toggle = (id: string) =>
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="zhihu-review">
      <DialogHeader>
        <DialogTitle id={headingId}>{t("review.title")}</DialogTitle>
        <DialogDescription>{t("review.subtitle")}</DialogDescription>
      </DialogHeader>

      <div className="-mx-1 flex max-h-[70dvh] min-w-0 flex-col gap-5 overflow-y-auto px-1">
        {!db ? (
          <p className="text-xs text-muted-foreground" data-testid="zhihu-review-no-storage">
            {t("review.storageUnavailable")}
          </p>
        ) : null}

        {loadError ? (
          <p role="alert" className="text-xs text-destructive">
            {loadError}
          </p>
        ) : null}
        {actionError ? (
          <p role="alert" className="text-xs text-destructive" data-testid="zhihu-review-error">
            {typeof actionError === "string" ? actionError : loadFailure(t, actionError)}
            {retryTopic ? (
              <Button
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                onClick={() => void onStart(retryTopic)}
              >
                {t("review.linkRetry")}
              </Button>
            ) : null}
          </p>
        ) : null}

        {db ? (
          <div className="flex flex-wrap gap-1" role="group" aria-label={t("review.title")}>
            {VIEWS.map((section) => (
              <Button
                key={section}
                aria-pressed={view === section}
                variant={view === section ? "default" : "outline"}
                size="sm"
                className={TOUCH_BUTTON}
                onClick={() => navigate(section, [])}
              >
                {t(`review.${section}`)}
              </Button>
            ))}
          </div>
        ) : null}
        {db && !result ? (
          <p className="text-xs text-muted-foreground">{t("review.loading")}</p>
        ) : null}
        {page?.view === "candidates" ? (
          page.rows.length === 0 ? (
            <div className="space-y-2" data-testid="zhihu-review-empty">
              <p className="text-xs text-muted-foreground">{t("review.empty")}</p>
              <Button
                variant="outline"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={!host}
                onClick={() => {
                  if (host?.ui.navigate("/workflows")) onClose()
                }}
              >
                {t("review.openWorkflows")}
              </Button>
            </div>
          ) : (
            <ul className="divide-y">
              {page.rows.map((topic) => (
                <li
                  key={topic.id}
                  className="flex flex-col gap-2 py-2 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-sm font-medium break-words">{topic.title}</p>
                    {topic.reason ? (
                      <p className="text-xs break-words whitespace-pre-wrap text-muted-foreground">
                        {topic.reason}
                      </p>
                    ) : null}
                    <p className="text-[11px] text-muted-foreground">
                      {topic.source}
                      {typeof topic.score === "number" ? ` · ${topic.score}` : ""}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    className={cn(TOUCH_BUTTON, "shrink-0 self-start")}
                    disabled={!host || starting !== null}
                    onClick={() => void onStart(topic)}
                    aria-label={t("review.startWritingAria", { title: topic.title })}
                  >
                    {t("review.startWriting")}
                  </Button>
                </li>
              ))}
            </ul>
          )
        ) : null}

        {db && page?.view === "research" ? (
          page.rows.length ? (
            <ul className="divide-y" data-testid="zhihu-review-research">
              {page.rows.map((note) => {
                const open = expanded.has(note.id)
                const bodyId = `${headingId}-note-${note.id}`
                const kind = note.topicTitle ? `${note.kind} · ${note.topicTitle}` : note.kind
                return (
                  <li key={note.id} className="space-y-2 py-2 text-xs">
                    <Button
                      variant="outline"
                      size="sm"
                      className={cn(TOUCH_BUTTON, "max-w-full")}
                      aria-expanded={open}
                      aria-controls={bodyId}
                      aria-label={t(open ? "review.hideNote" : "review.showNote", { kind })}
                      onClick={() => toggle(note.id)}
                    >
                      {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
                      <span className="truncate">{kind}</span>
                    </Button>
                    {open ? <Body db={db} view="research" id={note.id} bodyId={bodyId} /> : null}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">{t("review.researchEmpty")}</p>
          )
        ) : null}

        {db && page?.view === "drafts" ? (
          page.rows.length ? (
            <ul className="divide-y">
              {page.rows.map((draft) => {
                const open = expanded.has(draft.id)
                const { sessionId } = draft
                const bodyId = `${headingId}-draft-${draft.id}`
                return (
                  <li key={draft.id} className="space-y-2 py-2" data-testid="zhihu-review-draft">
                    <p className="text-sm break-words">{draft.title}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        aria-expanded={open}
                        aria-controls={bodyId}
                        aria-label={t(open ? "review.draftHideAria" : "review.draftShowAria", {
                          title: draft.title,
                        })}
                        onClick={() => toggle(draft.id)}
                      >
                        {open ? (
                          <ChevronDownIcon aria-hidden className="size-3.5" />
                        ) : (
                          <ChevronRightIcon aria-hidden className="size-3.5" />
                        )}
                        {t(open ? "review.draftHide" : "review.draftShow")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        disabled={!host}
                        aria-label={t("review.draftCopyAria", { title: draft.title })}
                        onClick={() => void onCopy(draft.id)}
                      >
                        <CopyIcon aria-hidden className="size-3.5" />
                        {t("review.draftCopy")}
                      </Button>
                      {sessionId ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className={TOUCH_BUTTON}
                          disabled={!host}
                          aria-label={t("review.draftOpenSessionAria", { title: draft.title })}
                          onClick={() => void onOpenSession(sessionId)}
                        >
                          {t("review.draftOpenSession")}
                        </Button>
                      ) : null}
                    </div>
                    {open ? <Body db={db} view="drafts" id={draft.id} bodyId={bodyId} /> : null}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">{t("review.draftsEmpty")}</p>
          )
        ) : null}
        {next || history.length ? (
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="outline"
              size="sm"
              className={TOUCH_BUTTON}
              disabled={!history.length}
              onClick={() => navigate(view, history.slice(0, -1))}
            >
              {t("review.previous")}
            </Button>
            <span aria-live="polite" className="text-xs text-muted-foreground">
              {t("review.page", { page: history.length + 1 })}
            </span>
            <Button
              variant="outline"
              size="sm"
              className={TOUCH_BUTTON}
              disabled={!next}
              onClick={() => next && navigate(view, [...history, next])}
            >
              {t("review.next")}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export default ReviewModal
