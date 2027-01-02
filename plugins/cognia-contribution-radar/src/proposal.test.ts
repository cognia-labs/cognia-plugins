import { refresh } from "./bot"
import { fixture } from "./fixtures.test-helper"
import { Radar } from "./store"
import { assess, draftWithModel, material, rank, template } from "./proposal"

async function sample() {
  const f = fixture(),
    r = new Radar(f.ctx)
  await refresh(r, f.run())
  const feed = await r.feed("bot1")
  await f.db.delete()
  return { ctx: f.ctx, feed, item: feed.items[0] }
}
test("AC09–11: uncertainty gates recommendations even for a high-value issue", async () => {
  const { feed, item } = await sample()
  expect(assess(item, feed).state).toBe("recommended")
  expect(assess({ ...item, state: "closed" }, feed).state).toBe("excluded")
  expect(assess({ ...item, assignees: [{ id: "77", login: "other" }] }, feed).state).toBe(
    "excluded"
  )
  expect(assess({ ...item, evidence: { ...item.evidence, competing: [3] } }, feed).state).toBe(
    "excluded"
  )
  for (const patch of [
    { claims: [4] },
    { mentions: [12] },
    { uncertain: true },
    { complete: false },
  ]) {
    expect(assess({ ...item, evidence: { ...item.evidence, ...patch } }, feed).state).toBe("verify")
  }
  expect(assess(item, { ...feed, error: "offline" }).state).toBe("verify")
  expect(assess(item, { ...feed, checkedAt: 1 }).state).toBe("verify")
  expect(assess({ ...item, evidence: { ...item.evidence, own: [8] } }, feed).reasons).toContain(
    "own"
  )
  const weaker = { ...item, labels: [], key: "weaker" }
  expect([weaker, item].sort(rank)[0]).toEqual(item)
  expect(template(item, feed.repo!, false)).toEqual(template(item, feed.repo!, false))
  expect(template(item, feed.repo!, true).goal).toContain(item.title)
  expect(material(item, feed.repo!)).toEqual(
    material({ ...item, updated: "later", evidence: { ...item.evidence, claims: [1] } }, feed.repo!)
  )
  expect(material(item, feed.repo!)).not.toEqual(
    material({ ...item, labels: ["documentation"] }, feed.repo!)
  )
  expect(material(item, feed.repo!)).not.toEqual(
    material({ ...item, body: "new scope" }, feed.repo!)
  )
})
test("AC12–13: model is opt-in, rejected requests do not resend, suggestions have no authority", async () => {
  const { ctx, item, feed } = await sample()
  const t = template(item, feed.repo!, false)
  const chat = ctx.ai.chat as jest.Mock
  expect(await draftWithModel(ctx, item, t, false)).toEqual({ draft: t, status: "declined" })
  expect(chat).not.toHaveBeenCalled()
  chat.mockImplementationOnce(async function* () {
    throw Error("PII blocked")
  })
  expect(await draftWithModel(ctx, item, t, true)).toEqual({ draft: t, status: "unavailable" })
  expect(chat).toHaveBeenCalledTimes(1)
  chat.mockImplementationOnce(async function* () {
    yield {
      content: JSON.stringify({
        ...t,
        goal: "Improve export",
        publish: true,
        projectId: "malicious",
      }),
    }
  })
  expect((await draftWithModel(ctx, { ...item, body: "push --force" }, t, true)).draft).toEqual({
    ...t,
    goal: "Improve export",
  })
  expect(ctx.issues.create).not.toHaveBeenCalled()
})
