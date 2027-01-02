/**
 * Contract test for the reference shared-memory adapter. Exercises the full
 * `PluginSharedMemoryAdapterDef` surface the orchestrator drives (write /
 * read / listChanges / delete / clear), plus the team scoping the mirror
 * relies on — two teams selecting the same adapter must never see each
 * other's entries.
 */

import {
  createDemoSharedMemoryAdapter,
  DEMO_SHARED_MEMORY_ADAPTER_ID,
  demoSharedMemoryAdapter as manifestAdapter,
} from "./demo-adapter"
import type { PluginSharedMemoryAdapterDef } from "@cognia/plugin-sdk"
import type { SharedMemoryEntry } from "@cognia/plugin-sdk"
const TEAM = "team-1"
const OTHER = "team-2"

function entry(key: string, version: number, value: unknown = `v-${key}`): SharedMemoryEntry {
  return {
    key,
    value,
    writtenBy: "teammate-1",
    writerName: "Coder",
    writtenAt: new Date("2026-01-01T00:00:00Z"),
    version,
  }
}

describe("demoSharedMemoryAdapter", () => {
  // A fresh adapter (and store) per test — the factory owns the state, so no
  // test needs a reset hook on the production module.
  let demoSharedMemoryAdapter: PluginSharedMemoryAdapterDef
  beforeEach(() => {
    demoSharedMemoryAdapter = createDemoSharedMemoryAdapter()
  })

  it("contributes one manifest instance and gives each factory call its own store", async () => {
    expect(manifestAdapter.id).toBe(DEMO_SHARED_MEMORY_ADAPTER_ID)
    const other = createDemoSharedMemoryAdapter()
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 1))
    expect(await other.read(TEAM, "plan")).toBeUndefined()
  })

  it("labels itself as an example", () => {
    expect(demoSharedMemoryAdapter.name).toContain("(example)")
  })

  it("declares the identity the manifest contributes", () => {
    expect(demoSharedMemoryAdapter.id).toBe("cognia-agent-team-examples:in-memory")
    expect(demoSharedMemoryAdapter.name).toBeTruthy()
  })

  it("round-trips a written entry", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 1))
    expect(await demoSharedMemoryAdapter.read(TEAM, "plan")).toMatchObject({
      key: "plan",
      value: "v-plan",
      version: 1,
    })
  })

  it("returns undefined for an unknown key and an unknown team", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 1))
    expect(await demoSharedMemoryAdapter.read(TEAM, "missing")).toBeUndefined()
    expect(await demoSharedMemoryAdapter.read("no-such-team", "plan")).toBeUndefined()
  })

  it("overwrites in place on a repeated key", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 1, "first"))
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 2, "second"))
    expect(await demoSharedMemoryAdapter.read(TEAM, "plan")).toMatchObject({
      value: "second",
      version: 2,
    })
    const { entries } = await demoSharedMemoryAdapter.listChanges(TEAM)
    expect(entries).toHaveLength(1)
  })

  it("scopes entries per team", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("plan", 1, "mine"))
    await demoSharedMemoryAdapter.write(OTHER, entry("plan", 1, "theirs"))
    expect(await demoSharedMemoryAdapter.read(TEAM, "plan")).toMatchObject({ value: "mine" })
    expect(await demoSharedMemoryAdapter.read(OTHER, "plan")).toMatchObject({ value: "theirs" })
  })

  it("lists every entry and reports the number of team changes independently of per-key versions", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    await demoSharedMemoryAdapter.write(TEAM, entry("b", 4))
    const { entries, cursor } = await demoSharedMemoryAdapter.listChanges(TEAM)
    expect(entries.map((e) => e.key).sort()).toEqual(["a", "b"])
    expect(cursor).toBe(2)
  })

  it("filters to entries newer than the cursor on an incremental pull", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    const first = await demoSharedMemoryAdapter.listChanges(TEAM)
    expect(first.cursor).toBe(1)
    await demoSharedMemoryAdapter.write(TEAM, entry("b", 4))
    const { entries, cursor } = await demoSharedMemoryAdapter.listChanges(TEAM, first.cursor)
    expect(entries.map((e) => e.key)).toEqual(["b"])
    expect(cursor).toBe(2)
  })

  it("returns the live snapshot when restoring a cursor ahead of a volatile store", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    const { entries, cursor } = await demoSharedMemoryAdapter.listChanges(TEAM, 7)
    expect(entries).toEqual([entry("a", 1)])
    expect(cursor).toBe(7)
    expect(await demoSharedMemoryAdapter.listChanges(TEAM, 7)).toEqual({ entries: [], cursor: 7 })
  })

  it("returns an empty change set for a team that never wrote", async () => {
    const { entries, cursor } = await demoSharedMemoryAdapter.listChanges("fresh-team")
    expect(entries).toEqual([])
    expect(cursor).toBe(0)
  })

  it("deletes one key without touching its siblings", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    await demoSharedMemoryAdapter.write(TEAM, entry("b", 2))
    await demoSharedMemoryAdapter.delete(TEAM, "a")
    expect(await demoSharedMemoryAdapter.read(TEAM, "a")).toBeUndefined()
    expect(await demoSharedMemoryAdapter.read(TEAM, "b")).toBeDefined()
  })

  it("clears one team and leaves the others intact", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    await demoSharedMemoryAdapter.write(OTHER, entry("a", 1))
    await demoSharedMemoryAdapter.clear?.(TEAM)
    expect(await demoSharedMemoryAdapter.read(TEAM, "a")).toBeUndefined()
    expect(await demoSharedMemoryAdapter.read(OTHER, "a")).toBeDefined()
  })

  it("starts every new adapter with an empty store", async () => {
    await demoSharedMemoryAdapter.write(TEAM, entry("a", 1))
    await demoSharedMemoryAdapter.write(OTHER, entry("a", 1))
    const fresh = createDemoSharedMemoryAdapter()
    expect(await fresh.read(TEAM, "a")).toBeUndefined()
    expect(await fresh.read(OTHER, "a")).toBeUndefined()
    expect((await fresh.listChanges(TEAM)).entries).toEqual([])
  })
})

