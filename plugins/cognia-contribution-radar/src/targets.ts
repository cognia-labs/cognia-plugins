import type { Radar, Subscription } from "./store"
import { repoName } from "./github"

export type Target = {
  id: string
  installationId: string
  repoId: string
  accountId: string
  projectId: string
  projectName: string
  issueProjectId: string
  name: string
  key: string
  rootId: string
  rootName: string
  rootPath: string
  repoBinding: boolean
  expectedLogin?: string
}

export function linked(sub: Subscription | undefined, target: Target) {
  return (
    sub?.id === target.installationId &&
    sub.repo?.id === target.repoId &&
    sub.repo.accountId === target.accountId &&
    (!sub.projectId || sub.projectId === target.projectId)
  )
}

export class Targets {
  constructor(readonly radar: Radar) {}
  get table() {
    return this.radar.db.table<Target, string>("targets")
  }
  async resolve(
    installationId: string,
    projectId: string,
    container: string,
    rootId: string,
    expectedAuthor = ""
  ): Promise<Target> {
    const expectedLogin = expectedAuthor.trim().replace(/^@/, "").toLowerCase() || undefined
    if (expectedLogin && !/^[a-z\d]+(?:-[a-z\d]+)*(?:\[bot\])?$/.test(expectedLogin))
      throw new Error("author")
    if (!container.trim() || !projectId) throw new Error("project")
    const { ctx } = this.radar
    const [sub, project, tracker] = await Promise.all([
      this.radar.checked(installationId),
      ctx.project.getProject(projectId),
      ctx.issues.getProject(container.trim()),
    ])
    if (!sub?.repo || (sub.projectId && sub.projectId !== projectId)) throw new Error("access")
    if (
      !project ||
      project.id !== projectId ||
      !tracker ||
      tracker.projectId !== project.id ||
      !(tracker.id === container.trim() || tracker.key === container.trim().toUpperCase())
    )
      throw new Error("project")
    const repos = tracker.resources.flatMap((res) =>
      res.kind === "github-repo" ? [repoName(res.repoFullName)] : []
    )
    if (repos.length && !repos.includes(repoName(sub.repo.fullName))) throw new Error("repository")
    const root = project.roots.find((r) => r.id === rootId && r.path.trim())
    const bound = tracker.resources.flatMap((res) =>
      res.kind === "workspace-root" ? [res.rootId] : []
    )
    if (!root || (bound.length && !bound.includes(rootId))) throw new Error("root")
    const { id: repoId, accountId } = sub.repo
    return {
      id: JSON.stringify([installationId, repoId, accountId, projectId, tracker.id]),
      installationId,
      repoId,
      accountId,
      projectId,
      projectName: project.name,
      issueProjectId: tracker.id,
      name: tracker.name,
      key: tracker.key,
      expectedLogin,
      rootId,
      rootPath: root.path,
      rootName: root.label || root.path.split(/[\\/]/).filter(Boolean).pop() || root.id,
      repoBinding: repos.length > 0,
    }
  }
  async verify(target: Target) {
    const checked = await this.resolve(
      target.installationId,
      target.projectId,
      target.issueProjectId,
      target.rootId,
      target.expectedLogin
    )
    if (checked.rootPath !== target.rootPath) throw new Error("root")
    if (
      checked.id !== target.id ||
      checked.accountId !== target.accountId ||
      checked.repoId !== target.repoId ||
      checked.repoBinding !== target.repoBinding
    )
      throw new Error("access")
    return checked
  }
  async subscribe(target: Target) {
    const checked = await this.verify(target)
    await this.table.put(checked)
    return checked
  }
  async list(installationId: string) {
    const rows = await this.table.where("installationId").equals(installationId).toArray()
    const valid = await Promise.allSettled(rows.map((t) => this.verify(t)))
    return valid.flatMap((v) => (v.status === "fulfilled" ? [v.value] : []))
  }
  async unsubscribe(target: Target) {
    await this.table.delete(target.id)
  }
}
