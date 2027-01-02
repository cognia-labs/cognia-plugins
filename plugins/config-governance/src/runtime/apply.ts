/**
 * Apply the hunks a user selected (ADR-0238 §7.8).
 *
 * Group changes by surface, copying incoming rules before removing outgoing ones.
 * On a cycle, keep both originals until their individual destinations commit.
 */

import type { PluginAgentConfigAPI } from "@cognia/plugin-sdk"

import { applyHunks, StaleHunkError } from "../engine/diff"
import { textFingerprint } from "../engine/hash"
import type { AuditRun, Hunk } from "../model"
import type { AppliedChange } from "./store"

export type SurfaceApplyStatus =
  "applied" | "stale" | "declined" | "gone" | "failed" | "blocked" | "cancelled"

export interface SurfaceApplyResult {
  surfaceKey: string
  status: SurfaceApplyStatus
  hunks: number
  /** Where the text now lives, when applied. */
  resultKey?: string
  error?: string
  blocked?: number
  recordError?: string
  unrecorded?: AppliedChange
}

export interface ApplyDeps {
  agentConfig: PluginAgentConfigAPI
  signal?: AbortSignal
  now(): number
  newId(): string
  /** The one-line summary the confirmation shows. */
  summarize(surfaceName: string, hunks: number, moves: { source: string; target: string }[]): string
  record(change: AppliedChange): Promise<void>
}

/** Hunks of the selected findings, by surface, destinations of moves first. */
export function planApply(
  run: AuditRun,
  findingIds: ReadonlySet<string>
): Array<{ surfaceKey: string; hunks: Hunk[] }> {
  const selected = new Map(
    run.findings
      .filter((finding) => findingIds.has(finding.id))
      .map((finding) => [finding.id, finding])
  )
  const parts = new Map<string, Hunk[]>()
  for (const hunk of run.hunks) {
    if (selected.has(hunk.findingId))
      parts.set(hunk.findingId, [...(parts.get(hunk.findingId) ?? []), hunk])
  }
  for (const finding of selected.values()) {
    if (finding.action !== "move") continue
    const pair = parts.get(finding.id) ?? []
    const source = pair.find(
      (h) => h.surfaceKey === finding.location.surfaceKey && h.before.length > 0 && !h.after.length
    )
    const copy = pair.find(
      (h) => h.surfaceKey === finding.moveTo && !h.before.length && h.after.length > 0
    )
    if (!source || !copy || pair.length !== 2 || source.surfaceKey === copy.surfaceKey)
      selected.delete(finding.id)
  }
  const groups = new Map<string, Hunk[]>()
  for (const hunk of run.hunks) {
    if (!selected.has(hunk.findingId)) continue
    const list = groups.get(hunk.surfaceKey) ?? []
    list.push(hunk)
    groups.set(hunk.surfaceKey, list)
  }
  const moveDestinations = new Set(
    [...selected.values()].flatMap((finding) =>
      finding.action === "move" && finding.moveTo ? [finding.moveTo] : []
    )
  )
  return [...groups.entries()]
    .map(([surfaceKey, hunks]) => ({ surfaceKey, hunks }))
    .sort(
      (a, b) =>
        Number(moveDestinations.has(b.surfaceKey)) - Number(moveDestinations.has(a.surfaceKey))
    )
}

function errorCode(error: unknown): string | undefined {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  return typeof code === "string" ? code : undefined
}

