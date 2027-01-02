import type { PluginAgentConfigAPI } from "@cognia/plugin-sdk"

import { textFingerprint } from "../engine/hash"
import type { AuditRun, Hunk } from "../model"
import { applySelected, planApply } from "./apply"

function hunk(
  findingId: string,
  surfaceKey: string,
  startLine: number,
  before: string[],
  after: string[]
): Hunk {
  return {
    findingId,
    surfaceKey,
    startLine,
    endLine: startLine + before.length - 1,
    before,
    after,
    proposedOnly: false,
  }
}

const run: AuditRun = {
  id: "r",
  workspaceId: "w",
  startedAt: 0,
  finishedAt: 0,
  targetModel: "m",
  surfaces: [
    {
      surface: { key: "a", name: "A.md" } as AuditRun["surfaces"][number]["surface"],
      textHash: "",
      lineCount: 3,
    },
    {
      surface: { key: "b", name: "B.md" } as AuditRun["surfaces"][number]["surface"],
      textHash: textFingerprint("keep"),
      lineCount: 1,
    },
  ],
  findings: [
    {
      id: "mv",
      group: "dated-text",
      pattern: "p",
      location: { surfaceKey: "a", startLine: 2, endLine: 2 },
      evidence: "",
      reason: "",
      confidence: "high",
      action: "move",
      moveTo: "b",
      sources: ["judge"],
    },
    {
      id: "rw",
      group: "dated-text",
      pattern: "p",
      location: { surfaceKey: "a", startLine: 1, endLine: 1 },
      evidence: "",
      reason: "",
      confidence: "high",
      action: "rewrite",
      sources: ["judge"],
    },
  ],
  hunks: [
    hunk("rw", "a", 1, ["one"], ["ONE"]),
    hunk("mv", "a", 2, ["two"], []),
    { ...hunk("mv", "b", 2, [], ["", "two"]), endLine: 1 },
  ],
  failedSources: [],
  notes: [],
}

function config(
  texts: Record<string, string>,
  applyEdit: jest.Mock = jest.fn(async (edit: { key: string; text: string }) => {
    texts[edit.key] = edit.text
    return { key: edit.key, version: "v2" }
  })
) {
  return {
    readSurface: jest.fn(async (key: string) =>
      key in texts ? { key, text: texts[key]!, version: "v1" } : null
    ),
    applyEdit,
  } as unknown as PluginAgentConfigAPI & { applyEdit: typeof applyEdit }
}

const deps = (agentConfig: PluginAgentConfigAPI) => ({
  agentConfig,
  now: () => 5,
  newId: () => "change",
  summarize: (name: string, count: number) => `apply ${count} to ${name}`,
  record: jest.fn(async () => {}),
})

describe("planApply", () => {
  it("groups the selected hunks by surface, move destinations first", () => {
    expect(
      planApply(run, new Set(["mv", "rw"])).map((group) => [group.surfaceKey, group.hunks.length])
    ).toEqual([
      ["b", 1],
      ["a", 2],
    ])
    expect(planApply(run, new Set(["rw"])).map((group) => group.surfaceKey)).toEqual(["a"])
  })
})

