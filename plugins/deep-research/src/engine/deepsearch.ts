/**
 * DeepSearch orchestrator — the iterative search→read→reason→answer loop.
 *
 * Pure in spirit (à la `lib/goal/turn-driver`): all I/O is injected via
 * `EngineDeps`, so the whole loop is unit-testable with mocked ai/search/read.
 * The loop accumulates evidence into a bounded IterResearch workspace and
 * self-evaluates answers (separate evaluator) before returning. Budget-forcing
 * + beast mode guarantee termination with a best-effort answer.
 */
import { unwrapUntrustedContent } from "@cognia/plugin-sdk"

import type { DeepSearchConfig, DeepSearchResult, EngineDeps, EngineMessageKey } from "../types"
import { DEFAULT_CONFIG } from "../types"
import { reportBudgetSpent, ReportBudgetSpent } from "../lib/ai"
import { decideNextAction, type ActionDecision } from "./actions"
import { draftAnswer, hasAnswerBody } from "./answer"
import { engineText, reportEngineProgress } from "./progress"
import { beastReason, shouldForceAnswer } from "./budget"
import { evaluateAnswer } from "./evaluate"
import { runReadStep } from "./read-step"
import { runSearchStep } from "./search-step"
import {
  appendReportNote,
  initState,
  MAX_GAP_QUEUE,
  recordStep,
  renderEvidence,
  type ResearchState,
} from "./workspace"

export async function runDeepSearch(
  question: string,
  deps: EngineDeps,
  configOverride?: Partial<DeepSearchConfig>
): Promise<DeepSearchResult> {
  const config: DeepSearchConfig = { ...DEFAULT_CONFIG, ...configOverride }
  const state = initState(question, config)
  reportEngineProgress(deps, 0, "progress.planning")

  try {
    const ai = {
      ...deps.ai,
      onUsage(tokens: number) {
        state.tokensUsed += tokens
      },
    }
    return await searchLoop(state, { ...deps, ai })
  } catch (err) {
    if (deps.signal?.aborted) return abortResult(state, deps)
    if (!(err instanceof ReportBudgetSpent)) throw err
    return emptyResult(state, "budget")
  }
}

async function searchLoop(state: ResearchState, deps: EngineDeps): Promise<DeepSearchResult> {
  const { config } = state
  while (true) {
    if (deps.signal?.aborted) {
      return abortResult(state, deps)
    }
    if (reportBudgetSpent(deps.ai)) return emptyResult(state, "budget")
    state.step += 1
    if (shouldForceAnswer(state)) {
      return finalize(state, deps, beastReason(state))
    }

    const { decision } = await decideNextAction(state, deps.ai, deps.signal, deps.prompt)
    if (deps.signal?.aborted) return abortResult(state, deps)
    if (reportBudgetSpent(deps.ai)) return emptyResult(state, "budget")
    const step = describe(decision)
    reportEngineProgress(deps, progress(state), step.key, step.params)

    if (decision.action === "search") {
      const { added, tokens: t } = await runSearchStep(decision.queries, state, deps)
      state.tokensUsed += t
      recordStep(state, "search", `${decision.queries.join(" · ")} → +${added.length} source(s)`)
      state.allowAnswer = true
    } else if (decision.action === "read") {
      const { added, tokens: t } = await runReadStep(decision.urls, state, deps, config.readTopK)
      state.tokensUsed += t
      for (const k of added) appendReportNote(state, `${k.title}: ${k.content.slice(0, 200)}`)
      recordStep(state, "read", `read ${added.length} new source(s)`)
      state.allowAnswer = true
    } else if (decision.action === "reflect") {
      let pushed = 0
      for (const gap of decision.gaps) {
        const key = gap.trim().toLowerCase()
        const known = state.gapQueue.some((g) => g.trim().toLowerCase() === key)
        if (!known && state.gapQueue.length < MAX_GAP_QUEUE) {
          state.gapQueue.push(gap)
          pushed += 1
        }
      }
      recordStep(state, "reflect", `+${pushed} sub-question(s)`)
    } else {
      const accepted = await tryAnswer(state, deps)
      if (accepted) return accepted
    }
  }
}

