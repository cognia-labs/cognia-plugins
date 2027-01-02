/**
 * DeepResearch report layer — builds on DeepSearch.
 *
 * Pipeline (NVIDIA AI-Q / Jina DeepResearch shape):
 *   1. Scout    — a quick landscape search over the topic.
 *   2. Architect— an evidence-grounded outline (title + section questions).
 *   3. Sections — run the DeepSearch loop per section, in parallel (bounded).
 *   4. Coherence— merge section findings into one report (unify terminology,
 *                 transitions) and append a deduplicated Sources list.
 *
 * Citations: each section's DeepSearch loop numbers its own sources 1..k, so a
 * naive merge makes `[1]` mean a different page per section. Before weaving,
 * every section's markers are remapped onto ONE global index — the same index
 * the appended Sources list uses — so inline markers resolve correctly in the
 * final report.
 */
import { completeJson, completeText, reportBudgetSpent } from "../lib/ai"
import { tryExtractJson } from "../lib/json"
import { isFatalResearchError, classifyResearchError } from "../errors"
import { DEFAULT_CONFIG } from "../types"
import { stripSourcesTail, hasAnswerBody } from "./answer"
import { normalizeUrl } from "../lib/url"
import type {
  Citation,
  DeepResearchResult,
  DeepSearchConfig,
  EngineDeps,
  ResearchOutline,
  SectionResult,
} from "../types"
import { runDeepSearch } from "./deepsearch"
import { engineText, reportEngineProgress } from "./progress"
import { coherenceMessages, outlineMessages, systemPromptFor } from "./prompts"

const SCOUT_RESULTS = 8
const SECTION_CONCURRENCY = 3
const SECTION_TOKEN_BUDGET = 60_000

const SECTION_CONFIG: Partial<DeepSearchConfig> = {
  maxSteps: 10,
  tokenBudget: SECTION_TOKEN_BUDGET,
  readTopK: 3,
}

export async function runDeepResearch(
  topic: string,
  engine: EngineDeps,
  configOverride: Partial<DeepSearchConfig> = {},
  approvedOutline?: ResearchOutline
): Promise<DeepResearchResult> {
  const budget = { used: 0, limit: configOverride.tokenBudget ?? DEFAULT_CONFIG.tokenBudget }
  const deps: EngineDeps = { ...engine, ai: { ...engine.ai, reportBudget: budget } }
  reportEngineProgress(deps, 0.02, "progress.scoping")
  const emptyOutline: ResearchOutline = {
    title: topic,
    sections: [{ heading: topic, question: topic }],
  }
  if (deps.signal?.aborted)
    return cancelledReport(topic, approvedOutline ?? emptyOutline, budget.used, deps)

  let outline = approvedOutline
  if (!outline) {
    const landscape = await scout(topic, deps, configOverride.searchResultsPerQuery)
    if (deps.signal?.aborted) return cancelledReport(topic, emptyOutline, budget.used, deps)
    outline = await architect(topic, landscape, deps, configOverride.locale)
  }
  if (deps.signal?.aborted) return cancelledReport(topic, outline, budget.used, deps)

  // Sections must not report their own progress — the outer loop owns the bar.
  // OMIT the key; setting it to `undefined` is what `exactOptionalPropertyTypes`
  // rejects, and it is not equivalent (see the config note below).
  const { reportProgress: _sectionProgress, ...sectionDeps } = deps
  const sectionConfig: Partial<DeepSearchConfig> = {
    ...SECTION_CONFIG,
    // Same rule, and here a present-but-undefined key was a live bug rather
    // than a style nit: `runDeepSearch` merges `{ ...DEFAULT_CONFIG, ...override }`,
    // so passing `searchResultsPerQuery: undefined` CLOBBERED the default and
    // every section search asked for `undefined` results instead of 6.
    // Spreading SECTION_CONFIG first already supplies its own `readTopK`.
    ...(configOverride.maxSteps !== undefined ? { maxSteps: configOverride.maxSteps } : {}),
    ...(configOverride.maxBadAttempts !== undefined
      ? { maxBadAttempts: configOverride.maxBadAttempts }
      : {}),
    ...(configOverride.readTopK !== undefined ? { readTopK: configOverride.readTopK } : {}),
    ...(configOverride.searchResultsPerQuery !== undefined
      ? { searchResultsPerQuery: configOverride.searchResultsPerQuery }
      : {}),
    ...(configOverride.locale !== undefined ? { locale: configOverride.locale } : {}),
  }

  const shouldStop = () => deps.signal?.aborted === true || reportBudgetSpent(deps.ai)

  let done = 0
  const settled = await mapLimit(
    outline.sections,
    SECTION_CONCURRENCY,
    async (section): Promise<SectionResult> => {
      const result = await runDeepSearch(section.question, sectionDeps, sectionConfig)
      done += 1
      reportEngineProgress(
        deps,
        0.1 + 0.8 * (done / Math.max(1, outline.sections.length)),
        "progress.section",
        { done, total: outline.sections.length, heading: section.heading }
      )
      return {
        heading: section.heading,
        question: section.question,
        answer: result.answer,
        citations: result.citations,
        gaveUp: result.gaveUp,
        verification: result.verification,
        ...(result.aborted ? { aborted: true } : {}),
        steps: result.steps.length,
      }
    },
    { shouldStop }
  )
  const sections = settled.filter((s): s is SectionResult => s !== undefined)
  // A cancelled section's stub answer must not reach the report; its citations
  // are kept below only if a real section happened to share the URL anyway.
  const usable = sections.filter((s) => !s.aborted && s.answer.trim())

  reportEngineProgress(deps, 0.95, "progress.weaving")
  const citations = dedupeCitations(usable.flatMap((s) => s.citations))
  const globalIndex = new Map(citations.map((c, i) => [normalizeUrl(c.url), i + 1]))
  for (const section of usable) {
    section.answer = renumberMarkers(section.answer, section.citations, globalIndex)
  }

  // The coherence pass is another model call — skip it when the run was cut
  // short or the budget is already spent; the concatenated sections still make
  // a correct report, just less polished.
  const skipCoherence = shouldStop() || usable.length === 0
  const { report, assembly } = await weave(
    topic,
    outline,
    usable,
    citations,
    deps,
    configOverride.locale,
    skipCoherence
  )

  reportEngineProgress(deps, 1, deps.signal?.aborted ? "progress.cancelled" : "progress.done")
  return {
    topic,
    title: outline.title,
    report,
    assembly,
    ...(deps.signal?.aborted ? { aborted: true } : {}),
    outline,
    sections,
    citations,
    usage: { totalTokens: budget.used },
    gaveUp:
      assembly !== "merged" ||
      deps.signal?.aborted === true ||
      sections.length < outline.sections.length ||
      sections.some((s) => s.gaveUp || s.aborted),
  }
}

