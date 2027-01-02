import {
  githubReader,
  GithubRequestError,
  isRepositoryName,
  maskMarkdown,
  type GithubReadBinding,
  type GithubReadTransport,
  type GithubReader,
} from "@cognia/github-bot-kit"
import { z } from "zod"

const id = z.number().int().positive().transform(String)
const number = z.number().int().positive()
const person = z.object({ id, login: z.string().min(1) })
const repository = z.object({
  id,
  full_name: z.string(),
  html_url: z.url(),
  default_branch: z.string().min(1),
})
const issue = z.object({
  id,
  number,
  title: z.string().min(1),
  body: z.string().nullable(),
  html_url: z.url(),
  state: z.enum(["open", "closed"]),
  updated_at: z.iso.datetime(),
  labels: z.array(z.object({ name: z.string() })),
  assignees: z.array(person),
  comments: z.number().int().nonnegative(),
})
const pull = z.object({
  number,
  title: z.string(),
  body: z.string().nullable(),
  state: z.literal("open"),
  user: person,
})
const comment = z.object({ id: number, user: person.nullable(), body: z.string() })
const timeline = z.object({
  event: z.string(),
  source: z
    .object({
      issue: z
        .object({
          number,
          state: z.string(),
          html_url: z.string(),
          pull_request: z.unknown().optional(),
        })
        .optional(),
    })
    .nullish(),
})
export const sourceKey = (repoId: string, issueId: string) =>
  JSON.stringify(["github.com", repoId, issueId])
export function repoName(value: unknown): string {
  if (!isRepositoryName(value)) throw new Error("repository")
  return value.toLowerCase()
}

export type Guide = { path: string; text: string; url: string; truncated: boolean; etag?: string }
export type Repository = {
  id: string
  fullName: string
  accountId: string
  login: string
  base: string
  guide: Guide | null
  guideChecked: boolean
}
export type Evidence = {
  complete: boolean
  uncertain: boolean
  claims: number[]
  comments?: { etag: string; count: number }
  competing: number[]
  own: number[]
  mentions: number[]
}
export type Candidate = {
  key: string
  id: string
  number: number
  title: string
  body: string
  url: string
  updated: string
  eligibilityId?: string
  state: "open" | "closed"
  labels: string[]
  assignees: z.infer<typeof person>[]
  evidence: Evidence
}
type Previous = {
  numbers: readonly number[]
  guide?: Guide | null
  evidence?: Map<string, Evidence>
}
export type Coverage = {
  issuePages: number
  pullPages: number
  issues: number
  pulls: number
  requests: number
  notModified: number
  elapsedMs: number
}
export type Snapshot = {
  repo: Repository
  items: Candidate[]
  pagesComplete: boolean
  coverage: Coverage
}

function mustStop(e: unknown) {
  if (e instanceof GithubRequestError && (e.rateLimited || e.status === 401 || e.status === 403))
    throw e
  if (!(e instanceof GithubRequestError || e instanceof z.ZodError)) throw e
}

async function contributionGuide(
  api: GithubReader,
  fullName: string,
  base: string,
  prior?: Guide | null
) {
  for (const path of [".github/CONTRIBUTING.md", "CONTRIBUTING.md", "docs/CONTRIBUTING.md"]) {
    try {
      const stored = prior?.path === path && !prior.truncated ? prior : undefined
      const { status, headers, data } = await api.request("/contents/" + path, stored?.etag)
      if (status === 304 && stored?.etag) return stored
      const file = z
        .object({ type: z.literal("file"), encoding: z.literal("base64"), content: z.string() })
        .parse(data)
      const raw = atob(file.content)
      const bytes = Uint8Array.from(raw.slice(0, 16384), (c) => c.charCodeAt(0))
      return {
        path,
        etag: headers.etag,
        text: new TextDecoder().decode(bytes),
        truncated: raw.length > bytes.length,
        url:
          "https://github.com/" +
          fullName +
          "/blob/" +
          base.split("/").map(encodeURIComponent).join("/") +
          "/" +
          path,
      }
    } catch (e) {
      if (e instanceof GithubRequestError && e.status === 404) continue
      throw e
    }
  }
  return null
}

