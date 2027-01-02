import type { PluginContext } from "@cognia/plugin-sdk"
import type { Candidate, Repository } from "./github"
import { signals, assess } from "./proposal"
import { type Subscription } from "./store"
import { External, StateBadge, type Strings, date, hint, panel } from "./ui"

export function Quoted({ text }: { text: string }) {
  return (
    <p
      dir="auto"
      className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-sm leading-relaxed [overflow-wrap:anywhere]"
      tabIndex={0}
    >
      {text}
    </p>
  )
}
export function SnapshotText({ item, repo, t }: { item: Candidate; repo: Repository; t: Strings }) {
  return (
    <div className="space-y-2">
      <p className="break-all font-medium">{item.title}</p>
      <p className={hint}>
        {repo.fullName} · {repo.base} · {t.updated} {date(t, item.updated)}
      </p>
      <Quoted text={item.body || t.notSet} />
      {repo.guide && (
        <>
          <p>{repo.guide.path}</p>
          <Quoted text={repo.guide.text} />
        </>
      )}
    </div>
  )
}

type Props = {
  item: Candidate
  feed: Subscription
  repo: Repository
  ctx: PluginContext
  t: Strings
}
export function EvidencePanel({ item, feed, repo, ctx, t }: Props) {
  const a = assess(item, feed)
  const { evidence, assignees } = item
  const factors = signals(item)
  const links = ["competing", "own", "mentions", "claims"] as const
  const names = {
    scope: t.scopeSignal,
    test: t.testSignal,
    requested: t.requested,
    reproduce: t.reproduce,
    impact: t.impact,
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StateBadge t={t} state={a.state} />
        <span>{a.reasons.map((r) => t[r]).join(" · ")}</span>
        <External {...{ t, ctx }} url={item.url}>
          {t.source} ↗
        </External>
      </div>
      <div className={panel + " space-y-1"}>
        <p>
          {t.assign} · {assignees.map((a) => "@" + a.login).join(", ") || t.notSet}
        </p>
        {links.map(
          (k) =>
            evidence[k].length > 0 && (
              <div key={k} className="flex flex-wrap items-center gap-x-2">
                <span>{t[k]}</span>
                {evidence[k].map((n) => (
                  <External
                    key={n}
                    {...{ t, ctx }}
                    url={
                      k === "claims"
                        ? item.url + "#issuecomment-" + n
                        : "https://github.com/" + repo.fullName + "/pull/" + n
                    }
                  >
                    #{n} ↗
                  </External>
                ))}
              </div>
            )
        )}
        <p className={hint}>
          {t.updated} · {date(t, item.updated)}
        </p>
        <p className={hint}>
          {evidence.complete && item.state === "open"
            ? t.covered
            : item.state === "closed"
              ? t.closed
              : t.incomplete}
        </p>
      </div>
      <details>
        <summary className="cursor-pointer font-medium">{t.priority}</summary>
        <dl className="mt-2 grid grid-cols-2 gap-2 text-xs">
          {(Object.keys(names) as Array<keyof typeof names>).map((k) => (
            <div key={k} className="contents">
              <dt>{names[k]}</dt>
              <dd className="break-words text-muted-foreground">{factors[k] ?? t.unknown}</dd>
            </div>
          ))}
        </dl>
      </details>
      <details>
        <summary className="cursor-pointer font-medium">{t.sourceText}</summary>
        <p className={hint}>{t.untrusted}</p>
        <Quoted text={item.body || t.notSet} />
      </details>
      <details open={!repo.guide || repo.guide.truncated}>
        <summary className="cursor-pointer font-medium">{t.guidelines}</summary>
        {repo.guide ? (
          <div className="space-y-2">
            <External {...{ t, ctx }} url={repo.guide.url}>
              {repo.guide.path} ↗
            </External>
            {repo.guide.truncated && <p role="status">{t.partialGuide}</p>}
            <Quoted text={repo.guide.text} />
          </div>
        ) : (
          <p className={hint}>{repo.guideChecked ? t.noGuide : t.guideUnavailable}</p>
        )}
      </details>
    </div>
  )
}
