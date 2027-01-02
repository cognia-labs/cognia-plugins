import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react"
import { Badge, Button, Input, useLiveQuery } from "@cognia/plugin-ui"
import {
  ChevronRight,
  Folder,
  GitBranch,
  LockKeyhole,
  Plus,
  Radar as RadarIcon,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from "lucide-react"
import { useRadar } from "./active"
import { Imports } from "./imports"
import { type Radar, type Feed, SCAN_MS, fresh, pollingBlocked } from "./store"
import { type Target } from "./targets"
import { type Note, currentRevision, importScope, lastIntent, needsReview } from "./notebook"
import { assess, rank, type Assessment } from "./proposal"
import { Connection, Disconnect } from "./connection"
import { Review } from "./review"
import {
  Select,
  StateBadge,
  Jump,
  TargetInfo,
  english,
  useStrings,
  type Strings,
  panel,
  hint,
  botsPath,
  date,
} from "./ui"

export function RadarView() {
  const radar = useRadar()
  const [last, setLast] = useState(english)
  return radar ? (
    <Board radar={radar} remember={setLast} />
  ) : (
    <p role="status" className="p-4">
      {last.disabled}
    </p>
  )
}

function Board({ radar, remember }: { radar: Radar; remember: (s: Strings) => void }) {
  const t = useStrings(radar.ctx)
  const imports = useMemo(() => new Imports(radar), [radar])
  const [id, setId] = useState("")
  const [targetId, choose] = useState("")
  const [version, refresh] = useState(0)
  const [, tick] = useState(0)
  useEffect(() => remember(t), [remember, t])
  useEffect(() => {
    const update = () => refresh((n) => n + 1)
    const unsubscribe = radar.ctx.project.onProjectChange(update)
    const timer = setInterval(() => tick((n) => n + 1), 30_000)
    window.addEventListener("focus", update)
    return () => {
      unsubscribe()
      clearInterval(timer)
      window.removeEventListener("focus", update)
    }
  }, [radar])
  const data = useLiveQuery(async () => {
    try {
      const { subs, projects } = await radar.visible()
      const selected = subs.find((s) => s.id === id) ?? (subs.length === 1 ? subs[0] : undefined)
      const feed = selected && (await radar.feed(selected.id))
      const targets = feed?.repo ? await imports.notes.targets.list(feed.id) : []
      const target =
        targets.find((t) => t.id === targetId) ??
        (!targetId && targets.length === 1 ? targets[0] : undefined)
      const notes =
        target && feed
          ? await imports.notes.list(
              target,
              feed.items.map((item) => item.key)
            )
          : []
      return { subs, projects, feed, targets, target, notes }
    } catch {
      return null
    }
  }, [radar, imports, id, targetId, version])
  if (!radar.supportsAccess)
    return (
      <p role="alert" className="p-4">
        {t.upgrade}
      </p>
    )
  if (data === undefined)
    return (
      <p role="status" className="p-4">
        {t.loading}
      </p>
    )
  if (data === null)
    return (
      <div className="space-y-3 p-4">
        <p role="alert">{t.loadError}</p>
        <Button onClick={() => refresh((n) => n + 1)}>{t.retry}</Button>
      </div>
    )
  const { subs, feed, projects, target, targets, notes } = data
  const select = (value: string) => {
    setId(value)
    choose("")
  }
  const repo = feed?.repo
  const connect = feed && repo && (
    <Connection
      key={feed.id + repo.id + repo.accountId}
      t={t}
      targets={imports.notes.targets}
      sub={feed}
      projects={projects}
      select={choose}
    />
  )
  return (
    <section
      aria-label={t.title}
      className="@container h-full min-w-0 overflow-y-auto bg-background text-sm text-foreground"
    >
      <div className="mx-auto max-w-5xl space-y-3 p-3 @md:p-4">
        <header className="flex min-h-8 items-center justify-between gap-1 border-b pb-2">
          <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold tracking-tight">
            <RadarIcon aria-hidden className="size-5 shrink-0 text-primary" />
            {t.title}
          </h2>
          {subs.length > 0 && (
            <Jump ctx={radar.ctx} href="/bots" icon={<Plus aria-hidden />}>
              {t.add}
            </Jump>
          )}
        </header>
        {!subs.length && (
          <div className="mx-auto max-w-sm space-y-4 pt-1">
            <div className="space-y-1">
              <h3 className="font-semibold">{t.setup}</h3>
              <p className={hint}>{t.intro}</p>
            </div>
            <ol className="space-y-3">
              {[t.setup1, t.setup2, t.setup3].map((step, index) => (
                <li key={step} className="flex items-start gap-2.5 text-sm leading-5">
                  <span
                    aria-hidden
                    className="grid size-5 shrink-0 place-items-center rounded-full bg-muted text-xs font-medium"
                  >
                    {index + 1}
                  </span>
                  {step}
                </li>
              ))}
            </ol>
            <div className="space-y-2">
              <Jump ctx={radar.ctx} href="/bots" primary>
                {t.openBots}
              </Jump>
              <p className={hint + " flex items-center justify-center gap-1"}>
                <LockKeyhole aria-hidden className="size-3" /> {t.readOnly}
              </p>
            </div>
          </div>
        )}
        {subs.length > 1 && (
          <Select label={t.installation} value={feed?.id ?? ""} change={select}>
            <option value="" disabled>
              {t.repository}
            </option>
            {subs.map((s) => (
              <option key={s.id} value={s.id}>
                {s.repo?.fullName ?? s.name} · {s.repo?.login ?? s.id}
              </option>
            ))}
          </Select>
        )}
        {feed && (
          <div className="space-y-2 border-b pb-2 [overflow-wrap:anywhere]">
            <div className="flex items-start justify-between gap-1">
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold">{repo?.fullName || feed.name || t.repository}</h3>
                {repo && (
                  <p className={hint + " flex flex-wrap items-center gap-x-2"}>
                    <span>
                      <span className="sr-only">{t.account} </span>@{repo.login}
                    </span>
                    <span className="inline-flex min-w-0 items-center gap-1">
                      <GitBranch aria-hidden className="size-3 shrink-0" />
                      <span className="sr-only">{t.base} </span>
                      {repo.base}
                    </span>
                  </p>
                )}
                <p className={hint + " flex items-center gap-1"}>
                  <LockKeyhole aria-hidden className="size-3" /> {t.readOnly}
                </p>
              </div>
              <Jump ctx={radar.ctx} href={botsPath(feed.id)} icon={<RefreshCw aria-hidden />}>
                {t.refresh}
              </Jump>
            </div>
            <details className={hint + " group"}>
              <summary className="flex min-h-7 cursor-pointer items-center gap-1.5 rounded-sm hover:text-foreground">
                <ChevronRight aria-hidden className="size-3.5 shrink-0 group-open:rotate-90" />
                <span>
                  {feed.poll && pollingBlocked(feed) ? t.pollPaused : feed.poll ? t.poll : t.manual}
                  {feed.lastSuccess && (
                    <time
                      dateTime={new Date(feed.lastSuccess).toISOString()}
                      title={date(t, feed.lastSuccess)}
                    >
                      {" · "}
                      {new Date(feed.lastSuccess).toLocaleTimeString(
                        t === english ? "en" : "zh-CN",
                        { hour: "2-digit", minute: "2-digit" }
                      )}
                    </time>
                  )}
                </span>
              </summary>
              <div className="space-y-1 rounded-md bg-muted/60 p-2">
                <p>
                  {t.refreshed} · {feed.lastSuccess ? date(t, feed.lastSuccess) : t.never}
                </p>
                <p>{t.setupPoll}</p>
                <p>
                  {t.installation} · {feed.id}
                </p>
                {repo && (
                  <p>
                    {t.repoId} · {repo.id}
                  </p>
                )}
                {repo && feed.coverage && (
                  <div className="space-y-1 border-t pt-1">
                    <p className="font-medium text-foreground">{t.coverage}</p>
                    <p>
                      {t.scanned} · {feed.coverage.issues} ({feed.coverage.issuePages} {t.pages})
                    </p>
                    <p>
                      {t.openPulls} · {feed.coverage.pulls} ({feed.coverage.pullPages} {t.pages})
                    </p>
                    <p>
                      {t.requests} · {feed.coverage.requests} ({t.unchanged} ·{" "}
                      {feed.coverage.notModified})
                    </p>
                    <p>
                      {t.duration} · {feed.coverage.elapsedMs} ms
                    </p>
                  </div>
                )}
              </div>
            </details>
            {!fresh(feed) && (
              <p role="status" className="rounded-md bg-muted p-2">
                {feed.scan
                  ? Date.now() - feed.scan.started >= SCAN_MS
                    ? t.interrupted
                    : t.refreshing
                  : feed.error
                    ? feed.error === "repository"
                      ? t.wrongRepo
                      : t[feed.error]
                    : t.stale}
                {feed.retryAt && " " + date(t, feed.retryAt)}
              </p>
            )}
            {repo && (
              <div className="space-y-2">
                {targets.length > 1 && (
                  <Select label={t.targets} value={target?.id ?? ""} change={choose}>
                    <option disabled value="">
                      {t.chooseProject}
                    </option>
                    {targets.map((tg) => (
                      <option key={tg.id} value={tg.id}>
                        {tg.projectName} · {tg.key} · {tg.name}
                      </option>
                    ))}
                  </Select>
                )}
                {target ? (
                  <details className="group" key={target.id}>
                    <summary className="flex min-h-7 cursor-pointer items-center gap-1.5 rounded-sm text-sm font-medium">
                      <ChevronRight
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground group-open:rotate-90"
                      />
                      <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span>
                        {target.key} · {target.name}
                      </span>
                    </summary>
                    <div className="mt-1 space-y-2">
                      <TargetInfo t={t} target={target} />
                      <div className="flex flex-wrap gap-1">
                        {connect}
                        <Disconnect
                          t={t}
                          targets={imports.notes.targets}
                          target={target}
                          select={choose}
                        />
                      </div>
                    </div>
                  </details>
                ) : (
                  <>
                    <p className={hint}>{targetId ? t.scopeMismatch : t.needsTarget}</p>
                    {connect}
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {feed && repo && (
          <Candidates
            key={JSON.stringify([feed.id, repo.id, repo.accountId, target?.id, target?.rootId])}
            feed={feed}
            target={target}
            t={t}
            imports={imports}
            notes={notes}
          />
        )}
      </div>
    </section>
  )
}

function Candidates({
  feed,
  t,
  imports,
  target,
  notes,
}: {
  feed: Feed
  t: Strings
  imports: Imports
  target?: Target
  notes: Note[]
}) {
  const writing = useSyncExternalStore(imports.subscribe, imports.pendingWrites)
  const [query, search] = useState("")
  const [label, setLabel] = useState("")
  const [filter, setFilter] = useState("all")
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filterId = useId()
  const activeFilters = Number(!!label) + Number(filter !== "all")
  const [offset, setOffset] = useState(0)
  const { repo } = feed
  if (!repo) return null
  if (!feed.items.length)
    return (
      <p className={panel} role="status">
        {t.zero}
      </p>
    )
  const statuses = ["all", "recommended", "verify", "excluded", "ignored"] as const
  const labels = Array.from(new Set(feed.items.flatMap((item) => item.labels))).sort()
  const data = feed.items.map((item, i) => {
    const note = notes[i]
    const a = assess(item, feed)
    const category: Assessment["state"] | "ignored" = note?.ignored ? "ignored" : a.state
    return { item, note, a, category }
  })
  const needle = query.toLowerCase().trim()
  const results = data
    .filter(
      ({ item, category }) =>
        (filter === "all" || category === filter) &&
        (!label || item.labels.includes(label)) &&
        ("#" + item.number + " " + item.title).toLowerCase().includes(needle)
    )
    .sort(
      (x, y) =>
        statuses.indexOf(x.category) - statuses.indexOf(y.category) ||
        (x.category === "recommended" ? rank(x.item, y.item) : x.item.number - y.item.number)
    )
  const size = 20
  const page = Math.max(0, Math.min(offset, Math.ceil(results.length / size) - 1))
  const reset = () => {
    setLabel("")
    search("")
    setFilter("all")
    setOffset(0)
  }
  return (
    <>
      <div className="flex items-center gap-1.5">
        <label className="relative min-w-0 flex-1">
          <Search aria-hidden className="absolute left-2 top-2.5 size-4 text-muted-foreground" />
          <Input
            type="search"
            className="h-9 pl-8 text-sm"
            value={query}
            aria-label={t.search}
            placeholder={t.searchHint}
            onChange={(e) => {
              search(e.currentTarget.value)
              setOffset(0)
            }}
          />
        </label>
        <Button
          size="sm"
          variant={filtersOpen || activeFilters ? "secondary" : "outline"}
          aria-label={t.filters}
          title={t.filters}
          aria-expanded={filtersOpen}
          aria-controls={filterId}
          className="h-9 gap-1 px-2"
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <SlidersHorizontal aria-hidden />
          <span className="hidden @md:inline">{t.filters}</span>
          {activeFilters > 0 && <span className="text-xs">{activeFilters}</span>}
        </Button>
      </div>
      <div id={filterId} hidden={!filtersOpen}>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-40">
            <Select
              label={t.filter}
              value={filter}
              change={(v) => {
                setFilter(v)
                setOffset(0)
              }}
            >
              {statuses.map((s) => (
                <option value={s} key={s}>
                  {t[s]} ({s === "all" ? data.length : data.filter((x) => x.category === s).length})
                </option>
              ))}
            </Select>
          </div>
          <div className="min-w-0 flex-1 basis-32">
            <Select
              label={t.label}
              value={label}
              change={(v) => {
                setLabel(v)
                setOffset(0)
              }}
            >
              <option value="">{t.allLabels}</option>
              {labels.map((l) => (
                <option value={l} key={l}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          {activeFilters > 0 && results.length > 0 && (
            <Button variant="ghost" size="sm" onClick={reset}>
              {t.reset}
            </Button>
          )}
        </div>
      </div>
      {results.length === 0 ? (
        <div className={panel}>
          <p role="status">{t.empty}</p>
          <Button variant="link" onClick={reset}>
            {t.reset}
          </Button>
        </div>
      ) : (
        <ul aria-label={t.all} className="divide-y">
          {results.slice(page * size, (page + 1) * size).map(({ item, note, a, category }) => {
            const intent = note && lastIntent(note)
            const waiting = !!target && writing.has(importScope(target, item.key))
            const previous = note && currentRevision(note)
            const changed = target && previous && needsReview(note, item, repo, target)
            return (
              <li
                key={item.key}
                className="flex flex-wrap items-center gap-2 py-3 first:pt-0 @md:gap-3"
              >
                <div className="min-w-0 flex-1 basis-64 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={hint}>#{item.number}</span>
                    <StateBadge t={t} state={category} />
                    {intent && (
                      <Badge variant="outline">
                        {intent.localId ? t.linked : waiting ? t.busy : t.pending}
                      </Badge>
                    )}
                    {previous && (
                      <Badge variant="outline">
                        {changed ? t.verify : t.revision} {previous.number}
                      </Badge>
                    )}
                  </div>
                  <h3
                    id={"radar-issue-" + item.id}
                    className="font-medium [overflow-wrap:anywhere]"
                  >
                    {item.title}
                  </h3>
                  <p className={hint}>{a.reasons.map((r) => t[r]).join(" · ")}</p>
                  {!!item.labels.length && (
                    <div className="flex flex-wrap gap-1">
                      {item.labels.map((l) => (
                        <Badge
                          key={l}
                          variant="secondary"
                          className="max-w-full whitespace-normal break-all font-normal"
                        >
                          {l}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
                <Review {...{ imports, t, feed, target, item, note, waiting }} />
              </li>
            )
          })}
        </ul>
      )}
      {results.length > size && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="outline" size="sm" disabled={!page} onClick={() => setOffset(page - 1)}>
            {t.prev}
          </Button>
          <span role="status">
            {page + 1} / {Math.ceil(results.length / size)}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={(page + 1) * size >= results.length}
            onClick={() => setOffset(page + 1)}
          >
            {t.next}
          </Button>
        </div>
      )}
    </>
  )
}