type Reference = { pr: number; kind: "competing" | "own" | "mentions" }
function indexPulls(pulls: z.infer<typeof pull>[], repository: string, userId: string) {
  const refs = new Map<number, Map<number, Reference>>()
  for (const pr of pulls) {
    const text = maskMarkdown(pr.title + "\n" + (pr.body ?? ""))
    const links =
      /(?:^|[^\w./#-])(?:(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/)|(?:([\w.-]+\/[\w.-]+))?#)(\d+)\b/gi
    for (const match of text.matchAll(links)) {
      if ((match[1] ?? match[2] ?? repository).toLowerCase() !== repository) continue
      const n = Number(match[3])
      const byPr = refs.get(n) ?? new Map<number, Reference>()
      const before = text.slice(Math.max(0, match.index - 32), match.index + 1)
      const closes = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+$/i.test(before)
      const kind = pr.user.id === userId ? "own" : closes ? "competing" : "mentions"
      if (byPr.get(pr.number)?.kind !== "competing") byPr.set(pr.number, { pr: pr.number, kind })
      refs.set(n, byPr)
    }
  }
  return refs
}

const claim =
  /\b(?:i(?:'m| am| will|'ll| would like to| want to| can)\s+(?:currently\s+)?(?:work(?:ing)? on|take|handle|fix|pick (?:this|it) up|implement|address)|assign (?:it |this )?to me|assign me)\b|我(?:已经|正在|想|可以|打算|会)?(?:来|认领|接手|负责|在修|在做)/i
async function evidenceFor(
  api: GithubReader,
  it: z.infer<typeof issue>,
  repo: Repository,
  refs: Map<number, Reference> | undefined,
  complete: boolean,
  prior?: Evidence
): Promise<Evidence> {
  const result: Evidence = {
    complete,
    uncertain: false,
    claims: [],
    competing: [],
    own: [],
    mentions: [],
  }
  for (const { pr, kind } of refs?.values() ?? []) result[kind].push(pr)
  if (it.state === "closed") return result
  const path = "/issues/" + it.number
  try {
    if (it.comments > 0) {
      const url = path + "/comments"
      const cached =
        prior?.complete && prior.comments?.count === it.comments ? prior.comments : undefined
      const page =
        it.comments < 100
          ? await api.request(url + "?per_page=100&page=1", cached?.etag)
          : undefined
      if (page?.status === 304 && cached && prior && !/rel="next"/.test(page.headers.link ?? "")) {
        result.comments = cached
        result.claims = prior.claims
      } else {
        const single = page && page.status === 200 && !/rel="next"/.test(page.headers.link ?? "")
        const comments = single
          ? { items: page.data, truncated: false }
          : await api.pageWindow(url, { maxPages: 20 })
        const rows = z.array(comment).parse(comments.items)
        if (
          comments.truncated ||
          rows.length !== it.comments ||
          new Set(rows.map((c) => c.id)).size !== it.comments
        )
          result.complete = false
        else if (single && page.headers.etag)
          result.comments = { etag: page.headers.etag, count: it.comments }
        for (const c of rows) {
          if (c.user?.id !== repo.accountId && claim.test(maskMarkdown(c.body)))
            result.claims.push(c.id)
        }
      }
    }
    const events = await api.pageWindow(path + "/timeline", { maxPages: 20 })
    if (events.truncated) result.complete = false
    for (const event of z.array(timeline).parse(events.items)) {
      if (event.event === "connected") result.uncertain = true
      if (event.event !== "cross-referenced") continue
      const source = event.source?.issue
      if (!source) {
        result.uncertain = true
        continue
      }
      if (!source.pull_request || source.state === "closed") continue
      const expected = "https://github.com/" + repo.fullName + "/pull/" + source.number
      if (expected.toLowerCase() !== source.html_url.toLowerCase() || !refs?.has(source.number))
        result.uncertain = true
    }
  } catch (e) {
    mustStop(e)
    result.complete = false
  }
  return result
}

async function readIndex(api: GithubReader, path: string) {
  const items: unknown[] = []
  const seen = new Set<number>()
  let pages = 0,
    complete = true
  const entry = z.looseObject({ number })
  while (pages < 50) {
    try {
      const response = await api.request<unknown>(path + "&per_page=100&page=" + (pages + 1))
      const rows = z.array(entry).parse(response.data)
      const before = seen.size
      for (const row of rows) seen.add(row.number)
      if (pages > 0 && seen.size === before) complete = false
      items.push(...rows)
      pages++
      if (!/rel="next"/.test(response.headers.link ?? "")) return { items, pages, complete }
    } catch (e) {
      if (!pages || !(e instanceof GithubRequestError) || e.status < 500) throw e
      break
    }
  }
  return { items, pages, complete: false }
}

export async function readRepository(
  transport: GithubReadTransport,
  binding: GithubReadBinding,
  configured: string,
  previous: readonly number[] | ((repo: Repository) => Promise<Previous>),
  signal: AbortSignal
): Promise<Snapshot> {
  const started = Date.now()
  let requests = 0,
    notModified = 0
  const name = repoName(configured)
  const api = githubReader(
    {
      integrations: {
        async authenticatedRequest<T>(
          slot: GithubReadBinding,
          input: string,
          init?: { method?: string; headers?: Record<string, string> }
        ) {
          signal.throwIfAborted()
          requests++
          const res = await transport.integrations.authenticatedRequest<T>(slot, input, init)
          if (res.status === 304) notModified++
          signal.throwIfAborted()
          return res
        },
      },
    },
    binding,
    name
  )
  const viewer = person.parse(await api.viewer())
  const remote = repository.parse((await api.request("")).data)
  if (
    repoName(remote.full_name) !== name ||
    remote.html_url.toLowerCase() !== "https://github.com/" + name
  )
    throw new Error("repository")
  const repo: Repository = {
    id: remote.id,
    fullName: remote.full_name,
    accountId: viewer.id,
    login: viewer.login,
    base: remote.default_branch,
    guide: null,
    guideChecked: true,
  }
  const known: Previous =
    typeof previous === "function" ? await previous(repo) : { numbers: previous }
  try {
    repo.guide = await contributionGuide(api, repo.fullName, repo.base, known.guide)
  } catch (e) {
    mustStop(e)
    repo.guideChecked = false
  }
  const list = await readIndex(api, "/issues?state=open&sort=updated&direction=desc")
  const unique = new Map<string, z.infer<typeof issue>>()
  function collect(raw: unknown) {
    if (raw && typeof raw === "object" && "pull_request" in raw) return
    const it = issue.parse(raw)
    const old = unique.get(it.id)
    if (!old || Date.parse(old.updated_at) < Date.parse(it.updated_at)) unique.set(it.id, it)
  }
  list.items.forEach(collect)
  const found = new Set([...unique.values()].map((it) => it.number))
  for (const n of new Set(known.numbers)) {
    if (found.has(n)) continue
    collect((await api.request("/issues/" + number.parse(n))).data)
  }
  const pulls = await readIndex(api, "/pulls?state=open")
  const refs = indexPulls(z.array(pull).parse(pulls.items), name, viewer.id)
  const pagesComplete = list.complete && pulls.complete
  const items: Candidate[] = []
  for (const it of unique.values()) {
    const url = "https://github.com/" + repo.fullName + "/issues/" + it.number
    if (it.html_url.toLowerCase() !== url.toLowerCase()) throw new Error("repository")
    const evidence = await evidenceFor(
      api,
      it,
      repo,
      refs.get(it.number),
      pagesComplete && repo.guideChecked && !repo.guide?.truncated,
      known.evidence?.get(it.id)
    )
    items.push({
      key: sourceKey(repo.id, it.id),
      id: it.id,
      number: it.number,
      title: it.title,
      body: it.body ?? "",
      url,
      updated: it.updated_at,
      state: it.state,
      labels: it.labels.map((l) => l.name),
      assignees: it.assignees,
      evidence,
    })
  }
  if (
    person.parse(await api.viewer()).id !== viewer.id ||
    repository.parse((await api.request("")).data).id !== repo.id
  )
    throw new Error("repository")
  const coverage = {
    issuePages: list.pages,
    pullPages: pulls.pages,
    issues: items.length,
    pulls: pulls.items.length,
    requests,
    notModified,
    elapsedMs: Math.max(0, Date.now() - started),
  }
  return { repo, items, pagesComplete, coverage }
}