/**
 * Rewrite a section answer's `[n]` markers from its LOCAL citation list onto
 * the report's global source index. Section citations are contiguous 1..k
 * (the DeepSearch loop renumbers on the way out), so any marker within range
 * is a citation. Literal brackets colliding with a different section’s source use parentheses.
 */
export function renumberMarkers(
  answer: string,
  local: Citation[],
  globalIndex: Map<string, number>
): string {
  const used = new Set(globalIndex.values())
  return answer.replace(/\[(\d+)\]/g, (match, digits: string) => {
    const n = Number(digits)
    const cited = local[n - 1]
    const global = cited && globalIndex.get(normalizeUrl(cited.url))
    if (global !== undefined) return `[${global}]`
    return used.has(n) ? `(${digits})` : match
  })
}

async function scout(topic: string, deps: EngineDeps, searchWidth?: number): Promise<string> {
  try {
    const hits = await deps.search(topic, searchWidth ?? SCOUT_RESULTS)
    return hits.map((h) => `- ${h.title}: ${h.content.slice(0, 150)}`).join("\n")
  } catch (err) {
    if (isFatalResearchError(err) || (err instanceof Error && err.name === "AbortError")) throw err
    deps.logger?.warn("scout search failed", err)
    return ""
  }
}

async function architect(
  topic: string,
  landscape: string,
  deps: EngineDeps,
  locale?: string
): Promise<ResearchOutline> {
  try {
    const res = await completeJson<{ title?: unknown; sections?: unknown }>(
      deps.ai,
      outlineMessages(topic, landscape, locale, await systemPromptFor("outline", deps.prompt)),
      (t) => tryExtractJson<{ title?: unknown; sections?: unknown } | null>(t, null) ?? {},
      { temperature: 0.3, maxTokens: 900 }
    )
    return normalizeOutline(topic, res.value)
  } catch (err) {
    if (
      classifyResearchError(err) !== "FAILED" ||
      (err instanceof Error && err.name === "AbortError")
    )
      throw err
    deps.logger?.warn("outline generation failed; using single-section fallback", err)
    return { title: topic, sections: [{ heading: topic, question: topic }] }
  }
}

