import "fake-indexeddb/auto"
import { makePersistTools } from "./persist"
import { TABLES } from "../db/tables"
import { pipelineStore } from "../db/fake-dexie.test-helpers"
import type { PluginDexieAPI } from "@cognia/plugin-sdk"
function fakeDexie() {
  const tables: Record<string, Record<string, jest.Mock>> = {
    [TABLES.research]: { put: jest.fn(async () => undefined) },
    [TABLES.drafts]: { put: jest.fn(async () => undefined) },
  }
  const dexie: PluginDexieAPI = {
    table: jest.fn((name: string) => tables[name]) as unknown as PluginDexieAPI["table"],
    rawDb: jest.fn(),
  }
  return { dexie, tables }
}

describe("makePersistTools", () => {
  it("builds the two plugin-namespaced persistence tools", () => {
    const tools = makePersistTools(fakeDexie().dexie)
    expect(tools.map((t) => t.name)).toEqual(["zhihu_save_research", "zhihu_save_draft"])
    for (const t of tools) {
      // pluginId is host-assigned from the activated context — the plugin must
      // NOT set it on the registration.
      expect(t).not.toHaveProperty("pluginId")
      expect(t.definition.name).toBe(t.name)
      // Metadata mirrors the manifest `tools[]` rows in plugin.json.
      expect(t.definition.category).toBe("zhihu")
      expect(t.definition.access).toBe("write")
      expect(t.definition.parametersSchema).toHaveProperty("type", "object")
    }
  })

  it("zhihu_save_research writes a research row and returns its id", async () => {
    const { dexie, tables } = fakeDexie()
    const [saveResearch] = makePersistTools(dexie)
    const res = (await saveResearch.execute(
      { kind: "data", content: "GDP 5%", sourceUrl: "http://x" },
      {} as never
    )) as { ok: boolean; id: string }
    expect(res.ok).toBe(true)
    expect(res.id).toMatch(/^research_/)
    expect(tables[TABLES.research].put).toHaveBeenCalledTimes(1)
    const row = tables[TABLES.research].put.mock.calls[0][0]
    expect(row).toMatchObject({ kind: "data", content: "GDP 5%", sourceUrl: "http://x" })
  })

  it("zhihu_save_draft writes a draft row (default status draft) and returns id", async () => {
    const { dexie, tables } = fakeDexie()
    const [, saveDraft] = makePersistTools(dexie)
    const res = (await saveDraft.execute(
      { title: "T", markdownBody: "# body", images: ["a.png", 5] },
      {} as never
    )) as { ok: boolean; id: string; status: string }
    expect(res).toMatchObject({ ok: true, status: "draft" })
    expect(res.id).toMatch(/^draft_/)
    const row = tables[TABLES.drafts].put.mock.calls[0][0]
    expect(row).toMatchObject({ title: "T", markdownBody: "# body" })
    expect(row.images).toEqual(["a.png", "5"])
  })

  it("coerces missing/odd args without throwing", async () => {
    const { dexie, tables } = fakeDexie()
    const [saveResearch] = makePersistTools(dexie)
    await saveResearch.execute({ topicId: 42 }, {} as never)
    const row = tables[TABLES.research].put.mock.calls[0][0]
    expect(row.kind).toBe("note")
    expect(row.content).toBe("")
    expect(row.topicId).toBe("42")
  })

  it("zhihu_save_draft defaults images to [] when the arg is absent", async () => {
    const { dexie, tables } = fakeDexie()
    const [, saveDraft] = makePersistTools(dexie)
    await saveDraft.execute({ title: "T", markdownBody: "b" }, {} as never)
    const row = tables[TABLES.drafts].put.mock.calls[0][0]
    expect(row.images).toEqual([])
  })
})

it("uses the actual Writer session to associate same-title topics without asking the model for IDs", async () => {
  const { db, dexie } = pipelineStore()
  try {
    await db.table("topics").bulkPut(
      ["a", "b"].map((id) => ({
        id,
        title: "Same",
        sessionId: `writer-${id}`,
        status: "selected",
        createdAt: 1,
      }))
    )
    const [, saveDraft] = makePersistTools(dexie)
    for (const id of ["b", "a"]) {
      const saved = (await saveDraft.execute({ title: "Same", markdownBody: "body" }, {
        sessionId: `writer-${id}`,
      } as never)) as { id: string }
      expect(await db.table("drafts").get(saved.id)).toMatchObject({ topicId: id })
    }
    await expect(
      saveDraft.execute({ title: "Same", markdownBody: "body", topicId: "b" }, {
        sessionId: "writer-a",
      } as never)
    ).rejects.toThrow(/topicId/)
    expect(await db.table("drafts").count()).toBe(2)
  } finally {
    await db.delete()
  }
})
