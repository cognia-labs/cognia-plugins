/**
 * Final-answer synthesis: grounded, cited prose drawn only from gathered
 * evidence.
 *
 * The model writes `[n]` markers against the EVIDENCE numbering (the order
 * sources appear in `state.knowledge`). Whatever it emits, this module then
 * renumbers the used markers in first-appearance order so the inline `[n]` and
 * the `citations` array (and any rendered Sources list) index identically —
 * previously the list was renumbered while the markers kept evidence indices,
 * so `[5]` could dangle or point at the wrong row.
 */
import { unwrapUntrustedContent } from "@cognia/plugin-sdk"

import type { AiBridge } from "../lib/ai"
import { completeText } from "../lib/ai"
import type { Citation } from "../types"
import { draftAnswerMessages, systemPromptFor, type SystemPromptResolver } from "./prompts"
import { renderEvidence, type ResearchState } from "./workspace"

export async function draftAnswer(
  state: ResearchState,
  ai: AiBridge,
  beast: boolean,
  prompt?: SystemPromptResolver
): Promise<{ answer: string; evidenceAnswer: string; citations: Citation[]; tokens: number }> {
  const evidence = renderEvidence(state)
  const [instruction, budgetInstruction] = await Promise.all([
    systemPromptFor("draft-answer", prompt),
    beast ? systemPromptFor("draft-answer-budget", prompt) : undefined,
  ])
  const { text, tokens } = await completeText(
    ai,
    draftAnswerMessages(
      state.question,
      evidence,
      beast,
      state.config.locale,
      instruction,
      budgetInstruction
    ),
    { temperature: 0.3, maxTokens: 2_000 }
  )
  const evidenceAnswer = stripSourcesTail(text)
  const { answer, citations } = alignCitations(evidenceAnswer, state)
  return { answer, citations, evidenceAnswer, tokens }
}

/**
 * Rewrite the answer's `[n]` markers into a compact 1..k numbering ordered by
 * first appearance, and return the matching citation list. Markers outside
 * `1..knowledge.length` are left untouched — they are literal brackets (years,
 * footnote-like text), not citations. When nothing valid is cited the list
 * falls back to every gathered source, as before.
 */
export function alignCitations(
  answer: string,
  state: ResearchState
): { answer: string; citations: Citation[] } {
  const toCitation = (n: number): Citation => {
    const k = state.knowledge[n - 1]
    // The untrusted banner is prompt-facing chrome; it must not end up as the
    // link label in a user-visible Sources list.
    return {
      url: k.url,
      title: unwrapUntrustedContent(k.title),
      ...(k.publishedDate ? { publishedDate: k.publishedDate } : {}),
    }
  }

  const order: number[] = []
  const seen = new Set<number>()
  for (const m of answer.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1])
    if (n >= 1 && n <= state.knowledge.length && !seen.has(n)) {
      seen.add(n)
      order.push(n)
    }
  }
  if (order.length === 0) {
    return { answer, citations: state.knowledge.map((_, i) => toCitation(i + 1)) }
  }
  const remap = new Map(order.map((n, i) => [n, i + 1]))
  const rewritten = answer.replace(/\[(\d+)\]/g, (match, digits: string) => {
    const next = remap.get(Number(digits))
    return next === undefined ? match : `[${next}]`
  })
  return { answer: rewritten, citations: order.map(toCitation) }
}

/**
 * Remove a trailing model-written "Sources" section. The plugin appends a
 * canonical, deduplicated list itself, and the draft prompt no longer asks the
 * model for one — this stays as a defensive strip for models that emit one
 * anyway, and for section answers flowing into the report weave.
 */
export function stripSourcesTail(text: string): string {
  const lines = text.trimEnd().split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (
      /^(?:#{1,6}\s+|\*\*)?(?:sources|references|bibliography|参考资料|参考文献|资料来源|来源)(?:\*\*)?[:：]?(?:\*\*)?$/i.test(
        line
      )
    )
      return lines.slice(0, i).join("\n").trimEnd()
    if (
      line &&
      !/^(?:[-*+]\s|\d+[.)]\s|\[\d+\]|\[[^\]]+\]\(\s*https?:\/\/|<?https?:\/\/)/i.test(line)
    )
      break
  }
  return lines.join("\n")
}

export function hasAnswerBody(text: string): boolean {
  return text.split("\n").some((raw) => {
    const line = raw.trim()
    if (/^#{1,6}(?:\s|$)/.test(line)) return false
    const prose = line
      .replace(/^\d+[.)]\s+/, "")
      .replace(
        /!?\[[^\]]*\]\(\s*https?:\/\/[^\s)]+(?:\s+"[^"]*")?\s*\)|<?https?:\/\/\S+|\[\d+\]/gi,
        ""
      )
    return /[\p{L}\p{N}]/u.test(prose)
  })
}
