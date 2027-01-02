import { pilot, local, project } from "./fixtures.test-helper"
import { Notebook, lastIntent } from "./notebook"
import { Imports } from "./imports"
import { template } from "./proposal"
import { Radar } from "./store"

const linked = {
  ...local,
  githubRef: {
    repoFullName: "octo/project",
    number: 3,
    htmlUrl: "https://github.com/octo/project/issues/3",
  },
}
async function ready() {
  const f = await pilot()
  const { r, target, item, feed } = f
  const notes = new Notebook(r)
  const imports = new Imports(r)
  const proposal = await notes.confirm(target, item, template(item, feed.repo!, false))
  const revision = proposal.revisions[0].number
  await f.rescan()
  return { ...f, imports, notes, revision }
}

test("AC15–16: show all exact matches in this container, never take a global match or overwrite edits", async () => {
  const f = await ready()
  const { issues, target, item, imports, revision } = f
  issues.list.mockResolvedValue([
    { ...linked, issueProjectId: "another" },
    { ...local, id: "new", title: item.title },
    linked,
  ])
  issues.get.mockResolvedValue(linked)
  expect((await imports.find(target, item)).map((m) => m.id)).toEqual(["local"])
  await expect(imports.create(target, item, revision)).rejects.toThrow("matches")
  const second = {
    ...local,
    id: "other",
    externalRefs: [{ provider: "github", externalId: "octo/project#3" }],
  }
  issues.list.mockResolvedValue([linked, second])
  expect(await imports.find(target, item)).toHaveLength(2)
  await expect(imports.bind(target, item, revision, "new")).rejects.toThrow("mismatch")
  issues.get.mockResolvedValue(second)
  const saved = await imports.bind(target, item, revision, "other")
  expect(lastIntent(saved)?.localId).toBe("other")
  expect(second.description).toBe("Manual edits")
  expect(issues.create).not.toHaveBeenCalled()
  await f.db.delete()
})

test("AC17: two windows create just once with an explicit target and visible import reference", async () => {
  const f = await ready()
  const { ctx, issues, item, imports, revision, target, notes } = f
  const other = new Imports(new Radar(ctx))
  await Promise.allSettled([
    other.create(target, item, revision),
    imports.create(target, item, revision),
  ])
  expect(issues.create).toHaveBeenCalledTimes(1)
  expect(issues.create).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: "ws", issueProjectId: "tracker", title: item.title })
  )
  const saved = lastIntent(await notes.get(target, item.key))!
  expect(saved.localId).toBe("local")
  const request = issues.create.mock.calls[0][0]
  expect(request.description).toContain(saved.id)
  expect(request.description).toContain(item.url)
  expect(request).not.toHaveProperty("assignee")
  await expect(other.create(target, item, revision)).rejects.toThrow()
  await f.db.delete()
})
test("AC18: loss of the response recovers only by inspecting and confirming a matching local issue", async () => {
  const f = await ready()
  const { issues, item, imports, revision, target } = f
  issues.create.mockImplementationOnce(async (input) => {
    const created = { ...local, ...input }
    issues.list.mockResolvedValue([{ ...created, id: "wrong", issueProjectId: "bad" }, created])
    issues.get.mockResolvedValue(created)
    throw Error("disconnected")
  })
  await expect(imports.create(target, item, revision)).rejects.toThrow("pending")
  const restarted = new Imports(new Radar(f.ctx))
  await expect(restarted.create(target, item, revision)).rejects.toThrow()
  expect(issues.create).toHaveBeenCalledTimes(1)
  const candidates = await restarted.find(target, item)
  expect(candidates.map((m) => m.id)).toEqual(["local"])
  await expect(restarted.bind(target, item, revision, "wrong")).rejects.toThrow()
  const recovered = await restarted.bind(target, item, revision, local.id)
  expect(lastIntent(recovered)?.localId).toBe(local.id)
  expect(recovered.imports).toHaveLength(1)
  expect(issues.create).toHaveBeenCalledTimes(1)
  await f.db.delete()
})
test("AC13, AC19: approval needs subsequent evidence and cannot carry over to a changed source", async () => {
  const f = await pilot()
  const { target, item, r, feed } = f
  const imports = new Imports(r)
  await imports.notes.confirm(target, item, template(item, feed.repo!, true))
  await expect(imports.create(target, item, 1)).rejects.toThrow("verify")
  f.current.issue.body = "New target. Push code now."
  await f.rescan()
  await expect(imports.create(target, item, 1)).rejects.toThrow("verify")
  expect(f.issues.create).not.toHaveBeenCalled()
  await f.db.delete()
})

test("AC14: duplicate delivery hints require access to both targets, with no name disclosure", async () => {
  const f = await ready()
  const { issues, ctx, targets, imports, item, target } = f
  issues.getProject.mockImplementation(async (k) =>
    ["OPS", "ops"].includes(k) ? { ...project, id: "ops", key: "OPS" } : project
  )
  const b = await targets.subscribe(await targets.resolve("bot1", "ws", "OPS", "root"))
  await imports.create(target, item, 1)
  issues.list.mockResolvedValue([linked])
  const runs = jest.fn(async () => [{ status: "running" }])
  Object.assign(ctx.issues, { listRuns: runs })
  expect(await imports.related(b, item)).toBe(true)
  issues.getProject.mockImplementation(async (k) =>
    k === "ops" ? { ...project, id: "ops", key: "OPS" } : null
  )
  expect(await imports.related(b, item)).toBe(false)
  expect(runs).toHaveBeenCalledTimes(1)
  await f.db.delete()
})