describe("applySelected", () => {
  it("writes each surface once, with its version and summary, and records the change", async () => {
    const agentConfig = config({ a: "one\ntwo\nthree", b: "keep" })
    const d = deps(agentConfig)
    const results = await applySelected(d, run, new Set(["mv", "rw"]))
    expect(results).toEqual([
      { surfaceKey: "b", status: "applied", hunks: 1, resultKey: "b" },
      { surfaceKey: "a", status: "applied", hunks: 2, resultKey: "a" },
    ])
    expect(agentConfig.applyEdit).toHaveBeenNthCalledWith(1, {
      key: "b",
      text: "keep\n\ntwo",
      version: "v1",
      workspaceId: "w",
      summary: "apply 1 to B.md",
      expectedText: "keep",
      requireInPlace: true,
    })
    expect(agentConfig.applyEdit).toHaveBeenNthCalledWith(2, {
      key: "a",
      text: "ONE\nthree",
      version: "v1",
      workspaceId: "w",
      summary: "apply 2 to A.md",
      expectedText: "one\ntwo\nthree",
      requireInPlace: true,
      requiredCopies: [{ key: "b", text: "keep\n\ntwo" }],
    })
    expect(d.record).toHaveBeenCalledWith(
      expect.objectContaining({ surfaceKey: "a", findingIds: ["rw", "mv"], hunks: 2, at: 5 })
    )
  })

  it("reports stale, declined, gone and failed surfaces without stopping", async () => {
    const declined = Object.assign(new Error("no"), { code: "agent_config_consent_denied" })
    const results = await applySelected(
      deps(
        config(
          { a: "changed\ntwo" },
          jest.fn(async () => {
            throw declined
          })
        )
      ),
      run,
      new Set(["mv", "rw"])
    )
    expect(results.map((result) => result.status)).toEqual(["gone", "stale"])
    const declinedResults = await applySelected(
      deps(
        config(
          { a: "one\ntwo", b: "" },
          jest.fn(async () => {
            throw declined
          })
        )
      ),
      run,
      new Set(["rw"])
    )
    expect(declinedResults[0]!.status).toBe("declined")
    const versionStale = Object.assign(new Error("stale"), { code: "agent_config_stale" })
    expect(
      (
        await applySelected(
          deps(
            config(
              { a: "one" },
              jest.fn(async () => {
                throw versionStale
              })
            )
          ),
          run,
          new Set(["rw"])
        )
      )[0]!.status
    ).toBe("stale")
    const failed = await applySelected(
      deps(
        config(
          { a: "one" },
          jest.fn(async () => {
            throw new Error("disk")
          })
        )
      ),
      run,
      new Set(["rw"])
    )
    expect(failed[0]).toMatchObject({ status: "failed", error: "disk" })
  })
})