describe("team sequence cursors", () => {
  it("returns different keys at the same version, overwrites and recreation after delete", async () => {
    const adapter = createDemoSharedMemoryAdapter()
    await adapter.write(TEAM, entry("A", 1))
    const first = await adapter.listChanges(TEAM)
    await adapter.write(TEAM, entry("B", 1))
    const next = await adapter.listChanges(TEAM, first.cursor)
    expect(next.entries.map((e) => e.key)).toEqual(["B"])
    expect(next.cursor).toBeGreaterThan(first.cursor)
    await adapter.write(TEAM, entry("B", 1, "replacement"))
    const overwrite = await adapter.listChanges(TEAM, next.cursor)
    expect(overwrite.entries).toMatchObject([{ key: "B", version: 1, value: "replacement" }])
    await adapter.delete(TEAM, "B")
    const deletion = await adapter.listChanges(TEAM, overwrite.cursor)
    expect(deletion.entries).toEqual([])
    expect(deletion.cursor).toBeGreaterThan(overwrite.cursor)
    await adapter.write(TEAM, entry("B", 1))
    const reborn = await adapter.listChanges(TEAM, deletion.cursor)
    expect(reborn.entries.map((e) => e.key)).toEqual(["B"])
    await adapter.clear?.(TEAM)
    await adapter.write(TEAM, entry("C", 1))
    expect((await adapter.listChanges(TEAM, reborn.cursor)).entries.map((e) => e.key)).toEqual([
      "C",
    ])
  })
  it.each([1, 2])(
    "returns the new snapshot after %d writes before the first pull following a reload",
    async (count) => {
      const previous = createDemoSharedMemoryAdapter()
      await previous.write(TEAM, entry("old", 1))
      const restored = await previous.listChanges(TEAM)
      const adapter = createDemoSharedMemoryAdapter()
      const expected = Array.from({ length: count }, (_, i) => entry("new" + i, 1))
      for (const row of expected) await adapter.write(TEAM, row)
      const change = await adapter.listChanges(TEAM, restored.cursor)
      expect(change.entries).toEqual(expected)
      expect((await adapter.listChanges(TEAM, change.cursor)).entries).toEqual([])
    }
  )

  it("rebases after an earlier process's saved cursor and returns later writes", async () => {
    const adapter = createDemoSharedMemoryAdapter()
    const restored = await adapter.listChanges(TEAM, 300)
    await adapter.write(TEAM, entry("A", 1))
    const next = await adapter.listChanges(TEAM, restored.cursor)
    expect(next.cursor).toBeGreaterThan(300)
    expect(next.entries.map((e) => e.key)).toEqual(["A"])
    expect(await adapter.listChanges(TEAM, next.cursor)).toEqual({
      entries: [],
      cursor: next.cursor,
    })
  })
})
