import type { AiBridge } from "../lib/ai"
import { completeJson } from "../lib/ai"
import { tryExtractJson } from "../lib/json"
import { evaluateMessages, systemPromptFor, type SystemPromptResolver } from "./prompts"

export interface Evaluation {
  pass: boolean
  unavailable?: true
  reasons: string[]
}

interface RawEvaluation {
  pass?: unknown
  reasons?: unknown
}

export async function evaluateAnswer(
  question: string,
  answer: string,
  evidence: string,
  ai: AiBridge,
  locale?: string,
  signal?: AbortSignal,
  prompt?: SystemPromptResolver
): Promise<{ evaluation: Evaluation; tokens: number }> {
  const instruction = await systemPromptFor("evaluate", prompt)
  try {
    const res = await completeJson(
      ai,
      evaluateMessages(question, answer, evidence, locale, instruction),
      (t) => tryExtractJson<RawEvaluation | undefined>(t, undefined),
      { temperature: 0, maxTokens: 400 }
    )
    const evaluation =
      typeof res.value?.pass === "boolean" ? normalizeEvaluation(res.value) : unavailable()
    return { evaluation, tokens: res.tokens }
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err
    return { evaluation: unavailable(), tokens: 0 }
  }
}

function unavailable(): Evaluation {
  return { pass: false, unavailable: true, reasons: ["evaluator unavailable"] }
}

export function normalizeEvaluation(raw: RawEvaluation): Evaluation {
  const pass = raw.pass === true
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((r): r is string => typeof r === "string")
    : []
  return { pass, reasons }
}
