import type { BotRunContextV1 } from "@cognia/plugin-sdk"
import { GithubRequestError } from "@cognia/github-bot-kit"
import { ZodError } from "zod"
import metadata from "../plugin.json"
import { readRepository, repoName } from "./github"
import { permitted, scopeKey, type Failure, type Radar } from "./store"

function failure(error: unknown): { error: Failure; retryAt?: number } {
  if (error instanceof GithubRequestError) {
    if (error.rateLimited) return { error: "rate", retryAt: error.retryAt }
    if ([401, 403, 404].includes(error.status)) return { error: "access" }
    return { error: "offline" }
  }
  if (error instanceof ZodError) return { error: "invalid" }
  if (error instanceof Error) {
    if (error.name === "AbortError") return { error: "interrupted" }
    if (error.message === "repository") return { error: "repository" }
    if (/network|offline|fetch|load failed|timeout|timed out|connection reset/i.test(error.message))
      return { error: "offline" }
  }
  return { error: "access" }
}

export async function refresh(radar: Radar, run: BotRunContextV1) {
  const { installationId: id, runId } = run
  const { ctx } = radar
  const signal = AbortSignal.any([run.signal, radar.signal.signal])
  const zh = ctx.i18n.getCurrentLocale().startsWith("zh")
  const get = async () => {
    const [installation, access] = await Promise.all([
      ctx.bots.getInstallation(runId),
      radar.access(id),
    ])
    const name = repoName(installation.config.repository)
    if (
      !access ||
      access.name !== name ||
      access.scope !== scopeKey(installation.scope) ||
      installation.id !== id ||
      name !== repoName(run.config.repository) ||
      installation.status !== "enabled" ||
      !installation.credentialSlots.some((slot) => slot.id === "github" && slot.bound)
    )
      throw new Error("binding")
    const projectId = installation.scope.workspaceId ?? installation.scope.projectId
    if (projectId && !(await ctx.project.getProject(projectId))) throw new Error("scope")
    return {
      ...access,
      poll: installation.triggers.some((t) => t.id === "poll" && t.armed),
    }
  }
  let token: string | undefined
  try {
    signal.throwIfAborted()
    const info = await get()
    if (run.event.triggerId !== "scan" && !(run.event.triggerId === "poll" && info.poll)) return
    const scan = await radar.begin(info, run.event.triggerId === "poll")
    if (scan === "access") return { summary: metadata.i18n.locales[zh ? "zh-CN" : "en"].pollPaused }
    if (!scan)
      return { summary: zh ? "刷新进行中或正在等待限流解除" : "Refresh active or rate limited" }
    token = scan.id
    const result = await radar.read(info, (changed) =>
      readRepository(
        ctx,
        { runId, slotId: "github" },
        info.name,
        (repo) => radar.identity(id, scan.id, repo),
        AbortSignal.any([signal, changed])
      )
    )
    const latest = await get()
    if (!permitted(info, latest)) throw new Error("binding")
    signal.throwIfAborted()
    if (!(await radar.finish(id, scan.id, result))) return
    if (!result.pagesComplete) {
      await ctx.bots.recordMonitor(runId, { lastError: "incomplete" }).catch(() => {})
      return { summary: zh ? "读取未完成，请核实" : "Partial scan. Verify before importing." }
    }
    await ctx.bots
      .recordMonitor(runId, {
        lastSuccessAt: scan.started,
        lastError: null,
        cursor: new Date(scan.started).toISOString(),
      })
      .catch(() => {})
    return {
      summary: zh ? "已核对事项列表" : "Issue list refreshed",
      output: { count: result.items.length },
    }
  } catch (e) {
    const outcome: { error: Failure; retryAt?: number } =
      signal.aborted && e === signal.reason ? { error: "interrupted" } : failure(e)
    if (token) {
      if (!(await radar.finish(id, token, outcome))) return
    } else if (outcome.error !== "interrupted") await radar.invalidate(id)
    await ctx.bots
      .recordMonitor(runId, { lastError: outcome.error, retryAt: outcome.retryAt })
      .catch(() => {})
    if (signal.aborted) signal.throwIfAborted()
    return {
      summary: zh
        ? "读取失败，请检查绑定和刷新记录"
        : "Read failed. Check the binding and refresh status.",
      output: outcome,
    }
  }
}