export async function applySelected(
  deps: ApplyDeps,
  run: AuditRun,
  findingIds: ReadonlySet<string>
): Promise<SurfaceApplyResult[]> {
  const results: SurfaceApplyResult[] = []
  const surfaces = new Map(run.surfaces.map((entry) => [entry.surface.key, entry]))
  const moves = new Map(
    run.findings
      .filter((finding) => finding.action === "move")
      .map((finding) => [finding.id, finding.moveTo])
  )
  const sources = new Map(run.findings.map((finding) => [finding.id, finding.location.surfaceKey]))
  const copies = new Map<string, { original: string; text: string; hunks: Hunk[] }>()
  const plan = planApply(run, findingIds)
  const phases: typeof plan = []
  const removals: typeof plan = []
  const isCopy = (h: Hunk) => moves.get(h.findingId) === h.surfaceKey
  const isRemoval = (h: Hunk) => moves.has(h.findingId) && !isCopy(h)

  for (const group of plan) {
    const out = group.hunks.filter(isRemoval)
    if (out.length && group.hunks.some(isCopy)) {
      phases.push({ ...group, hunks: group.hunks.filter((h) => !isRemoval(h)) })
      removals.push({ ...group, hunks: out })
    } else phases.push(group)
  }
  for (const group of [...phases, ...removals]) {
    const { surfaceKey } = group
    const entry = surfaces.get(surfaceKey)
    const name = entry?.surface.name ?? surfaceKey
    const prior = copies.get(surfaceKey)
    const result = { surfaceKey, hunks: group.hunks.length }
    if (deps.signal?.aborted) {
      results.push({ ...result, status: "cancelled" })
      continue
    }
    try {
      const required = new Map<string, string>()
      const targets = new Set(group.hunks.filter(isRemoval).map((h) => moves.get(h.findingId)!))
      for (const target of targets) {
        const copy = copies.get(target)
        if (!copy) continue
        deps.signal?.throwIfAborted()
        const live = await deps.agentConfig.readSurface(target, { workspaceId: run.workspaceId })
        if (live?.key === target && live.text === copy.text) required.set(target, live.text)
      }
      deps.signal?.throwIfAborted()
      const hunks = group.hunks.filter(
        (h) => !isRemoval(h) || required.has(moves.get(h.findingId)!)
      )
      const blocked = group.hunks.length - hunks.length
      if (!hunks.length) {
        results.push({ ...result, status: "blocked" })
        continue
      }
      const key = surfaceKey
      const document = await deps.agentConfig.readSurface(key, { workspaceId: run.workspaceId })
      if (!document) {
        results.push({ ...result, status: "gone" })
        continue
      }
      const changed = prior
        ? prior.text !== document.text
        : (entry?.version !== undefined && entry.version !== document.version) ||
          (hunks.some((h) => !h.before.length) &&
            entry?.textHash !== textFingerprint(document.text))
      if (changed) {
        results.push({ ...result, status: "stale" })
        continue
      }
      const text = prior
        ? applyHunks(prior.original, [...prior.hunks, ...hunks])
        : applyHunks(document.text, hunks)
      if (deps.signal?.aborted) {
        results.push({ ...result, status: "cancelled" })
        continue
      }
      const edit = {
        key,
        text,
        expectedText: document.text,
        ...(deps.signal && { signal: deps.signal }),
        ...(hunks.some((h) => moves.has(h.findingId)) && { requireInPlace: true }),
        ...(required.size > 0 && {
          requiredCopies: Array.from(required, ([key, text]) => ({ key, text })),
        }),
        ...(document.version ? { version: document.version } : {}),
        workspaceId: run.workspaceId,
        summary: deps.summarize(
          name,
          hunks.length,
          hunks.flatMap((h) => {
            const target = moves.get(h.findingId)
            return target ? [{ source: sources.get(h.findingId)!, target }] : []
          })
        ),
      }
      const written = await deps.agentConfig.applyEdit(edit)
      if (written.key === key) {
        if (prior) prior.text = text
        else if (hunks.some(isCopy))
          copies.set(surfaceKey, { original: document.text, text, hunks })
      }
      const applied: SurfaceApplyResult = {
        surfaceKey,
        status: "applied",
        hunks: hunks.length,
        resultKey: written.key,
        ...(blocked ? { blocked } : {}),
      }
      const change: AppliedChange = {
        id: deps.newId(),
        at: deps.now(),
        workspaceId: run.workspaceId,
        surfaceKey,
        resultKey: written.key,
        surfaceName: name,
        findingIds: [...new Set(hunks.map((h) => h.findingId))],
        hunks: hunks.length,
      }
      try {
        await deps.record(change)
      } catch (error) {
        applied.recordError = error instanceof Error ? error.message : String(error)
        applied.unrecorded = change
      }
      results.push(applied)
    } catch (error) {
      if (deps.signal?.aborted) {
        results.push({ ...result, status: "cancelled" })
      } else if (error instanceof StaleHunkError || errorCode(error) === "agent_config_stale") {
        results.push({ ...result, status: "stale" })
      } else if (errorCode(error) === "agent_config_consent_denied") {
        results.push({ ...result, status: "declined" })
      } else {
        results.push({
          ...result,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  return results
}
