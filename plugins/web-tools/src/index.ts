/**
 * Web Tools — built-in plugin.
 *
 * Two plugin-specific agent tools (`web_search` / `web_fetch` are promoted
 * host built-ins and are deliberately NOT re-registered here):
 *
 *   * `web_download` — fetch a URL and persist it through the host's
 *                      `ctx.network.download`. On Tauri the body streams
 *                      through the Rust gateway into the plugin's own
 *                      `data/` sandbox (traversal-safe server-side); on a
 *                      plain browser the host falls back to a click-through
 *                      anchor download; on the mobile shell the tool refuses
 *                      honestly instead of faking a save the WebView drops.
 *   * `web_research` — distill one or more URLs through `ctx.agent.invokeTool`
 *                      ("web_fetch"), then summarize the corpus as a streamed,
 *                      structured, PII-gated run that may itself call
 *                      `web_fetch` for follow-up pages.
 *
 * All egress goes through the plugin network API / promoted host tool, so the
 * manifest's `networkAccess` clamp, the SSRF guard, the rate limiter, the PII
 * gate and the audit ledger all apply. The manifest declares `network:fetch`
 * (fetch + download both ride that grant) and `agent:control` (invokeTool +
 * tool-enabled runs).
 *
 * Settings (`userAgent`, `downloadDirectory`) are read from the per-call
 * `callCtx.config`, never from `ctx.config`: the latter is a snapshot taken at
 * activation and would ignore a change the user made since.
 */

import {
  defineContextProvider,
  definePlugin,
  definePluginManifest,
  definePluginTool,
  wrapUntrustedContent,
  type PluginContext,
  type PluginToolContext,
} from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"

/** How `web_fetch` should present the response body. */
type FetchFormat = "auto" | "text" | "raw"

interface FetchArgs {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  maxBytes?: number
  /**
   * `auto` (default) extracts readable text for HTML responses and returns the
   * raw body for everything else; `text` forces extraction; `raw` skips it.
   */
  format?: FetchFormat
  /**
   * Query-focused extraction — the host distills the page to just the content
   * relevant to this question (far fewer tokens than the full page).
   */
  prompt?: string
  /** Read-window start for paging a long page (`nextOffset` from a prior call). */
  offset?: number
}

/**
 * `web_research` fetches up to this many seed URLs. Each read is a distilled
 * `web_fetch`; beyond a handful the corpus is truncated to `CORPUS_MAX_CHARS`
 * anyway, so more URLs only spend time and rate-limit budget.
 */
export const RESEARCH_MAX_URLS = 10
/** Seed pages read at once — small, so one call cannot saturate the rate limiter. */
export const RESEARCH_FETCH_CONCURRENCY = 3
/** Page reads plus a streamed, tool-enabled summarization run. */
export const WEB_RESEARCH_TIMEOUT_MS = 300_000
/** Large files stream through the Rust gateway; 30 s is far too short for them. */
export const WEB_DOWNLOAD_TIMEOUT_MS = 300_000
const PAGE_MAX_BYTES = 20_000
const CORPUS_MAX_CHARS = 60_000

type ToolFailure = { ok: false; error: string }

function failure(error: string): ToolFailure {
  return { ok: false, error }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function basenameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const last = u.pathname.split("/").filter(Boolean).pop() ?? "download.bin"
    return last
  } catch {
    return "download.bin"
  }
}

/**
 * Reduce a caller-supplied name to a single safe path segment. Model-provided
 * filenames are attacker-adjacent input: `../`, absolute paths and separator
 * tricks all collapse to the basename, control characters are stripped.
 */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[/\\]/).filter(Boolean).pop() ?? ""
  // Strip C0 controls + DEL — filenames must be printable path segments.
  const clean = base.replace(/[\x00-\x1f\x7f]/g, "").trim()
  return clean === "" || clean === "." || clean === ".." ? "download.bin" : clean
}

