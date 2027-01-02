import { fixture, project, workspace } from "./fixtures.test-helper"
import { Radar } from "./store"
import { refresh } from "./bot"
import { Targets } from "./targets"
test("AC03: validate an empty container by key, prevent cross-workspace, repository and root mixups", async () => {
  const f = fixture(),
    r = new Radar(f.ctx),
    targets = new Targets(r)
  await refresh(r, f.run())
  const target = await targets.resolve("bot1", "ws", "APP", "root")
  expect(target).toMatchObject({
    projectId: "ws",
    issueProjectId: "tracker",
    projectName: "Desktop",
    name: "Product",
    rootId: "root",
    repoId: "11",
    accountId: "9",
  })
  expect(f.issues.getProject).toHaveBeenCalledWith("APP")
  expect(await targets.list("bot1")).toHaveLength(0)
  await targets.subscribe(target)
  expect(await targets.list("bot1")).toEqual([target])
  f.issues.getProject.mockResolvedValueOnce({ ...project, projectId: "other" })
  await expect(targets.subscribe(target)).rejects.toThrow("project")
  f.issues.getProject.mockResolvedValueOnce({
    ...project,
    resources: [{ kind: "github-repo", repoFullName: "wrong/repo" }],
  })
  await expect(targets.resolve("bot1", "ws", "APP", "root")).rejects.toThrow("repository")
  f.issues.getProject.mockResolvedValueOnce({
    ...project,
    resources: [{ kind: "workspace-root", rootId: "different" }],
  })
  await expect(targets.verify(target)).rejects.toThrow("root")
  f.projects.getProject.mockResolvedValueOnce({ ...workspace, roots: [] })
  await expect(targets.verify(target)).rejects.toThrow("root")
  f.issues.getProject.mockResolvedValueOnce(null)
  expect(await targets.list("bot1")).toEqual([])
  await f.db.delete()
})

test("AC03: a planned publishing identity is an editable expectation, separate from the verified reader", async () => {
  const f = fixture(),
    r = new Radar(f.ctx),
    targets = new Targets(r)
  await refresh(r, f.run())
  const chosen = await targets.resolve("bot1", "ws", "APP", "root", " @Contributor ")
  const saved = await targets.subscribe(chosen)
  expect((await targets.list("bot1"))[0]).toMatchObject({
    expectedLogin: "contributor",
    accountId: "9",
  })
  expect((await r.feed("bot1")).repo?.login).toBe("sam")
  await expect(targets.resolve("bot1", "ws", "APP", "root", "octo/project")).rejects.toThrow(
    "author"
  )
  await targets.unsubscribe(saved)
  expect(await targets.list("bot1")).toEqual([])
  await f.db.delete()
})

test("AC03: remounting the same root ID at a different path needs a fresh connection", async () => {
  const f = fixture(),
    r = new Radar(f.ctx),
    targets = new Targets(r)
  await refresh(r, f.run())
  const chosen = await targets.subscribe(await targets.resolve("bot1", "ws", "APP", "root"))
  f.projects.getProject.mockResolvedValue({
    ...workspace,
    roots: [{ ...workspace.roots[0], path: "/tmp/other" }],
  })
  await expect(targets.verify(chosen)).rejects.toThrow("root")
  expect(await targets.list("bot1")).toEqual([])
  const moved = await targets.subscribe(await targets.resolve("bot1", "ws", "APP", "root"))
  expect(moved.id).toBe(chosen.id)
  expect(moved).not.toEqual(chosen)
  await f.db.delete()
})