export function normalizeOutline(
  topic: string,
  raw: { title?: unknown; sections?: unknown }
): ResearchOutline {
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : topic
  const sections = Array.isArray(raw.sections)
    ? raw.sections
        .filter((s): s is Record<string, unknown> => s !== null && typeof s === "object")
        .filter((s) => typeof s.question === "string" && (s.question as string).trim())
        .map((s) => ({
          heading:
            typeof s.heading === "string" && s.heading.trim()
              ? (s.heading as string).trim()
              : (s.question as string).trim(),
          question: (s.question as string).trim(),
        }))
    : []
  return { title, sections: sections.length > 0 ? sections : [{ heading: topic, question: topic }] }
}

async function weave(
  topic: string,
  outline: ResearchOutline,
  sections: SectionResult[],
  citations: Citation[],
  deps: EngineDeps,
  locale: string | undefined,
  skipCoherence: boolean
): Promise<Pick<DeepResearchResult, "report" | "assembly">> {
  const blocks = sections.map((s) => `## ${s.heading}\n${s.answer}`).join("\n\n")
  if (!blocks) return { report: "", assembly: "skipped" }
  let prose = `# ${outline.title}\n\n${blocks}`
  let assembly: DeepResearchResult["assembly"] = skipCoherence ? "skipped" : "fallback"
  if (!skipCoherence) {
    try {
      const res = await completeText(
        deps.ai,
        coherenceMessages(
          topic,
          outline.title,
          blocks,
          locale,
          await systemPromptFor("coherence", deps.prompt)
        ),
        {
          temperature: 0.4,
          maxTokens: 4_000,
        }
      )
      const merged = stripSourcesTail(res.text).trim()
      const markers = merged.matchAll(/\[(\d+)\]/g)
      const valid = Array.from(markers).every(([, digits]) => {
        const n = Number(digits)
        return n >= 1 && n <= citations.length
      })
      if (hasAnswerBody(merged) && valid && !deps.signal?.aborted) {
        prose = merged
        assembly = "merged"
      }
    } catch (err) {
      deps.logger?.warn("coherence pass failed; concatenating sections", err)
    }
  }
  // Always append a deterministic, deduplicated Sources list so URLs are
  // correct regardless of how the model renumbered inline markers.
  return { report: `${prose}\n\n${renderSourcesList(citations)}`.trim(), assembly }
}

function cancelledReport(
  topic: string,
  outline: ResearchOutline,
  tokens: number,
  deps: EngineDeps
): DeepResearchResult {
  reportEngineProgress(deps, 1, "progress.cancelled")
  return {
    topic,
    title: outline.title,
    report: `# ${outline.title}\n\n_${engineText(deps, "report.cancelledEmpty")}_`,
    outline,
    sections: [],
    assembly: "skipped",
    aborted: true,
    citations: [],
    usage: { totalTokens: tokens },
    gaveUp: true,
  }
}

function renderSourcesList(citations: Citation[]): string {
  if (citations.length === 0) return ""
  const items = citations.map((c, i) => {
    const date = c.publishedDate?.trim()
    return `${i + 1}. [${c.title || c.url}](${c.url})${date ? ` (${date.slice(0, 24)})` : ""}`
  })
  return `## Sources\n${items.join("\n")}`
}

export function dedupeCitations(citations: Citation[]): Citation[] {
  const seen = new Set<string>()
  const out: Citation[] = []
  for (const c of citations) {
    // Canonicalised key: `?utm_*` / fragment / casing variants of one page are
    // one source, not several rows in the list.
    const key = normalizeUrl(c.url)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(c)
  }
  return out
}

/**
 * Run `fn` over `items` with at most `limit` in flight; preserves order.
 * Sparse return: entries never started (because `shouldStop` fired or a
 * sibling failed) stay `undefined`. The first failure is rethrown after the
 * in-flight work settles — previously a rejection raced out through
 * `Promise.all` while the remaining workers kept launching new items and
 * burning model calls nobody awaited.
 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options: { shouldStop?: () => boolean } = {}
): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array(items.length)
  let next = 0
  let firstError: unknown
  let failed = false
  async function worker(): Promise<void> {
    while (true) {
      if (failed || options.shouldStop?.() === true) return
      const i = next++
      if (i >= items.length) return
      try {
        results[i] = await fn(items[i], i)
      } catch (err) {
        if (!failed) {
          failed = true
          firstError = err
        }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) || 1 }, () => worker()))
  if (failed) throw firstError
  return results
}