/**
 * Validate `directory` as a sandbox-relative subfolder: `/abs`, `C:\…`,
 * empty segments and `..` are all rejected with an explicit error rather than
 * silently rewritten — the model sees exactly why the call was refused.
 */
export function sanitizeSubdir(
  raw: string
): { ok: true; dir: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, error: "directory is empty" }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return {
      ok: false,
      error:
        "directory must be relative — desktop downloads land inside the plugin's data folder, absolute paths are not writable",
    }
  }
  const parts = trimmed.split("/").map((p) => p.trim())
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\\"))) {
    return {
      ok: false,
      error: `directory "${raw}" is not a clean relative path (no "..", backslashes or empty segments)`,
    }
  }
  return { ok: true, dir: parts.join("/") }
}

/** A non-empty string setting from THIS call's config snapshot, else `fallback`. */
function callSetting(callCtx: PluginToolContext, key: string, fallback: string): string {
  const value = callCtx.config?.[key]
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/**
 * Map `items` through `fn` with at most `limit` in flight, keeping input order.
 * `shouldStop` is checked before each new item starts, so a cancelled call or
 * a run-wide refusal stops launching further work.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  shouldStop: () => boolean = () => false
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length).fill(undefined)
  let next = 0
  const worker = async () => {
    while (next < items.length && !shouldStop()) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return results
}

/**
 * Read a page through the host's promoted `web_fetch`.
 *
 * Goes through `ctx.agent.invokeTool` rather than the shared core directly:
 * that is the one door where the Settings kill switch, the SSRF guard, the
 * outbound rate limiter, the PII gate and this plugin's own
 * `networkAccess` clamp all run.
 *
 * The `userAgent` setting rides in as a header (an explicit `args.headers`
 * entry still wins). The tool call's session/message/signal context is
 * forwarded so the call bills the right session on multi-session hosts and
 * honours cancellation.
 */
async function webFetch(
  args: FetchArgs,
  ctx: PluginContext,
  callCtx: PluginToolContext
): Promise<unknown> {
  const userAgent = callSetting(callCtx, "userAgent", "")
  const headers: Record<string, string> = { ...(args.headers ?? {}) }
  if (userAgent && !headers["User-Agent"]) headers["User-Agent"] = userAgent
  return ctx.agent.invokeTool(
    "web_fetch",
    { ...args, headers },
    {
      ...(callCtx.signal ? { signal: callCtx.signal } : {}),
      ...(callCtx.sessionId ? { sessionId: callCtx.sessionId } : {}),
      ...(callCtx.messageId ? { messageId: callCtx.messageId } : {}),
    }
  )
}

type Download = PluginContext["network"]["download"]
type DownloadOptions = NonNullable<Parameters<Download>[2]> & { signal: AbortSignal }
type DownloadReceipt = Awaited<ReturnType<Download>> & { confirmation?: "written" | "handed-off" }

function derivedDesktopFilename(name: string) {
  const dot = name.lastIndexOf(".")
  const split = dot > 0 ? dot : name.length
  return `${name.slice(0, split)}-${crypto.randomUUID()}${name.slice(split)}`
}

async function webDownload(
  args: Record<string, unknown>,
  ctx: PluginContext,
  callCtx: PluginToolContext
): Promise<unknown> {
  const url = optionalString(args.url)?.trim()
  if (!url) return failure("url is required")
  // The mobile WebView has no download manager: the anchor the browser
  // fallback synthesises is a dead click. Refuse explicitly so the model
  // learns the file was NOT saved instead of reporting a phantom success.
  if (ctx.capabilities.mobile) {
    return failure("web_download cannot save files from the mobile shell")
  }

  const { signal } = callCtx
  const cancelled = () => ({ ...failure("web_download was cancelled"), cancelled: true })
  if (signal?.aborted) return cancelled()
  const suppliedName = optionalString(args.filename)?.trim()
  const basename = sanitizeFilename(suppliedName || basenameFromUrl(url))
  const filename =
    ctx.capabilities.tauri && !suppliedName ? derivedDesktopFilename(basename) : basename
  const rawDir = optionalString(args.directory) ?? callSetting(callCtx, "downloadDirectory", "")
  let dir = ""
  if (rawDir) {
    const scoped = sanitizeSubdir(rawDir)
    if (!scoped.ok) return failure(scoped.error)
    dir = scoped.dir
  }
  const destPath = ctx.capabilities.tauri && dir ? `${dir}/${filename}` : filename

  try {
    // `ctx.network.download`, not a manual `fetch` + `fs.writeFile`: the Rust
    // gateway streams the body as real BYTES into `<plugin>/data/<destPath>`
    // (`resolve_scoped` rejects traversal server-side), while the browser
    // fallback lands in the user's download folder.
    const options: DownloadOptions | undefined = signal ? { signal } : undefined
    const res: DownloadReceipt = options
      ? await ctx.network.download(url, destPath, options)
      : await ctx.network.download(url, destPath)
    const confirmation = res.confirmation ?? (ctx.capabilities.tauri ? "written" : "handed-off")
    return {
      ok: true as const,
      path: res.path,
      bytes: res.size,
      ...(res.contentType ? { contentType: res.contentType } : {}),
      confirmation,
      savedTo:
        confirmation === "written" ? ("plugin-data-dir" as const) : ("browser-download" as const),
    }
  } catch (err) {
    if ((err instanceof DOMException || err instanceof Error) && err.name === "AbortError")
      return cancelled()
    return failure(errorMessage(err))
  }
}

interface FetchedPage {
  ok?: boolean
  code?: string
  error?: string
  text?: string
  body?: string
}

function pageText(page: FetchedPage | undefined) {
  if (page?.ok === false) return ""
  return optionalString(page?.text)?.trim() || optionalString(page?.body)?.trim() || ""
}

const FETCH_EVENT_NAMES = new Set(["web_fetch", "WebFetch", "mcp__cognia-plugin-tools__web_fetch"])

function fetchedPageText(result: unknown) {
  const payload = Array.isArray(result)
    ? result
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("\n")
    : result
  if (typeof payload !== "string") return pageText(payload as FetchedPage)
  try {
    return pageText(JSON.parse(payload) as FetchedPage)
  } catch {
    return ""
  }
}

function hasRejectedStructure(text: string): boolean {
  if (/```(?:json\b|\s*[\[{])|\{\s*["}]/i.test(text)) return true
  if (!text.trimStart().startsWith("[")) return false
  try {
    return Array.isArray(JSON.parse(text))
  } catch {
    return false
  }
}

type PageOutcome =
  | { kind: "ok"; url: string; body: string }
  | { kind: "failed"; url: string; error: string }
  | { kind: "blocked"; error: string }

/**
 * `web_research` — a dogfood of the plugin Agent SDK (ADR-0026 §Agent-SDK):
 *   1. Shared `web_fetch` core via `invokeTool` — gather source text without
 *      registering another `web_fetch` tool or duplicating its
 *      SSRF/extraction/cache policy. Seed pages are read in parallel, at most
 *      `RESEARCH_FETCH_CONCURRENCY` at a time.
 *   2. `ctx.agent.runStreamed` — summarize the corpus as a live event stream.
 *   3. `outputFormat` — structured `{ summary, sources[] }` JSON output.
 *   4. PII redaction — applied by the host to every plugin run, so this tool
 *      does not (and cannot) opt out of it.
 *
 * The run is tool-enabled (`toolsEnabled` + `allowedTools: ["web_fetch"]`) so
 * the summarizer can pull follow-up pages itself; on hosts without the
 * sidecar it degrades to the text channel and `toolsAvailable` reports false.
 */
async function webResearch(
  args: Record<string, unknown>,
  ctx: PluginContext,
  callCtx: PluginToolContext
): Promise<unknown> {
  const query = typeof args.query === "string" ? args.query.trim() : ""
  if (!query) return failure("query is required")
  if (args.urls !== undefined && !Array.isArray(args.urls)) {
    return failure("urls must be an array of URL strings")
  }
  const urls = Array.from(
    new Set(
      ((args.urls as unknown[] | undefined) ?? [])
        .filter((u): u is string => typeof u === "string")
        .map((u) => u.trim())
        .filter(Boolean)
    )
  )
  if (urls.length > RESEARCH_MAX_URLS) {
    return failure(
      `web_research reads at most ${RESEARCH_MAX_URLS} seed URLs per call (got ${urls.length}); pass the most relevant ones — the run can fetch follow-up pages itself`
    )
  }

  const signal = callCtx.signal
  const cancelled = () => failure("web_research was cancelled")
  if (signal?.aborted) return cancelled()

  // 1. Gather source text through the same first-class fetch core, distilled
  //    per-source against the query so long pages collapse to the relevant
  //    part instead of filling the corpus with boilerplate.
  let blockedError: string | null = null
  const outcomes = await mapWithConcurrency<string, PageOutcome>(
    urls,
    RESEARCH_FETCH_CONCURRENCY,
    async (url) => {
      try {
        const fetched = (await webFetch(
          { url, maxBytes: PAGE_MAX_BYTES, prompt: query },
          ctx,
          callCtx
        )) as FetchedPage | undefined
        if (
          fetched?.code === "web-disabled" ||
          fetched?.code === "rate-limited" ||
          fetched?.code === "not-author-callable"
        ) {
          blockedError = fetched.error ?? fetched.code
          return { kind: "blocked", error: blockedError }
        }
        const body = pageText(fetched)
        if (!body) {
          return { kind: "failed", url, error: fetched?.error ?? "no readable content" }
        }
        return { kind: "ok", url, body }
      } catch (err) {
        const message = errorMessage(err)
        ctx.logger.warn(`web_research: fetch failed for ${url}: ${message}`)
        return { kind: "failed", url, error: message }
      }
    },
    () => blockedError !== null || signal?.aborted === true
  )
  if (blockedError !== null) return failure(blockedError)
  if (signal?.aborted) return cancelled()

  const gathered: Array<{ url: string; body: string }> = []
  const failed: Array<{ url: string; error: string }> = []
  for (const outcome of outcomes) {
    if (outcome?.kind === "ok") gathered.push({ url: outcome.url, body: outcome.body })
    else if (outcome?.kind === "failed") failed.push({ url: outcome.url, error: outcome.error })
  }

  const { corpus, supplied, truncated, omitted } = buildResearchCorpus(gathered)
  // The fetch core moved its banner to a payload-level `untrustedNotice` that
  // this tool does not forward, so the frame has to be re-applied here: every
  // byte of `corpus` is attacker-controlled page text going into a tool-enabled
  // run. One frame for the whole block, matching how the core frames a payload.
  const prompt = corpus
    ? `Research question: ${query}\n\nSources:\n${wrapUntrustedContent(corpus)}`
    : urls.length
      ? `Research question: ${query}\n\nNo seed page was readable. Use web_fetch for evidence.\n${wrapUntrustedContent(urls.join("\n"))}`
      : `Research question: ${query}`

  // 2-4. Summarize as a structured, PII-gated, streaming run. `toolsEnabled`
  // + `allowedTools` are a pair — without the former the run lands on the
  // text channel and the allowlist silently does nothing.
  const run = ctx.agent.runStreamed(prompt, {
    appendSystem: "You are a precise research summarizer. Cite the source URLs you used.",
    toolsEnabled: true,
    allowedTools: ["web_fetch"],
    outputFormat: {
      type: "json_schema",
      schema: {
        type: "object",
        properties: {
          summary: { type: "string", minLength: 1 },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: { url: { type: "string" }, title: { type: "string" } },
            },
          },
        },
        required: ["summary"],
      },
    },
    // Package B — output guardrail: never return an empty summary.
    guardrails: [
      {
        id: "web-research:non-empty-summary",
        type: "output",
        run: ({ output }) => ({
          tripwireTriggered: output.trim().length === 0,
          message: "research produced an empty summary",
        }),
      },
    ],
    // Package A — onStop lifecycle hook (observability).
    hooks: {
      onStop: (info) => ctx.logger.debug(`web_research finished on the ${info.channel} channel`),
    },
    // Package F — emit a per-run trace span.
    trace: true,
    ...(signal ? { abortSignal: signal } : {}),
  })

  // Drain the event stream. Deltas go to the DEBUG log only — at info level a
  // long summary flooded the plugin log one token at a time. A hiccup while
  // draining must not abort an otherwise-fine run; the authoritative outcome
  // comes from `run.result` below.
  const followUpFetched = new Set<string>()
  try {
    for await (const event of run) {
      if (event.type === "tool-result" && FETCH_EVENT_NAMES.has(event.toolName) && !event.isError) {
        const url = optionalString(event.input?.url)
        if (url && fetchedPageText(event.result)) followUpFetched.add(url)
      }
      if (event.type === "text-delta") ctx.logger.debug(event.delta)
    }
  } catch (err) {
    ctx.logger.warn(`web_research stream error: ${errorMessage(err)}`)
  }

  // `run.result` rejects on guardrail tripwires, the outbound PII gate,
  // cancellation and provider failures — collapse those into the same
  // `{ ok:false }` envelope every other failure path in this plugin returns.
  let result
  try {
    result = await run.result
  } catch (err) {
    return signal?.aborted ? cancelled() : failure(errorMessage(err))
  }

  if (signal?.aborted) return cancelled()
  const structured = result.object != null
  const summary = structured ? (result.object as { summary?: unknown }).summary : result.text
  if (typeof summary !== "string" || !summary.trim())
    return failure("research produced an empty summary")
  if (!structured && result.parseError && hasRejectedStructure(summary)) {
    return failure("research produced an invalid structured summary")
  }
  const evidence = supplied.length
    ? "supplied"
    : followUpFetched.size
      ? "tool-fetched"
      : "unverified"
  if (urls.length && evidence === "unverified") {
    return {
      ...failure("No web evidence was available for the supplied URLs."),
      evidence,
      failed,
      supplied,
      fetched: gathered.map((page) => page.url),
    }
  }
  return {
    ok: true as const,
    format: structured ? "structured" : "text",
    evidence,
    ...(followUpFetched.size ? { followUpFetched: [...followUpFetched] } : {}),
    channel: result.channel,
    toolsAvailable: result.toolsAvailable,
    ...(result.finishReason ? { finishReason: result.finishReason } : {}),
    object: result.object ?? null,
    // The raw summary text rides along so a structured-parse failure still
    // hands the model the answer instead of `object: null` alone.
    text: result.text,
    parseError: result.parseError ?? null,
    // `fetched` read successfully; `supplied` entered the first-round model
    // input (`truncated` only in part); `omitted` were read but did not fit
    // the corpus. The run may still fetch an omitted page itself, so `cited`
    // lists what the answer names as its sources.
    fetched: gathered.map((g) => g.url),
    supplied,
    ...(truncated.length > 0 ? { truncated } : {}),
    ...(omitted.length > 0 ? { omitted } : {}),
    cited: citedSources(result.object),
    ...(failed.length > 0 ? { failed } : {}),
  }
}

/**
 * Join the read pages into one model input of at most `CORPUS_MAX_CHARS`,
 * in input order, and account for every page: whole, cut short, or left out
 * once the budget is spent.
 */
function buildResearchCorpus(pages: ReadonlyArray<{ url: string; body: string }>): {
  corpus: string
  supplied: string[]
  truncated: Array<{ url: string; suppliedChars: number; totalChars: number }>
  omitted: string[]
} {
  const parts: string[] = []
  const supplied: string[] = []
  const truncated: Array<{ url: string; suppliedChars: number; totalChars: number }> = []
  const omitted: string[] = []
  let used = 0
  let full = false
  for (const page of pages) {
    const header = `# ${page.url}\n`
    const room = CORPUS_MAX_CHARS - used - (parts.length > 0 ? 2 : 0) - header.length
    if (full || room <= 0) {
      full = true
      omitted.push(page.url)
      continue
    }
    const body = page.body.length > room ? page.body.slice(0, room) : page.body
    used += (parts.length > 0 ? 2 : 0) + header.length + body.length
    parts.push(header + body)
    supplied.push(page.url)
    if (body.length < page.body.length) {
      full = true
      truncated.push({ url: page.url, suppliedChars: body.length, totalChars: page.body.length })
    }
  }
  return { corpus: parts.join("\n\n"), supplied, truncated, omitted }
}

/** The distinct source URLs the structured answer cites, in its order. */
function citedSources(object: unknown): string[] {
  const sources = (object as { sources?: unknown } | null | undefined)?.sources
  if (!Array.isArray(sources)) return []
  const urls: string[] = []
  for (const source of sources) {
    const url = (source as { url?: unknown } | null)?.url
    if (typeof url === "string" && url.trim() && !urls.includes(url.trim())) urls.push(url.trim())
  }
  return urls
}

export const WEB_TOOL_NAMES = ["web_download", "web_research"] as const

function buildTools(ctx: PluginContext) {
  return [
    definePluginTool({
      name: "web_download",
      definition: {
        name: "web_download",
        description:
          "Download a URL. Desktop writes a new file in the plugin folder and returns the actual path. A browser receives the suggested filename and manages the download. Mobile is unsupported.",
        // Writes a file the user did not pick, from a URL the model chose.
        requiresApproval: true,
        timeoutMs: WEB_DOWNLOAD_TIMEOUT_MS,
        parametersSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            url: { type: "string", description: "The URL to download." },
            filename: {
              type: "string",
              description:
                "Suggested basename. Desktop adds a unique suffix to names derived from the URL.",
            },
            directory: {
              type: "string",
              description:
                "Optional relative subfolder inside the plugin's data directory (desktop only).",
            },
          },
          required: ["url"],
        },
      },
      execute: (args, callCtx) => webDownload(args, ctx, callCtx),
    }),
    definePluginTool({
      name: "web_research",
      definition: {
        name: "web_research",
        description: `Research a question over up to ${RESEARCH_MAX_URLS} URLs and return a structured summary with cited sources. May fetch follow-up pages.`,
        timeoutMs: WEB_RESEARCH_TIMEOUT_MS,
        parametersSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            query: { type: "string", description: "The research question." },
            urls: {
              type: "array",
              items: { type: "string" },
              maxItems: RESEARCH_MAX_URLS,
              description: `Seed URLs to read first, at most ${RESEARCH_MAX_URLS} (optional — the run can fetch its own).`,
            },
          },
          required: ["query"],
        },
      },
      execute: (args, callCtx) => webResearch(args, ctx, callCtx),
    }),
  ]
}

// plugin.json is the manifest source of truth; the tools register
// imperatively in `activate`.
export const manifest = definePluginManifest(manifestJson)

export default definePlugin({
  manifest,
  activate: (ctx) => {
    // Package E — register an ambient context provider so every agent run this
    // plugin starts knows the web tools are available without re-stating it.
    ctx.agent.context.registerProvider(
      defineContextProvider({
        id: "web-tools:availability",
        name: "Web tools availability",
        // Speaks only for THIS plugin's tools. Whether the host's promoted
        // web_search / web_fetch can run is the host's own answer.
        provide: () =>
          "web_download writes a desktop file or hands the download to the browser. web_research summarizes available page evidence.",
      })
    )
    for (const tool of buildTools(ctx)) ctx.agent.registerTool(tool)
    ctx.logger.info("web-tools activated")
  },
})