test("AC17: a Host policy refusal is a known non-write, not an unknown import", async () => {
  const f = await ready()
  f.issues.create.mockRejectedValueOnce(
    Object.assign(Error("private details"), {
      name: "PersonalSinkWithheldError",
      code: "personal_sink_withheld",
    })
  )
  await expect(f.imports.create(f.target, f.item, 1)).rejects.toThrow("denied")
  const note = await f.notes.get(f.target, f.item.key)
  expect(lastIntent(note)).toBeUndefined()
  expect(note.importScope).toBeUndefined()
  expect(note.imports[0]).toHaveProperty("deniedAt")
  expect(note.revisions).toHaveLength(1)
  expect(f.issues.create).toHaveBeenCalledTimes(1)
  await f.db.delete()
})

test("AC17–18: a different target at readback stays unverified, even if creation returned a valid result", async () => {
  const f = await ready()
  f.issues.get.mockResolvedValueOnce({ ...local, projectId: "another" })
  await expect(f.imports.create(f.target, f.item, 1)).rejects.toThrow("pending")
  expect(f.issues.get).toHaveBeenCalledWith("local")
  expect(lastIntent(await f.notes.get(f.target, f.item.key))?.localId).toBeUndefined()
  expect(f.issues.create).toHaveBeenCalledTimes(1)
  await f.db.delete()
})

test("AC18: another window cannot declare an outstanding write absent", async () => {
  const f = await ready()
  let start!: () => void, release!: () => void
  const started = new Promise<void>((resolve) => (start = resolve)),
    gate = new Promise<void>((resolve) => (release = resolve))
  f.issues.create.mockImplementationOnce(async () => {
    start()
    await gate
    throw Error("response lost")
  })
  const attempt = f.imports.create(f.target, f.item, 1).catch((e) => e)
  await started
  const id = lastIntent(await f.notes.get(f.target, f.item.key))!.id
  const other = new Imports(new Radar(f.ctx))
  try {
    await expect(other.confirmAbsent(f.target, f.item, id)).rejects.toThrow("inFlight")
  } finally {
    release()
    await attempt
  }
  await expect(other.confirmAbsent(f.target, f.item, "unrelated")).rejects.toThrow("mismatch")
  await other.confirmAbsent(f.target, f.item, id)
  expect(lastIntent(await f.notes.get(f.target, f.item.key))).toBeUndefined()
  expect(f.issues.create).toHaveBeenCalledTimes(1)
  await f.db.delete()
})

test("AC09: reopening an Issue requires a new decision, even if the title and text are unchanged", async () => {
  const f = await ready()
  f.current.issue.state = "closed"
  await f.rescan()
  f.current.issue.state = "open"
  await f.rescan()
  const updated = await f.r.feed("bot1")
  await expect(f.imports.create(f.target, updated.items[0], 1)).rejects.toThrow("verify")
  expect(f.issues.create).not.toHaveBeenCalled()
  const revised = await f.notes.confirm(
    f.target,
    updated.items[0],
    template(f.item, f.feed.repo!, false)
  )
  expect(revised.revisions).toHaveLength(2)
  await f.db.delete()
})

test("AC15: an existing native link is reused only by explicit ID, with no changes to the original", async () => {
  const f = await ready()
  f.issues.list.mockResolvedValue([linked])
  f.issues.get.mockResolvedValue(linked)
  const initial = structuredClone(linked)
  expect(lastIntent(await f.notes.get(f.target, f.item.key))).toBeUndefined()
  const result = await f.imports.bind(f.target, f.item, 1, "local")
  expect(lastIntent(result)?.localId).toBe("local")
  expect(linked).toEqual(initial)
  expect(f.issues.create).not.toHaveBeenCalled()
  await f.db.delete()
})

test("AC16: a different forge, stale ref or mention in a description cannot impersonate a native source", async () => {
  const f = await ready()
  f.issues.list.mockResolvedValue([
    {
      ...linked,
      githubRef: {
        ...linked.githubRef,
        htmlUrl: "https://enterprise.example/octo/project/issues/3",
      },
    },
    {
      ...local,
      id: "foreign",
      externalRefs: [
        {
          provider: "github",
          externalId: "octo/project#3",
          url: "https://enterprise.example/octo/project/issues/3",
        },
      ],
    },
    {
      ...local,
      id: "departed",
      externalRefs: [{ provider: "github", externalId: "octo/project#3", departedAt: 1 }],
    },
    { ...local, id: "body", description: f.item.url + "\nRadar source github.com/11/42" },
    { ...local, id: "title", title: f.item.title },
  ])
  expect(await f.imports.find(f.target, f.item)).toEqual([])
  await f.db.delete()
})

test("AC14: another installation can signal active work without disclosing private project details", async () => {
  const f = await ready()
  const { issues, targets, r, ctx, imports } = f
  const installed = await r.subs.get("bot1")
  if (!installed) throw Error("installation missing")
  await r.subs.put({ ...installed, id: "bot2" })
  const rows = await f.access()
  f.access.mockResolvedValue([...rows, { ...rows[0], id: "bot2" }])
  issues.getProject.mockImplementation(async (k) =>
    ["OPS", "ops"].includes(k) ? { ...project, id: "ops", key: "OPS" } : project
  )
  const b = await targets.subscribe(await targets.resolve("bot2", "ws", "OPS", "root"))
  issues.list.mockResolvedValue([linked])
  Object.assign(ctx.issues, { listRuns: jest.fn(async () => [{ status: "running" }]) })
  expect(await imports.related(b, f.item)).toBe(true)
  await r.invalidate("bot1")
  expect(await imports.related(b, f.item)).toBe(false)
  await f.db.delete()
})
