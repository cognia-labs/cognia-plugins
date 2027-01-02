import { createTemplateStore, KEY_PREFIX } from "./template-store"

function makeStorage(seed: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(seed))
  return {
    map,
    storage: {
      get: async <T>(key: string) => map.get(key) as T | undefined,
      set: async (key: string, value: unknown) => {
        map.set(key, value)
      },
      remove: async (key: string) => {
        map.delete(key)
      },
      has: async (key: string) => map.has(key),
      keys: async () => Array.from(map.keys()),
    },
  }
}

function cappedStorage(seed: Record<string, unknown> = {}) {
  const { map, storage } = makeStorage(seed)
  const size = (entries = map) =>
    [...entries].reduce(
      (bytes, [key, value]) => bytes + key.length + JSON.stringify(value).length,
      0
    )
  let limit = Infinity
  return {
    storage: {
      ...storage,
      async set(key: string, value: unknown) {
        if (size(new Map(map).set(key, value)) > limit)
          throw new Error("Plugin storage limit exceeded")
        await storage.set(key, value)
      },
    },
    freeze: () => {
      limit = size()
    },
    size,
  }
}

describe("template store", () => {
  it("preserves the previous undo when another window cannot commit a replacement", async () => {
    const { storage, freeze } = cappedStorage()
    const first = createTemplateStore(storage)
    const second = createTemplateStore({ ...storage })
    await first.save("daily", "one")
    await first.save("daily", "two", true)
    freeze()
    await expect(second.save("daily", "oversize".repeat(500), true)).rejects.toThrow("limit")
    expect(await first.read("daily")).toBe("two")
    expect(await first.undo("daily")).toBe(true)
    expect(await first.read("daily")).toBe("one")
  })

  it("frees space at quota and restores the deleted body without extra capacity", async () => {
    const body = "verbatim".repeat(500)
    const { storage, freeze, size } = cappedStorage({ "template:daily": body })
    const store = createTemplateStore(storage)
    const initial = size()
    freeze()
    expect(await store.remove("daily")).toBe(true)
    expect(size()).toBeLessThan(initial)
    expect(await store.undo("daily")).toBe(true)
    expect(await store.read("daily")).toBe(body)
    expect(size()).toBe(initial)
  })

  it("keeps deletion recovery available after a failed undo and releases it after a retry", async () => {
    const { storage, map } = makeStorage({ "template:a": "first", "template:b": "second" })
    const store = createTemplateStore(storage)
    await store.remove("a")
    await store.remove("b")
    const set = storage.set
    const write = jest.spyOn(storage, "set").mockImplementation(async (key, value) => {
      if (key === "template:a") throw new Error("Plugin storage limit exceeded")
      return set(key, value)
    })
    await expect(store.undo("a")).rejects.toThrow("limit")
    expect(map.has("template:a")).toBe(false)
    write.mockRestore()
    expect(await store.undo("a")).toBe(true)
    expect(await store.undo("b")).toBe(true)
    expect(Object.fromEntries(map)).toEqual({ "template:a": "first", "template:b": "second" })
  })

  it("reports an irreversible removal if even a receipt cannot fit", async () => {
    const { storage, freeze, size } = cappedStorage({ "template:x": "y" })
    const store = createTemplateStore(storage)
    freeze()
    expect(await store.remove("x")).toBe("removedWithoutUndo")
    expect(await store.undo("x")).toBe(false)
    expect(size()).toBe(0)
  })

  it("commits concurrent creates from independent storage clients only once", async () => {
    const { storage, map } = makeStorage()
    const a = createTemplateStore(storage)
    const b = createTemplateStore({ ...storage })
    const results = await Promise.all([a.save("day", "first"), b.save("day", "second")])
    expect(results.sort()).toEqual(["created", "exists"])
    expect(map.get("template:day")).toBe("first")
  })

  it("binds undo to the exact write when another window recreates identical text", async () => {
    const { storage, map } = makeStorage({ "template:day": "old" })
    const first = createTemplateStore(storage)
    const second = createTemplateStore({ ...storage })
    await first.save("day", "shared", true)
    await second.remove("day")
    await second.save("day", "shared")
    expect(await first.undo("day")).toBe(false)
    expect(map.get("template:day")).toBe("shared")
  })

  it("does not undo a later deletion by a different window or invalidate other names", async () => {
    const { storage, map } = makeStorage({ "template:day": "old", "template:month": "notes" })
    const first = createTemplateStore(storage)
    const second = createTemplateStore({ ...storage })
    await first.remove("day")
    await first.save("month", "new notes", true)
    await second.save("day", "other")
    await second.remove("day")
    expect(await first.undo("day")).toBe(false)
    expect(map.has("template:day")).toBe(false)
    expect(await first.undo("month")).toBe(true)
    expect(map.get("template:month")).toBe("notes")
    expect(await second.undo("day")).toBe(true)
    expect(map.get("template:day")).toBe("other")
  })

  it("shares undo only within the current storage session and keeps deleted text off disk", async () => {
    const { storage, map } = makeStorage({ "template:day": "old" })
    const other = makeStorage()
    await createTemplateStore(storage).save("day", "new", true)
    await expect(createTemplateStore(storage).undo("day")).resolves.toBe(true)
    expect(map.get("template:day")).toBe("old")
    await createTemplateStore(storage).remove("day")
    expect([...map.keys()]).toEqual(["recent-template-edits"])
    const edits = map.get("recent-template-edits") as Record<string, unknown>
    expect(Object.keys(edits)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)])
    expect(Object.values(edits)).toEqual([
      { id: expect.stringMatching(/^[a-f0-9-]{36}$/), expires: expect.any(Number) },
    ])
    expect(JSON.stringify(edits)).not.toMatch(/day|old|new/)
    await expect(createTemplateStore(other.storage).undo("day")).resolves.toBe(false)
    await expect(createTemplateStore(storage).undo("day")).resolves.toBe(true)
    expect(map.get("template:day")).toBe("old")
  })

  it("lists and reads only template keys, sorted by name", async () => {
    const { storage } = makeStorage({
      "template:zebra": "z",
      unrelated: "nope",
      "template:alpha": "a",
    })
    const store = createTemplateStore(storage)
    await expect(store.list()).resolves.toEqual(["alpha", "zebra"])
    await expect(store.readAll()).resolves.toEqual([
      { name: "alpha", body: "a" },
      { name: "zebra", body: "z" },
    ])
  })

  it("stores and returns multi-line bodies verbatim", async () => {
    const { storage, map } = makeStorage()
    const store = createTemplateStore(storage)
    const body = "Line one\n\n  indented line two\n"
    await store.save("review", body)
    expect(map.get(`${KEY_PREFIX}review`)).toBe(body)
    await expect(store.read("review")).resolves.toBe(body)
  })

  it("treats a non-string stored value as missing", async () => {
    const { storage } = makeStorage({ "template:weird": 42 })
    await expect(createTemplateStore(storage).read("weird")).resolves.toBeUndefined()
  })

  it("never substitutes empty text for an unreadable listed template", async () => {
    const { storage } = makeStorage({ "template:daily": "body" })
    jest.spyOn(storage, "get").mockResolvedValueOnce(undefined)
    await expect(createTemplateStore(storage).readAll()).rejects.toThrow()
  })

  it("never overwrites a listed entry whose value is unavailable", async () => {
    const { storage, map } = makeStorage({ "template:daily": "old" })
    const store = createTemplateStore(storage)
    jest.spyOn(storage, "get").mockResolvedValueOnce(undefined)
    expect(await store.save("daily", "new")).toBe("exists")
    expect(map.get("template:daily")).toBe("old")
    jest.restoreAllMocks()
    expect(await store.remove("daily")).toBe(true)
    map.set("template:daily", "external")
    jest.spyOn(storage, "get").mockResolvedValueOnce(undefined)
    expect(await store.undo("daily")).toBe(false)
    expect(map.get("template:daily")).toBe("external")
  })

  it("serializes duplicate creates, never undoes over newer data and expires old recovery", async () => {
    const { storage, map } = makeStorage()
    const store = createTemplateStore(storage)
    expect(await Promise.all([store.save("x", "one"), store.save("x", "two")])).toEqual([
      "created",
      "exists",
    ])
    expect(await store.read("x")).toBe("one")
    await store.save("x", "two", true)
    map.set("template:x", "external")
    expect(await store.undo("x")).toBe(false)
    expect(await store.read("x")).toBe("external")
    await store.remove("x")
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 301000)
    try {
      expect(await store.undo("x")).toBe(false)
      expect(await store.read("x")).toBeUndefined()
    } finally {
      clock.mockRestore()
    }
  })

  it("reports whether a removal found anything", async () => {
    const { storage, map } = makeStorage({ "template:a": "x" })
    const store = createTemplateStore(storage)
    await expect(store.remove("missing")).resolves.toBe(false)
    await expect(store.remove("a")).resolves.toBe(true)
    expect(map.has("template:a")).toBe(false)
  })

  it("notifies subscribers after every save and effective removal", async () => {
    const { storage } = makeStorage()
    const store = createTemplateStore(storage)
    const listener = jest.fn()
    const unsubscribe = store.subscribe(listener)
    await store.save("a", "x")
    await store.remove("missing")
    await store.remove("a")
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    await store.save("b", "y")
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