/** Draft + evaluate an answer. Returns the result on pass; bumps bad-attempt state on fail. */
async function tryAnswer(state: ResearchState, deps: EngineDeps): Promise<DeepSearchResult | null> {
  const { answer, evidenceAnswer, citations } = await draftAnswer(
    state,
    deps.ai,
    false,
    deps.prompt
  )
  if (deps.signal?.aborted) return abortResult(state, deps)
  if (!hasAnswerBody(answer)) return emptyResult(state, "rejected")
  const { evaluation } = await evaluateAnswer(
    state.question,
    evidenceAnswer,
    renderEvidence(state),
    deps.ai,
    state.config.locale,
    deps.signal,
    deps.prompt
  )

  if (deps.signal?.aborted) return abortResult(state, deps)
  if (evaluation.pass || evaluation.unavailable) {
    recordStep(state, "answer", evaluation.pass ? "accepted" : "unverified")
    reportEngineProgress(deps, 1, "progress.done")
    return {
      answer,
      citations,
      knowledge: state.knowledge,
      steps: state.steps,
      usage: { totalTokens: state.tokensUsed },
      gaveUp: !evaluation.pass,
      verification: evaluation.pass ? "passed" : "unverified",
    }
  }

  state.badAttempts += 1
  state.allowAnswer = false
  recordStep(
    state,
    "answer",
    `rejected: ${evaluation.reasons.join("; ") || "insufficient grounding"}`
  )
  return null
}

/**
 * Cancellation: return what was gathered WITHOUT one last model call — a user
 * who hit Stop does not want to wait for (or pay for) a beast-mode draft.
 */
function abortResult(state: ResearchState, deps: EngineDeps): DeepSearchResult {
  recordStep(state, "answer", "aborted")
  reportEngineProgress(deps, 1, "progress.cancelled")
  return {
    answer: state.evolvingReport
      ? engineText(deps, "answer.cancelledWithFindings", { findings: state.evolvingReport })
      : engineText(deps, "answer.cancelledEmpty"),
    citations: state.knowledge.map((k) => ({
      url: k.url,
      title: unwrapUntrustedContent(k.title),
      ...(k.publishedDate ? { publishedDate: k.publishedDate } : {}),
    })),
    knowledge: state.knowledge,
    steps: state.steps,
    usage: { totalTokens: state.tokensUsed },
    gaveUp: true,
    aborted: true,
    verification: "cancelled",
  }
}

function emptyResult(state: ResearchState, verification: "budget" | "rejected"): DeepSearchResult {
  recordStep(
    state,
    "answer",
    verification === "budget" ? "report budget exhausted before drafting" : "empty draft"
  )
  return {
    answer: "",
    citations: [],
    knowledge: state.knowledge,
    steps: state.steps,
    usage: { totalTokens: state.tokensUsed },
    gaveUp: true,
    verification,
  }
}

/** Beast mode: force the best possible answer from current evidence and return. */
async function finalize(
  state: ResearchState,
  deps: EngineDeps,
  reason: string
): Promise<DeepSearchResult> {
  const { answer, citations } = await draftAnswer(state, deps.ai, true, deps.prompt)
  if (deps.signal?.aborted) return abortResult(state, deps)
  if (!hasAnswerBody(answer)) return emptyResult(state, "rejected")
  recordStep(state, "answer", `forced (${reason})`)
  reportEngineProgress(deps, 1, "progress.done")
  return {
    answer,
    citations,
    knowledge: state.knowledge,
    steps: state.steps,
    usage: { totalTokens: state.tokensUsed },
    gaveUp: true,
    verification: state.badAttempts ? "rejected" : "budget",
  }
}

function progress(state: ResearchState): number {
  return Math.min(0.95, state.step / state.config.maxSteps)
}

function describe(decision: ActionDecision): {
  key: EngineMessageKey
  params?: Record<string, string | number>
} {
  switch (decision.action) {
    case "search":
      return {
        key: "progress.searching",
        params: { queries: decision.queries.join(", ").slice(0, 80) },
      }
    case "read":
      return { key: "progress.reading", params: { count: decision.urls.length } }
    case "reflect":
      return { key: "progress.refining", params: { gaps: decision.gaps.join("; ").slice(0, 80) } }
    case "answer":
      return { key: "progress.drafting" }
  }
}
