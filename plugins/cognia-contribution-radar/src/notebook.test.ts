import { pilot, project } from "./fixtures.test-helper"
import { Notebook, needsReview } from "./notebook"
import { template } from "./proposal"

test("AC14, AC19: independent decisions, stable snapshots, local edits and a new reviewed revision", async () => {
  const f = await pilot()
  const { r, target: a, item, feed } = f
  const notes = new Notebook(r)
  f.issues.getProject.mockImplementation(async (k) =>
    ["OPS", "ops"].includes(k) ? { ...project, id: "ops", key: "OPS" } : project
  )
  const b = await f.targets.subscribe(await f.targets.resolve("bot1", "ws", "OPS", "root"))
  const ignored = await notes.ignore(a, item, true)
  expect(ignored.ignored).toBe(true)
  expect((await notes.get(b, item.key)).ignored).toBe(false)
  const original = template(item, feed.repo!, false)
  const reviewed = await notes.confirm(b, item, original)
  expect(reviewed.revisions).toHaveLength(1)
  const draft = { ...original, acceptance: "Local acceptance" }
  await notes.save(b, item, draft)
  f.current.issue.updated_at = "2026-12-09T00:00:00Z"
  await f.rescan()
  const updated = await r.feed("bot1")
  expect(needsReview(reviewed, updated.items[0], updated.repo!, b)).toBe(false)
  f.current.issue.body = "The new request"
  f.current.issue.updated_at = "2026-12-10T00:00:00Z"
  await f.rescan()
  const next = await r.feed("bot1")
  const record = await notes.get(b, item.key)
  expect(record.draft).toEqual(draft)
  expect(needsReview(record, next.items[0], next.repo!, b)).toBe(true)
  await expect(notes.confirm(b, item, original)).rejects.toThrow("changed")
  const revised = await notes.confirm(b, next.items[0], draft)
  expect(revised.revisions.map((v) => v.draft)).toEqual([original, draft])
  expect(revised.revisions[0].item.body).toBe(item.body)
  expect((await notes.get(a, item.key)).ignored).toBe(true)
  await f.db.delete()
})

test("AC03, AC19: the revision records its chosen root and intended author, without authorizing publication", async () => {
  const f = await pilot()
  const notes = new Notebook(f.r)
  const chosen = await f.targets.subscribe({ ...f.target, expectedLogin: "contributor" })
  const saved = await notes.confirm(chosen, f.item, template(f.item, f.feed.repo!, false))
  expect(saved.revisions[0]).toMatchObject({
    rootId: "root",
    rootPath: "/tmp/example",
    expectedLogin: "contributor",
  })
  await f.rescan()
  expect(needsReview(saved, f.item, f.feed.repo!, chosen)).toBe(false)
  expect(needsReview(saved, f.item, f.feed.repo!, { ...chosen, rootPath: "/other" })).toBe(true)
  expect(needsReview(saved, f.item, f.feed.repo!, f.target)).toBe(true)
  await f.db.delete()
})