describe("reviewed changes", () => {
  it.each(["declined", "failed", "gone", "stale"])(
    "retains the source when a move destination is %s",
    async (reason) => {
      const texts: Record<string, string> = { a: "one\ntwo\nthree", b: "keep" }
      if (reason === "gone") delete texts.b
      const write = jest.fn(async ({ key, text }: { key: string; text: string }) => {
        if (key === "b")
          throw Object.assign(new Error("destination"), {
            code: { declined: "agent_config_consent_denied", stale: "agent_config_stale" }[reason],
          })
        texts[key] = text
        return { key, version: "v2" }
      })
      const results = await applySelected(deps(config(texts, write)), run, new Set(["mv"]))
      expect(texts.a).toBe("one\ntwo\nthree")
      expect(results.map((result) => result.status)).toEqual([reason, "blocked"])
    }
  )

  it.each([true, false])(
    "copies both sides before removing either side of a cycle, refused=%s",
    async (refused) => {
      const texts: Record<string, string> = { a: "one\ntwo\nthree", b: "keep" }
      const cycle = {
        ...run,
        surfaces: run.surfaces.map((s) => ({
          ...s,
          textHash: textFingerprint(texts[s.surface.key]!),
        })),
        findings: [
          ...run.findings,
          {
            ...run.findings[0]!,
            id: "back",
            moveTo: "a",
            location: { surfaceKey: "b", startLine: 1, endLine: 1 },
          },
        ],
        hunks: [
          ...run.hunks,
          hunk("back", "b", 1, ["keep"], []),
          hunk("back", "a", 4, [], ["", "keep"]),
        ],
      }
      const write = jest.fn(async ({ key, text }: { key: string; text: string }) => {
        if (refused && key === "a")
          throw Object.assign(new Error("no"), { code: "agent_config_consent_denied" })
        texts[key] = text
        expect(Object.values(texts).join("\n")).toContain("two")
        expect(Object.values(texts).join("\n")).toContain("keep")
        return { key, version: "v2" }
      })
      await applySelected(deps(config(texts, write)), cycle, new Set(["mv", "back"]))
      expect(texts.b).toContain("two")
      if (refused) expect(texts.b).toContain("keep")
      else {
        expect(texts.a).toBe("one\nthree\n\nkeep")
        expect(texts.b).not.toContain("keep")
      }
    }
  )

  it("keeps both copies when only the source is refused, naming the dependency for both approvals", async () => {
    const texts: Record<string, string> = { a: "one\ntwo\nthree", b: "keep" }
    const write = jest.fn(async ({ key, text }: { key: string; text: string }) => {
      if (key === "a")
        throw Object.assign(new Error("refused"), { code: "agent_config_consent_denied" })
      texts[key] = text
      return { key, version: "v2" }
    })
    const summarize = jest.fn(() => "move")
    const result = await applySelected(
      { ...deps(config(texts, write)), summarize },
      run,
      new Set(["mv"])
    )
    expect(result.map((row) => row.status)).toEqual(["applied", "declined"])
    expect(texts.a).toContain("two")
    expect(texts.b).toContain("two")
    expect(summarize).toHaveBeenNthCalledWith(1, "B.md", 1, [{ source: "a", target: "b" }])
    expect(summarize).toHaveBeenNthCalledWith(2, "A.md", 1, [{ source: "a", target: "b" }])
  })

  it("rejects a persisted move that lost half of its plan", async () => {
    const incomplete = { ...run, hunks: run.hunks.slice(0, 2) }
    const api = config({ a: "one\ntwo\nthree" })
    await applySelected(deps(api), incomplete, new Set(["mv"]))
    expect(api.applyEdit).not.toHaveBeenCalled()
  })

  it.each(["new\nkeep", "changed", "keep\nkeep"])(
    "refuses insertion when its reviewed destination changed to %s",
    async (b) => {
      const api = config({ a: "one\ntwo\nthree", b })
      const results = await applySelected(deps(api), run, new Set(["mv"]))
      expect(results.map((r) => r.status)).toEqual(["stale", "blocked"])
      expect(api.applyEdit).not.toHaveBeenCalled()
    }
  )

  it("reports committed content separately from recording failure, and rejects duplicate insertion", async () => {
    const texts = { a: "one\ntwo\nthree", b: "keep" }
    const write = jest.fn(async ({ key, text }: { key: string; text: string }) => {
      texts.b = text
      return { key, version: "v2" }
    })
    const api = config(texts, write)
    const d = {
      ...deps(api),
      record: jest.fn(async () => {
        throw new Error("quota")
      }),
    }
    const add = {
      ...run,
      findings: [
        {
          ...run.findings[1]!,
          id: "add",
          action: "add" as const,
          location: { surfaceKey: "b", startLine: 1, endLine: 1 },
        },
      ],
      hunks: [hunk("add", "b", 2, [], ["new"])],
    }
    const results = await applySelected(d, add, new Set(["add"]))
    expect(results[0]).toMatchObject({ status: "applied", recordError: "quota" })
    expect((await applySelected(d, add, new Set(["add"])))[0]!.status).toBe("stale")
    expect(write).toHaveBeenCalledTimes(1)
  })

  it("stops at the next write boundary when cancelled during the copy", async () => {
    const controller = new AbortController()
    const write = jest.fn(async () => {
      controller.abort()
      return { key: "b", version: "v2" }
    })
    const results = await applySelected(
      { ...deps(config({ a: "one\ntwo\nthree", b: "keep" }, write)), signal: controller.signal },
      run,
      new Set(["mv"])
    )
    expect(results.map((x) => x.status)).toEqual(["applied", "cancelled"])
    expect(write).toHaveBeenCalledTimes(1)
  })
})

it.each(["reverted", "copied", "missing"])(
  "keeps a moved rule in its source when the approved destination is %s",
  async (outcome) => {
    const texts: Record<string, string> = { a: "one\ntwo\nthree", b: "keep" }
    const write = jest.fn(async ({ key, text }: { key: string; text: string }) => {
      const actual = key === "b" && outcome === "copied" ? "custom" : key
      texts[actual] = text
      return { key: actual }
    })
    const d = deps(config(texts, write))
    d.record.mockImplementation(async () => {
      if (outcome === "reverted") texts.b = "keep"
      if (outcome === "missing") delete texts.b
    })
    const result = await applySelected(d, run, new Set(["mv"]))
    expect(texts.a).toBe("one\ntwo\nthree")
    expect(write).toHaveBeenCalledTimes(1)
    expect(result[1]?.status).toBe("blocked")
  }
)

it("propagates cancellation while an owner is asking for consent", async () => {
  const controller = new AbortController()
  const api = config(
    { a: "one\ntwo\nthree" },
    jest.fn(async ({ signal }) => {
      controller.abort()
      signal.throwIfAborted()
    })
  )
  expect(
    await applySelected({ ...deps(api), signal: controller.signal }, run, new Set(["rw"]))
  ).toMatchObject([{ surfaceKey: "a", status: "cancelled" }])
})
