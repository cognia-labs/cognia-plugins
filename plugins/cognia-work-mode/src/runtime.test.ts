import type { Artifact } from "@cognia/plugin-sdk"
import type { PluginSubagentDispatchResult } from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"
import {
  createWorkRuntime,
  MAX_REVIEW_CONTENT_CHARS,
  parseReviewStatus,
  reviewPrompt,
  type WorkPluginContext,
} from "./runtime"

type Locale = keyof typeof manifestJson.i18n.locales

/** `ctx.i18n.t` over the plugin's own bundle, failing loudly on a missing key. */
function translator(locale: Locale = "en") {
  const bundle = manifestJson.i18n.locales[locale] as Record<string, string>
  return (key: string, params?: Record<string, string | number>) => {
    const value = bundle[key]
    if (value === undefined) throw new Error(`missing ${locale} key ${key}`)
    return value.replace(/\{(\w+)\}/g, (match, name: string) =>
      params?.[name] !== undefined ? String(params[name]) : match
    )
  }
}

function makeArtifact(overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: "artifact-1",
    sessionId: "session-1",
    messageId: "message-1",
    type: "document",
    title: "Quarterly brief",
    content: "# Quarterly brief\n\nEvidence-backed draft.",
    language: "markdown",
    version: 1,
    createdAt: new Date("2026-07-22T00:00:00.000Z"),
    updatedAt: new Date("2026-07-22T00:00:00.000Z"),
    ...overrides,
  }
}

function makeContext(locale: Locale = "en") {
  const artifacts = new Map<string, Artifact>()
  const createArtifact = jest.fn(
    async (input: Parameters<WorkPluginContext["artifact"]["createArtifact"]>[0]) => {
      const id = `artifact-${artifacts.size + 1}`
      artifacts.set(
        id,
        makeArtifact({
          id,
          sessionId: input.sessionId ?? "",
          messageId: input.messageId ?? "",
          title: input.title,
          content: input.content,
          type: input.type === "text" ? "document" : (input.type ?? "code"),
          language: input.language,
          metadata: {
            ...input.metadata,
            plugin: {
              kind: "cognia-work-mode/" + (input.kind ?? "artifact"),
              ownerPluginId: "cognia-work-mode",
              schemaVersion: 1,
            },
          },
        })
      )
      return id
    }
  )
  const openArtifact = jest.fn()
  const dispatchSubagent = jest.fn(
    async (id: string, prompt: string): Promise<PluginSubagentDispatchResult> => ({
      text: `${id}: ${prompt.slice(0, 24)}`,
      channel: "text",
      toolsAvailable: false,
      runId: `${id}-run`,
    })
  )
  const invokeDependencyTool = jest.fn(
    async (
      _dependencyId: string,
      _toolName: string,
      _args: Record<string, unknown>,
      _options?: { sessionId?: string; messageId?: string }
    ): Promise<{ ok: boolean; artifactId?: string }> => ({
      ok: true,
      artifactId: "office-artifact-1",
    })
  )
  const ctx = {
    pluginId: "cognia-work-mode",
    artifact: {
      createArtifact,
      getArtifact: (id: string) => artifacts.get(id) ?? null,
      openArtifact,
    },
    agent: { dispatchSubagent, invokeDependencyTool },
    i18n: { t: translator(locale) },
  } as unknown as WorkPluginContext

  return { artifacts, createArtifact, ctx, dispatchSubagent, invokeDependencyTool, openArtifact }
}

describe("WorkRuntime", () => {
  it.each([
    ["document", "text", "markdown", "markdown"],
    ["report", "text", "markdown", "markdown"],
    ["presentation", "html", "html", "html"],
    ["site", "html", "html", "html"],
  ] as const)("creates and reveals a %s deliverable", async (kind, type, language, format) => {
    const { createArtifact, ctx, openArtifact } = makeContext()
    const runtime = createWorkRuntime(ctx)

    const result = await runtime.createDeliverable({
      kind,
      title: "Outcome",
      content: "finished work",
      sessionId: "session-1",
      messageId: "message-1",
    })

    expect(result).toEqual({ ok: true, artifactId: "artifact-1", kind, format, version: 1 })
    expect(createArtifact).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Outcome",
        content: "finished work",
        type,
        language,
        sessionId: "session-1",
        messageId: "message-1",
      })
    )
    expect(openArtifact).toHaveBeenCalledWith("artifact-1")
  })

  it("rejects empty deliverables before touching the artifact store", async () => {
    const { createArtifact, ctx } = makeContext()

    await expect(
      createWorkRuntime(ctx).createDeliverable({ kind: "document", title: " ", content: "x" })
    ).rejects.toThrow("title")
    await expect(
      createWorkRuntime(ctx).createDeliverable({ kind: "document", title: "x", content: " " })
    ).rejects.toThrow("content")
    expect(createArtifact).not.toHaveBeenCalled()
  })

  it("reviews a deliverable and creates a linked review artifact", async () => {
    const { artifacts, ctx, dispatchSubagent, openArtifact } = makeContext()
    artifacts.set("source-1", makeArtifact({ id: "source-1" }))

    const result = await createWorkRuntime(ctx).reviewDeliverable(
      {
        artifactId: "source-1",
        criteria: ["accurate", "decision-ready"],
        sessionId: "session-1",
        messageId: "message-2",
      },
      { signal: new AbortController().signal }
    )

    expect(dispatchSubagent).toHaveBeenCalledWith(
      "cognia-work-mode:deliverable-reviewer",
      expect.stringContaining("accurate"),
      expect.objectContaining({ toolsEnabled: false, abortSignal: expect.any(AbortSignal) })
    )
    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        artifactId: "source-1",
        reviewArtifactId: "artifact-2",
      })
    )
    expect(artifacts.get("artifact-2")).toMatchObject({
      type: "document",
      title: "Review — Quarterly brief",
      metadata: { derivedFromArtifactId: "source-1", sourceOrigin: "tool" },
    })
    expect(result.truncated).toBe(false)
    expect(openArtifact).toHaveBeenLastCalledWith("source-1")
  })

  it("names the review artifact in the user's language", async () => {
    const { artifacts, ctx } = makeContext("zh-CN")
    artifacts.set("source-1", makeArtifact({ id: "source-1" }))
    await createWorkRuntime(ctx).reviewDeliverable({ artifactId: "source-1" })
    expect(artifacts.get("artifact-2")?.title).toBe("审阅 — Quarterly brief")
  })

  it("caps the deliverable a review puts into one prompt", async () => {
    const { artifacts, ctx, dispatchSubagent } = makeContext()
    const huge = "x".repeat(MAX_REVIEW_CONTENT_CHARS + 5_000)
    artifacts.set("source-1", makeArtifact({ id: "source-1", content: huge }))

    const result = await createWorkRuntime(ctx).reviewDeliverable({ artifactId: "source-1" })

    const prompt = dispatchSubagent.mock.calls[0][1] as string
    expect(prompt.length).toBeLessThan(MAX_REVIEW_CONTENT_CHARS + 2_000)
    expect(prompt).toContain(`Only the first ${MAX_REVIEW_CONTENT_CHARS}`)
    expect(result.truncated).toBe(true)
  })

  it("leaves a deliverable under the cap whole", () => {
    const { prompt, truncated } = reviewPrompt(makeArtifact(), ["accurate"])
    expect(truncated).toBe(false)
    expect(prompt).toContain("Evidence-backed draft.")
    expect(prompt).not.toContain("Only the first")
  })

  it("ships every en message in zh-CN", () => {
    expect(Object.keys(manifestJson.i18n.locales["zh-CN"]).sort()).toEqual(
      Object.keys(manifestJson.i18n.locales.en).sort()
    )
  })

  it("fails clearly when a review target does not exist", async () => {
    const { ctx, dispatchSubagent } = makeContext()

    await expect(
      createWorkRuntime(ctx).reviewDeliverable({ artifactId: "missing" })
    ).rejects.toThrow('artifact "missing" was not found')
    expect(dispatchSubagent).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    "does not reveal an unchanged deliverable while awaiting review (%s)",
    (review) => {
      const { artifacts, ctx, openArtifact } = makeContext()
      const original = makeArtifact({ id: "source-1" })
      artifacts.set(original.id, original)
      ctx.artifact.updateArtifact = jest.fn(() =>
        review ? { ...original, staged: "review" as const } : original
      )
      const result = createWorkRuntime(ctx).updateDeliverable({
        artifactId: original.id,
        expectedVersion: original.version,
        content: review ? "Revision" : original.content,
      })
      expect(result.version).toBe(original.version)
      expect(result.staged).toBe(review ? "review" : "unchanged")
      expect(openArtifact).not.toHaveBeenCalled()
    }
  )

  it("updates an existing deliverable without dropping unrelated fields", async () => {
    const { artifacts, ctx, openArtifact } = makeContext()
    const updateArtifact = jest.fn((id: string, updates: Partial<Artifact>) => {
      const current = artifacts.get(id)
      if (current) artifacts.set(id, { ...current, ...updates, version: current.version + 1 })
      return artifacts.get(id)!
    })
    ctx.artifact.updateArtifact = updateArtifact
    artifacts.set(
      "source-1",
      makeArtifact({ id: "source-1", metadata: { sourceOrigin: "tool", wordCount: 3 } })
    )

    const result = createWorkRuntime(ctx).updateDeliverable({
      artifactId: "source-1",
      expectedVersion: 1,
      title: "Revised quarterly brief",
      content: "Revised evidence-backed draft.",
    })

    expect(result).toEqual({ ok: true, artifactId: "source-1", version: 2, staged: "applied" })
    expect(updateArtifact).toHaveBeenCalledWith("source-1", {
      title: "Revised quarterly brief",
      content: "Revised evidence-backed draft.",
      expectedVersion: 1,
      agentAuthored: true,
      changeDescription: "Updated by Work Mode",
    })
    expect(artifacts.get("source-1")?.metadata).toEqual({ sourceOrigin: "tool", wordCount: 3 })
    expect(openArtifact).toHaveBeenCalledWith("source-1")
  })

  it("requires update content and preserves omitted artifact ownership fields", async () => {
    const { artifacts, createArtifact, ctx } = makeContext()
    artifacts.set("source-1", makeArtifact({ id: "source-1" }))

    expect(() => createWorkRuntime(ctx).updateDeliverable({ artifactId: "source-1" })).toThrow(
      "at least one"
    )
    await createWorkRuntime(ctx).createDeliverable({
      kind: "document",
      title: "Standalone",
      content: "Content",
    })
    expect(createArtifact).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ sessionId: expect.anything(), messageId: expect.anything() })
    )
  })

  it("uses default review criteria and validates explicit criteria and reviewer output", async () => {
    const { artifacts, ctx, dispatchSubagent } = makeContext()
    artifacts.set("source-1", makeArtifact({ id: "source-1" }))
    const runtime = createWorkRuntime(ctx)

    await runtime.reviewDeliverable({ artifactId: "source-1" })
    expect(dispatchSubagent).toHaveBeenCalledWith(
      "cognia-work-mode:deliverable-reviewer",
      expect.stringContaining("correct and source-supported"),
      { toolsEnabled: false }
    )
    await expect(
      runtime.reviewDeliverable({ artifactId: "source-1", criteria: [] })
    ).rejects.toThrow("at least one")
    await expect(
      runtime.reviewDeliverable({ artifactId: "source-1", criteria: [" "] })
    ).rejects.toThrow("criteria[0]")

    dispatchSubagent.mockResolvedValueOnce({
      text: " ",
      channel: "text",
      toolsAvailable: false,
      runId: "empty-review",
    })
    await expect(runtime.reviewDeliverable({ artifactId: "source-1" })).rejects.toThrow(
      "review result"
    )
  })

  it("dispatches independent specialist tasks concurrently and preserves input order", async () => {
    const { ctx, dispatchSubagent } = makeContext()
    const reportProgress = jest.fn()

    const result = await createWorkRuntime(ctx).runParallel(
      {
        tasks: [
          { role: "researcher", prompt: "Find primary sources" },
          { role: "analyst", prompt: "Analyze the supplied numbers" },
          { role: "deliverable-reviewer", prompt: "Challenge the conclusion" },
        ],
      },
      { reportProgress }
    )

    expect(dispatchSubagent).toHaveBeenNthCalledWith(
      1,
      "cognia-work-mode:researcher",
      "Find primary sources",
      expect.objectContaining({ toolsEnabled: true })
    )
    expect(dispatchSubagent).toHaveBeenNthCalledWith(
      2,
      "cognia-work-mode:analyst",
      "Analyze the supplied numbers",
      expect.objectContaining({ toolsEnabled: false })
    )
    expect(result.results.map((entry) => entry.role)).toEqual([
      "researcher",
      "analyst",
      "deliverable-reviewer",
    ])
    expect(reportProgress).toHaveBeenLastCalledWith(100, "3/3 specialist tasks complete")
  })

  it("delegates spreadsheet deliverables to the cognia-office dependency", async () => {
    const { createArtifact, ctx, invokeDependencyTool } = makeContext()
    const result = await createWorkRuntime(ctx).createDeliverable({
      kind: "spreadsheet",
      title: "Inventory",
      content: "SKU,Qty\nA-1,4",
      sessionId: "session-1",
      messageId: "message-1",
    })
    expect(result).toEqual({
      ok: true,
      artifactId: "office-artifact-1",
      kind: "spreadsheet",
      format: "xlsx",
    })
    expect(invokeDependencyTool).toHaveBeenCalledWith(
      "cognia-office",
      "office_create_workbook",
      { title: "Inventory", content: "SKU,Qty\nA-1,4" },
      { sessionId: "session-1", messageId: "message-1" }
    )
    expect(createArtifact).not.toHaveBeenCalled()
  })

  it("fails closed when Office does not return an artifact and routes workbook edits to Office", async () => {
    const { artifacts, ctx, invokeDependencyTool } = makeContext()
    invokeDependencyTool.mockResolvedValueOnce({ ok: false })
    await expect(
      createWorkRuntime(ctx).createDeliverable({
        kind: "spreadsheet",
        title: "Inventory",
        content: "SKU,Qty",
      })
    ).rejects.toThrow("did not return a workbook artifact")

    artifacts.set(
      "office-1",
      makeArtifact({
        id: "office-1",
        metadata: {
          plugin: {
            kind: "cognia-office/workbook",
            schemaVersion: 1,
            ownerPluginId: "cognia-office",
          },
        },
      })
    )
    expect(() =>
      createWorkRuntime(ctx).updateDeliverable({ artifactId: "office-1", content: "plaintext" })
    ).toThrow(
      "this workbook belongs to cognia-office; edit it with office_apply_operations (read it with office_read_range)"
    )
  })

  it("bounds parallel fan-out and validates every task", async () => {
    const { ctx, dispatchSubagent } = makeContext()
    const runtime = createWorkRuntime(ctx)

    await expect(runtime.runParallel({ tasks: [] })).rejects.toThrow("between 1 and 4")
    await expect(
      runtime.runParallel({
        tasks: Array.from({ length: 5 }, (_, index) => ({
          role: "researcher" as const,
          prompt: `task ${index}`,
        })),
      })
    ).rejects.toThrow("between 1 and 4")
    await expect(
      runtime.runParallel({ tasks: [{ role: "analyst", prompt: " " }] })
    ).rejects.toThrow("prompt")
    expect(dispatchSubagent).not.toHaveBeenCalled()
  })

  it("threads cwd/cancellation and records specialist failures without rejecting the batch", async () => {
    const { ctx, dispatchSubagent } = makeContext()
    dispatchSubagent
      .mockResolvedValueOnce({
        text: "research",
        channel: "text",
        toolsAvailable: true,
        errorEnvelope: {
          code: "unknown",
          retryable: false,
          message: "partial source failure",
        },
      })
      .mockRejectedValueOnce(new Error("analysis failed"))
      .mockRejectedValueOnce("review failed")
    const signal = new AbortController().signal

    const result = await createWorkRuntime(ctx).runParallel(
      {
        cwd: "/workspace",
        tasks: [
          { role: "researcher", prompt: "Research" },
          { role: "analyst", prompt: "Analyze" },
          { role: "deliverable-reviewer", prompt: "Review" },
        ],
      },
      { signal }
    )

    expect(dispatchSubagent).toHaveBeenNthCalledWith(
      1,
      "cognia-work-mode:researcher",
      "Research",
      expect.objectContaining({ cwd: "/workspace", abortSignal: signal, toolsEnabled: true })
    )
    expect(result.results).toEqual([
      expect.objectContaining({ text: "research", error: "partial source failure" }),
      expect.objectContaining({ text: "", error: "analysis failed" }),
      expect.objectContaining({ text: "", error: "review failed" }),
    ])
  })

  it("writes a DOCX document through cognia-documents and relays its conversion notes", async () => {
    const { createArtifact, ctx, invokeDependencyTool } = makeContext()
    invokeDependencyTool.mockResolvedValueOnce({
      ok: true,
      artifactId: "doc-1",
      conversionNotes: ['Links were kept as "text (url)".'],
    } as never)
    const result = await createWorkRuntime(ctx).createDeliverable({
      kind: "report",
      format: "docx",
      title: "Board memo",
      content: "# Decision\n\nApprove [plan](https://x.dev).",
      sessionId: "session-1",
    })
    expect(result).toEqual({
      ok: true,
      artifactId: "doc-1",
      kind: "report",
      format: "docx",
      conversionNotes: ['Links were kept as "text (url)".'],
    })
    expect(invokeDependencyTool).toHaveBeenCalledWith(
      "cognia-documents",
      "documents_create",
      { title: "Board memo", markdown: "# Decision\n\nApprove [plan](https://x.dev)." },
      { sessionId: "session-1" }
    )
    expect(createArtifact).not.toHaveBeenCalled()
  })

  it("rejects a format the deliverable kind cannot be written in", async () => {
    const { createArtifact, ctx, invokeDependencyTool } = makeContext()
    await expect(
      createWorkRuntime(ctx).createDeliverable({
        kind: "spreadsheet",
        format: "docx",
        title: "x",
        content: "a,b",
      })
    ).rejects.toThrow("a spreadsheet deliverable cannot be docx; use xlsx")
    expect(invokeDependencyTool).not.toHaveBeenCalled()
    expect(createArtifact).not.toHaveBeenCalled()
  })

  it("routes DOCX edits to cognia-documents instead of overwriting the model", () => {
    const { artifacts, ctx } = makeContext()
    artifacts.set(
      "doc-1",
      makeArtifact({
        id: "doc-1",
        metadata: {
          plugin: {
            kind: "cognia-documents/document",
            schemaVersion: 1,
            ownerPluginId: "cognia-documents",
          },
        },
      })
    )
    expect(() =>
      createWorkRuntime(ctx).updateDeliverable({ artifactId: "doc-1", title: "Renamed" })
    ).toThrow("edit it with documents_apply_operations (read it with documents_read_markdown)")
  })

  it("reviews native deliverables as their dependency's text, not their JSON model", async () => {
    const { artifacts, ctx, dispatchSubagent, invokeDependencyTool } = makeContext()
    artifacts.set(
      "office-1",
      makeArtifact({
        id: "office-1",
        title: "Inventory",
        content: '{"schemaVersion":1,"sheets":[]}',
        metadata: {
          plugin: {
            kind: "cognia-office/workbook",
            schemaVersion: 1,
            ownerPluginId: "cognia-office",
          },
        },
      })
    )
    invokeDependencyTool.mockResolvedValueOnce({
      ok: true,
      text: "## Stock (A1:B2)\nSKU\tQty\nA-1\t4",
      truncated: true,
    } as never)
    dispatchSubagent.mockResolvedValueOnce({
      text: "Blocking: none.\n\nPASS WITH CAVEATS",
      channel: "text",
      toolsAvailable: false,
    })
    const signal = new AbortController().signal
    const result = await createWorkRuntime(ctx).reviewDeliverable(
      { artifactId: "office-1" },
      { signal }
    )
    expect(invokeDependencyTool).toHaveBeenCalledWith(
      "cognia-office",
      "office_read_range",
      {
        artifactId: "office-1",
        format: "text",
        maxCells: 20_000,
        textWindow: { start: 0, end: 60000 },
      },
      { signal }
    )
    const prompt = dispatchSubagent.mock.calls[0][1]
    expect(prompt).toContain('Review the deliverable "Inventory" (workbook)')
    expect(prompt).toContain("SKU\tQty")
    expect(prompt).not.toContain("schemaVersion")
    expect(prompt).toContain("too large to read in full")
    expect(result).toMatchObject({ status: "pass-with-caveats", truncated: true })
  })

  it("reviews a DOCX document as Markdown", async () => {
    const { artifacts, ctx, dispatchSubagent, invokeDependencyTool } = makeContext()
    artifacts.set(
      "doc-1",
      makeArtifact({
        id: "doc-1",
        metadata: {
          plugin: {
            kind: "cognia-documents/document",
            schemaVersion: 1,
            ownerPluginId: "cognia-documents",
          },
        },
      })
    )
    invokeDependencyTool.mockResolvedValueOnce({ ok: true, markdown: "# Memo\n\nBody" } as never)
    const result = await createWorkRuntime(ctx).reviewDeliverable({ artifactId: "doc-1" })
    expect(invokeDependencyTool).toHaveBeenCalledWith(
      "cognia-documents",
      "documents_read_markdown",
      { artifactId: "doc-1" },
      {}
    )
    expect(dispatchSubagent.mock.calls[0][1]).toContain("(document)")
    expect(dispatchSubagent.mock.calls[0][1]).toContain("# Memo\n\nBody")
    expect(result.truncated).toBe(false)
  })

  it("fails a native review clearly when the dependency returns no text", async () => {
    const { artifacts, ctx, dispatchSubagent, invokeDependencyTool } = makeContext()
    artifacts.set(
      "doc-1",
      makeArtifact({
        id: "doc-1",
        metadata: {
          plugin: {
            kind: "cognia-documents/document",
            schemaVersion: 1,
            ownerPluginId: "cognia-documents",
          },
        },
      })
    )
    invokeDependencyTool.mockResolvedValueOnce({ ok: true } as never)
    await expect(createWorkRuntime(ctx).reviewDeliverable({ artifactId: "doc-1" })).rejects.toThrow(
      "dependency read returned no markdown"
    )
    expect(dispatchSubagent).not.toHaveBeenCalled()
  })
})

describe("parseReviewStatus", () => {
  it.each([
    ["Findings…\n\nPASS", "pass"],
    ["Blocking: one.\n\nREVISE", "revise"],
    ["Earlier I considered REVISE.\n\nFinal: PASS WITH CAVEATS", "pass-with-caveats"],
    ["These checks pass, looks fine.", "unknown"],
  ] as const)("reads %j as %s", (text, status) => {
    expect(parseReviewStatus(text)).toBe(status)
  })
})

describe("Work delivery evidence", () => {
  const tasks = ["A", "B", "C"].map((prompt) => ({ role: "analyst" as const, prompt }))
  const success = { text: "PASS", channel: "text" as const, toolsAvailable: false, runId: "run-1" }
  it.each([
    "No PASS can be issued. Missing evidence.",
    "> PASS",
    "I cannot approve this document. Here is the original:\n\n    PASS",
    "A code example:\n\tFinal: PASS",
    "Unclosed example\n```text\nPASS",
    "Quoted PASS.",
    "~~~\nPASS\n~~~",
    "REVISE → PASS is still pending.",
  ])("does not approve %s", (text) => {
    expect(parseReviewStatus(text)).toBe("unknown")
  })
  it.each(["error", "error_max_turns", "waiting", "cancelled", "length", "rejected"])(
    "rejects %s reviews before committing evidence",
    async (finishReason) => {
      const { artifacts, ctx, dispatchSubagent, createArtifact } = makeContext()
      artifacts.set("draft", makeArtifact({ id: "draft" }))
      dispatchSubagent.mockResolvedValueOnce({ ...success, finishReason })
      await expect(
        createWorkRuntime(ctx).reviewDeliverable({ artifactId: "draft" })
      ).rejects.toThrow(finishReason)
      expect(createArtifact).not.toHaveBeenCalled()
    }
  )
  it("marks a changed source stale and binds the review to the read revision", async () => {
    const { artifacts, ctx, dispatchSubagent, openArtifact } = makeContext()
    artifacts.set("draft", makeArtifact({ id: "draft" }))
    dispatchSubagent.mockImplementationOnce(async () => {
      artifacts.set("draft", makeArtifact({ id: "draft", version: 2, content: "changed" }))
      return success
    })
    const result = await createWorkRuntime(ctx).reviewDeliverable({
      artifactId: "draft",
      criteria: ["Check totals"],
    })
    expect(result).toMatchObject({
      ok: false,
      stale: true,
      status: "unknown",
      version: 1,
      runId: "run-1",
    })
    const review = artifacts.get(result.reviewArtifactId)!
    expect(review.metadata).toMatchObject({ derivedFromVersionId: 1, userInitiated: false })
    expect(review.content).toContain("Check totals")
    expect(review.content).toContain("run-1")
    expect(openArtifact).toHaveBeenLastCalledWith("draft")
  })
  it("rejects an oversized criteria list and supports a bounded continuation", async () => {
    const { artifacts, ctx, dispatchSubagent } = makeContext()
    artifacts.set("draft", makeArtifact({ id: "draft", content: "x".repeat(60000) + "END" }))
    const runtime = createWorkRuntime(ctx)
    await expect(
      runtime.reviewDeliverable({ artifactId: "draft", criteria: ["x".repeat(120000)] })
    ).rejects.toThrow(/budget/)
    expect(dispatchSubagent).not.toHaveBeenCalled()
    const result = await runtime.reviewDeliverable({ artifactId: "draft", startOffset: 60000 })
    expect(result).toMatchObject({ scope: { start: 60000, end: 60003 }, truncated: true })
    expect(dispatchSubagent.mock.calls[0][1]).toContain("END")
    expect(dispatchSubagent.mock.calls[0][1]).not.toContain("x".repeat(100))
  })
  it("keeps worksheet coverage and native package validation separate from text review", async () => {
    const { artifacts, ctx, invokeDependencyTool, dispatchSubagent } = makeContext()
    artifacts.set(
      "book",
      makeArtifact({
        id: "book",
        metadata: {
          plugin: {
            ownerPluginId: "cognia-office",
            kind: "cognia-office/workbook",
            schemaVersion: 1,
          },
        },
      })
    )
    invokeDependencyTool.mockResolvedValueOnce({
      ok: true,
      version: 1,
      text: "Rows",
      sheets: [{ title: "Orders", range: "A2:B5" }],
    } as never)
    invokeDependencyTool.mockResolvedValueOnce({
      ok: false,
      findings: [{ severity: "error" }],
    } as never)
    dispatchSubagent.mockResolvedValueOnce(success)
    const result = await createWorkRuntime(ctx).reviewDeliverable({
      artifactId: "book",
      sheet: "Orders",
      range: "A2:B5",
      verifyExport: true,
    })
    expect(invokeDependencyTool).toHaveBeenNthCalledWith(
      1,
      "cognia-office",
      "office_read_range",
      expect.objectContaining({ sheet: "Orders", range: "A2:B5" }),
      expect.anything()
    )
    expect(result).toMatchObject({
      status: "revise",
      scope: { sheets: [{ title: "Orders", range: "A2:B5" }] },
      validation: { ok: false },
    })
  })
  it("reports formula errors separately from creation", async () => {
    const { ctx, invokeDependencyTool } = makeContext()
    const recalculation = {
      status: "complete",
      errorCount: 1,
      errorCells: [{ cell: "A2", error: "#DIV/0!" }],
    }
    invokeDependencyTool.mockResolvedValueOnce({
      ok: true,
      artifactId: "a",
      recalculation,
      findings: [],
    } as never)
    await expect(
      createWorkRuntime(ctx).createDeliverable({
        kind: "spreadsheet",
        title: "Data",
        content: "A\n=1/0",
      })
    ).resolves.toMatchObject({ ok: true, validation: { ok: false, recalculation } })
  })
  it("requires a draft version before applying a replacement", () => {
    const { ctx, artifacts } = makeContext()
    artifacts.set("draft", makeArtifact({ id: "draft", version: 3 }))
    ctx.artifact.updateArtifact = jest.fn()
    expect(() =>
      createWorkRuntime(ctx).updateDeliverable({ artifactId: "draft", content: "stale" })
    ).toThrow("expectedVersion")
    expect(() =>
      createWorkRuntime(ctx).updateDeliverable({
        artifactId: "draft",
        expectedVersion: 1,
        content: "stale",
      })
    ).toThrow("version conflict")
    expect(ctx.artifact.updateArtifact).not.toHaveBeenCalled()
  })
  it.each([
    [0, "failed"],
    [1, "partial"],
    [3, "completed"],
  ] as const)("summarizes %i completed tasks", async (count, status) => {
    const { ctx, dispatchSubagent } = makeContext()
    tasks.forEach((_, i) =>
      dispatchSubagent.mockResolvedValueOnce({
        ...success,
        finishReason: i < count ? "stop" : "error",
      })
    )
    const batch = await createWorkRuntime(ctx).runParallel({ tasks })
    expect(batch).toMatchObject({ ok: count === 3, status })
    expect(batch.results[0]).toMatchObject({
      taskId: "task-1",
      toolsAvailable: false,
      runId: "run-1",
    })
    expect(batch.results[0]).not.toHaveProperty("prompt")
  })
  it.each(["cancelled", "waiting"] as const)("preserves %s as a non-success", async (status) => {
    const { ctx, dispatchSubagent } = makeContext()
    dispatchSubagent.mockResolvedValueOnce({
      ...success,
      finishReason: status,
      degradedReason: "offline",
    })
    const batch = await createWorkRuntime(ctx).runParallel({ tasks: tasks.slice(0, 1) })
    expect(batch).toMatchObject({
      ok: false,
      status,
      results: [{ finishReason: status, degradedReason: "offline" }],
    })
  })
})

function planContext() {
  const env = makeContext()
  const { ctx, artifacts } = env
  ctx.artifact.updateArtifact = jest.fn((id, patch) => {
    const previous = artifacts.get(id)!
    expect(patch.expectedVersion).toBe(previous.version)
    const next = { ...previous, ...patch, version: previous.version + 1 }
    artifacts.set(id, next)
    return next
  })
  return {
    ...env,
    runtime: createWorkRuntime(ctx),
    session: { sessionId: "session-1", executionRunId: "turn-1" },
  }
}

it.each(["waiting", "backgrounded", "cancelled", "non-retryable"])(
  "does not relaunch a %s run on repeated resume",
  async (state) => {
    const { runtime, session, dispatchSubagent } = planContext()
    dispatchSubagent.mockResolvedValue({
      text: "",
      runId: "original",
      channel: "external",
      toolsAvailable: false,
      finishReason: state === "non-retryable" ? "error" : state,
      ...(state === "backgrounded" ? { backgrounded: true } : {}),
      ...(state === "non-retryable"
        ? { errorEnvelope: { code: "unknown" as const, retryable: false, message: "no retry" } }
        : {}),
    })
    const signal = new AbortController().signal
    const first = await runtime.runParallel(
      { tasks: [{ role: "analyst", prompt: "Inspect" }] },
      { ...session, signal }
    )
    expect(dispatchSubagent).toHaveBeenCalledWith(
      "cognia-work-mode:analyst",
      "Inspect",
      expect.objectContaining({ abortSignal: signal })
    )
    for (let i = 0; i < 2; i++) {
      const resumed = await runtime.runParallel({ checkpointId: first.checkpointId }, session)
      expect(resumed.results).toMatchObject([{ runId: "original", status: first.status }])
    }
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
  }
)

it("writes immutable task inputs only once across all four results and resumes", async () => {
  const { runtime, session, dispatchSubagent, ctx, createArtifact } = planContext()
  const tasks = Array.from({ length: 4 }, (_, i) => ({
    role: "analyst" as const,
    prompt: i + "x".repeat(59999),
  }))
  const first = await runtime.runParallel({ tasks }, session)
  const updates = jest
    .mocked(ctx.artifact.updateArtifact)
    .mock.calls.map(([, patch]) => patch.content!)
  const submissions = [...createArtifact.mock.calls.map(([input]) => input.content), ...updates]
  expect(updates).toHaveLength(4)
  expect(submissions.reduce((sum, content) => sum + content.length, 0)).toBeLessThan(250000)
  expect(updates.every((content) => !content.includes("x".repeat(500)))).toBe(true)
  const resumed = await createWorkRuntime(ctx).runParallel(
    { checkpointId: first.checkpointId },
    session
  )
  expect(resumed.results).toEqual(first.results)
  expect(dispatchSubagent).toHaveBeenCalledTimes(4)
})

it.each(["complete", "gap", "criteria", "version", "caveat", "quoted"])(
  "combines only matching, independent, complete review windows (%s)",
  async (scenario) => {
    const { runtime, session, dispatchSubagent, artifacts } = planContext()
    const draft = await runtime.createDeliverable({
      ...session,
      title: "Long",
      kind: "report",
      content: "x".repeat(60014),
    })
    const input = { ...session, ...draft, criteria: ["accurate"] }
    const pass = { channel: "text" as const, text: "Final: PASS", toolsAvailable: false }
    dispatchSubagent
      .mockResolvedValueOnce({
        ...pass,
        text:
          scenario === "caveat"
            ? "Final: PASS WITH CAVEATS"
            : scenario === "quoted"
              ? "Cannot approve\n\n    PASS"
              : pass.text,
      })
      .mockResolvedValueOnce(pass)
    const first = await runtime.reviewDeliverable(input)
    expect(first.truncated).toBe(true)
    const read = () => runtime.runParallel({ checkpointId: draft.checkpointId }, session)
    expect((await read()).delivery?.status).toBe("needs-review")
    if (scenario === "version") {
      artifacts.set(draft.artifactId, { ...artifacts.get(draft.artifactId)!, version: 2 })
    }
    const second = await runtime.reviewDeliverable({
      ...input,
      startOffset: scenario === "gap" ? 60001 : 60000,
      criteria: scenario === "criteria" ? ["other"] : input.criteria,
    })
    const summary = (await read()).delivery
    expect(summary?.status).toBe(scenario === "complete" ? "accepted" : "needs-review")
    if (scenario === "complete")
      expect(summary).toMatchObject({
        reviewArtifactIds: [first.reviewArtifactId, second.reviewArtifactId],
      })
  }
)

it("resumes only unfinished session tasks and attaches the deliverable and review receipt", async () => {
  const { ctx, artifacts, dispatchSubagent } = planContext()
  dispatchSubagent
    .mockResolvedValueOnce({
      text: "https://example.org/evidence",
      channel: "text",
      toolsAvailable: false,
      runId: "a",
    })
    .mockRejectedValueOnce(new Error("not ready"))
  const session = { sessionId: "session-1", messageId: "m1", executionRunId: "turn-1" }
  const runtime = createWorkRuntime(ctx)
  const first = await runtime.runParallel(
    {
      goal: "Report",
      tasks: [
        { role: "analyst", prompt: "First" },
        { role: "analyst", prompt: "Second" },
      ],
    },
    session
  )
  const checkpointId = first.checkpointId!
  expect(checkpointId).toBeTruthy()
  expect(first.status).toBe("partial")
  const resumed = await createWorkRuntime(ctx).runParallel({ checkpointId }, session)
  expect(resumed.status).toBe("completed")
  expect(dispatchSubagent.mock.calls.map(([, prompt]) => prompt)).toEqual([
    "First",
    "Second",
    "Second",
  ])
  const created = await runtime.createDeliverable({
    ...session,
    kind: "report",
    title: "Memo",
    content: "Done",
    checkpointId,
  })
  dispatchSubagent.mockResolvedValueOnce({
    text: "PASS",
    channel: "text",
    toolsAvailable: false,
    runId: "qa",
  })
  const review = await runtime.reviewDeliverable({
    ...session,
    artifactId: created.artifactId,
    checkpointId,
  })
  expect(JSON.parse(artifacts.get(checkpointId)!.content)).toMatchObject({
    goal: "Report",
    artifactId: created.artifactId,
    reviewArtifactId: review.reviewArtifactId,
    status: "accepted",
  })
  const draft = artifacts.get(created.artifactId)!
  artifacts.set(created.artifactId, { ...draft, version: 2, content: "New draft" })
  const latest = await runtime.runParallel({ checkpointId }, session)
  expect(latest.delivery).toMatchObject({
    artifactId: created.artifactId,
    version: 2,
    status: "needs-review",
  })
  expect(latest.delivery?.reviewArtifactId).toBeUndefined()
  expect(latest.delivery).toMatchObject({
    supersededReview: { version: 1, reviewArtifactId: review.reviewArtifactId },
  })
  await expect(runtime.runParallel({ checkpointId }, { sessionId: "other" })).rejects.toThrow(
    "checkpoint"
  )
})

it("returns a bounded comparison to the caller without modifying a changed draft", async () => {
  const { createWorkTools } = await import("./tools")
  const { ctx, artifacts } = planContext()
  const prefix = "x".repeat(5000)
  artifacts.set(
    "draft",
    makeArtifact({ id: "draft", title: "New", version: 2, content: prefix + "User edit" })
  )
  const [, edit] = createWorkTools(ctx)
  const proposal = await edit.execute(
    {
      artifactId: "draft",
      title: "Proposal",
      expectedVersion: 1,
      content: prefix + "Agent edit",
    },
    { config: {} }
  )
  expect(proposal).toMatchObject({
    ok: false,
    reason: "version-conflict",
    artifactId: "draft",
    expectedVersion: 1,
    currentVersion: 2,
    title: { current: "New", proposed: "Proposal" },
    content: { firstDifference: 5000, current: "User edit", proposed: "Agent edit" },
  })
  expect(JSON.stringify(proposal).length).toBeLessThan(1000)
  expect(ctx.artifact.updateArtifact).not.toHaveBeenCalled()
})

it("keeps large task inputs out of the result", async () => {
  const { ctx, dispatchSubagent } = makeContext()
  dispatchSubagent.mockResolvedValue({
    text: "PASS",
    channel: "text",
    toolsAvailable: false,
    runId: "run-id",
  })
  const batch = await createWorkRuntime(ctx).runParallel({
    tasks: Array.from({ length: 4 }, () => ({
      role: "analyst" as const,
      prompt: "x".repeat(60000),
    })),
  })
  expect(JSON.stringify(batch).length).toBeLessThan(1500)
})

it("resumes the current draft even for a single-writer plan", async () => {
  const { ctx, dispatchSubagent } = makeContext()
  const runtime = createWorkRuntime(ctx)
  const session = { sessionId: "s", executionRunId: "run" }
  const draft = await runtime.createDeliverable({
    ...session,
    goal: "Publish report",
    sources: ["Local data"],
    kind: "report",
    title: "Report",
    content: "Contents",
  })
  expect(draft.checkpointId).toBeTruthy()
  const result = await runtime.runParallel({ checkpointId: draft.checkpointId }, session)
  expect(result).toMatchObject({
    goal: "Publish report",
    sources: ["Local data"],
    delivery: { status: "draft", artifactId: draft.artifactId, version: 1 },
  })
  expect(dispatchSubagent).not.toHaveBeenCalled()
})

describe("resume and review integrity", () => {
  const tasks = [{ role: "analyst" as const, prompt: "Find the discrepancy" }]
  const success = {
    text: "Final: PASS",
    channel: "text" as const,
    toolsAvailable: false,
    runId: "run",
  }

  it("shares a pending resume across runtime handles without dispatching a duplicate", async () => {
    const { runtime, session, ctx, dispatchSubagent } = planContext()
    dispatchSubagent.mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel({ tasks }, session)
    const sibling = createWorkRuntime({ ...ctx, artifact: { ...ctx.artifact } })
    const [first, second] = await Promise.all([
      runtime.runParallel({ checkpointId }, session),
      sibling.runParallel({ checkpointId }, session),
    ])
    expect(dispatchSubagent).toHaveBeenCalledTimes(2)
    expect(first.status).toBe("completed")
    expect(second).toEqual(first)
    await expect(sibling.runParallel({ checkpointId }, { sessionId: "other" })).rejects.toThrow(
      "checkpoint"
    )
  })
  function evaluatedCopy(ctx: WorkPluginContext) {
    let runtime!: ReturnType<typeof createWorkRuntime>
    jest.isolateModules(() => {
      const other = require("./runtime") as typeof import("./runtime")
      expect(other.createWorkRuntime).not.toBe(createWorkRuntime)
      runtime = other.createWorkRuntime({ ...ctx, artifact: { ...ctx.artifact } })
    })
    return runtime
  }

  it("shares the running batch with a separately evaluated copy", async () => {
    const { runtime, session, ctx, dispatchSubagent } = planContext()
    dispatchSubagent.mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel({ tasks }, session)
    const other = evaluatedCopy(ctx)
    const first = runtime.runParallel({ checkpointId }, session)
    const second = other.runParallel({ checkpointId }, session)
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { status: "completed" },
      { status: "completed" },
    ])
    expect(dispatchSubagent).toHaveBeenCalledTimes(2)
  })

  it.each(["before", "during"])(
    "detaches a follower cancelled %s its wait without interrupting the batch",
    async (timing) => {
      const { runtime, session, ctx, dispatchSubagent } = planContext()
      dispatchSubagent.mockRejectedValueOnce(new Error("retry"))
      const { checkpointId } = await runtime.runParallel({ tasks }, session)
      const other = evaluatedCopy(ctx)
      let finish!: (value: typeof success) => void
      dispatchSubagent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const owner = runtime.runParallel({ checkpointId }, session)
      const controller = new AbortController()
      if (timing === "before") controller.abort()
      const follower = other
        .runParallel({ checkpointId }, { ...session, signal: controller.signal })
        .then(
          (result) => result.status,
          (error: Error) => error.name
        )
      if (timing === "during") controller.abort()
      const detached = await Promise.race([
        follower,
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 0)),
      ])
      const waiting = other.runParallel({ checkpointId }, session)
      finish(success)
      const saved = await owner
      expect(saved.status).toBe("completed")
      await expect(waiting).resolves.toEqual(saved)
      expect(dispatchSubagent).toHaveBeenCalledTimes(2)
      expect(detached).toBe("AbortError")
      await expect(follower).resolves.toBe("AbortError")
    }
  )

  it("does not claim a failed checkpoint for an already cancelled retry", async () => {
    const { runtime, session, ctx, dispatchSubagent } = planContext()
    dispatchSubagent.mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel({ tasks }, session)
    const controller = new AbortController()
    controller.abort()
    jest.mocked(ctx.artifact.updateArtifact).mockClear()
    await expect(
      runtime.runParallel({ checkpointId }, { ...session, signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(ctx.artifact.updateArtifact).not.toHaveBeenCalled()
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
    await expect(runtime.runParallel({ checkpointId }, session)).resolves.toMatchObject({
      status: "completed",
    })
  })

  it("publishes the claim before a listener can resume a just-created checkpoint", async () => {
    const { runtime, session, ctx, createArtifact, dispatchSubagent } = planContext()
    const other = evaluatedCopy(ctx)
    const write = createArtifact.getMockImplementation()!
    let joined: ReturnType<typeof runtime.runParallel> | undefined
    createArtifact.mockImplementation(async (input) => {
      const id = await write(input)
      if (input.kind === "checkpoint") joined = other.runParallel({ checkpointId: id }, session)
      return id
    })
    const first = await runtime.runParallel({ tasks }, session)
    await expect(joined).resolves.toEqual(first)
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
  })

  it("resumes an interrupted owner after its runtime is gone without rerunning completed steps", async () => {
    const { runtime, session, ctx, artifacts, dispatchSubagent } = planContext()
    dispatchSubagent.mockResolvedValueOnce(success).mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel(
      { tasks: [...tasks, { ...tasks[0], prompt: "later" }] },
      session
    )
    const checkpoint = artifacts.get(checkpointId!)!
    const data = JSON.parse(checkpoint.content)
    data.status = "running"
    data.dispatchId = "interrupted-owner"
    artifacts.set(checkpointId!, { ...checkpoint, content: JSON.stringify(data) })
    const other = evaluatedCopy(ctx)
    const resumed = await other.runParallel({ checkpointId }, session)
    expect(resumed.status).toBe("completed")
    expect(resumed.results[0].runId).toBe(success.runId)
    expect(dispatchSubagent.mock.calls.map(([, prompt]) => prompt)).toEqual([
      tasks[0].prompt,
      "later",
      "later",
    ])
  })

  it("does not dispatch when the checkpoint version cannot be claimed", async () => {
    const { runtime, session, dispatchSubagent, ctx } = planContext()
    dispatchSubagent.mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel({ tasks }, session)
    jest.mocked(ctx.artifact.updateArtifact).mockImplementationOnce(() => {
      throw new Error("stale checkpoint")
    })
    await expect(runtime.runParallel({ checkpointId }, session)).rejects.toThrow("stale checkpoint")
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
  })

  it("retains a pending claim until every dispatched sibling has settled after a save failure", async () => {
    const { runtime, session, dispatchSubagent, ctx } = planContext()
    dispatchSubagent
      .mockRejectedValueOnce(new Error("retry"))
      .mockRejectedValueOnce(new Error("retry"))
    const { checkpointId } = await runtime.runParallel(
      { tasks: [...tasks, { ...tasks[0], prompt: "long" }] },
      session
    )
    let finish!: (value: typeof success) => void
    dispatchSubagent
      .mockImplementationOnce(async () => {
        jest.mocked(ctx.artifact.updateArtifact).mockImplementationOnce(() => {
          throw new Error("checkpoint write failed")
        })
        return success
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    const first = runtime.runParallel({ checkpointId }, session)
    const observed = first.catch((e: Error) => e.message)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = createWorkRuntime({ ...ctx, artifact: { ...ctx.artifact } }).runParallel(
      { checkpointId },
      session
    )
    finish(success)
    const settled = await Promise.allSettled([observed, second])
    expect(settled[0]).toMatchObject({ value: "checkpoint write failed" })
    expect(dispatchSubagent.mock.calls.filter(([, prompt]) => prompt === "long")).toHaveLength(2)
  })

  it.each([
    "[official](https://example.org/report)",
    "<https://example.org/report>",
    "- [one](https://example.org/1)\n- [two](https://example.org/2)",
  ])("treats %s as references only", async (source) => {
    const { runtime, session, dispatchSubagent } = planContext()
    const draft = await runtime.createDeliverable({
      ...session,
      kind: "report",
      goal: "Inform",
      content: "Draft",
      title: "Report",
      sources: [source],
    })
    dispatchSubagent.mockResolvedValueOnce(success)
    const review = await runtime.reviewDeliverable({ ...session, ...draft })
    const summary = await runtime.runParallel({ checkpointId: draft.checkpointId }, session)
    expect(review).toMatchObject({ sourceReview: "references-only", status: "pass-with-caveats" })
    expect(summary.delivery?.status).toBe("needs-review")
  })

  it("rejects contradictory or repeated verdicts", () => {
    expect(parseReviewStatus("Final: REVISE\nFinal: PASS")).toBe("unknown")
    expect(parseReviewStatus("PASS\nPASS")).toBe("unknown")
  })

  it("releases a failed resume so a later explicit retry can run", async () => {
    const { runtime, session, dispatchSubagent } = planContext()
    dispatchSubagent
      .mockRejectedValueOnce(new Error("retry"))
      .mockRejectedValueOnce(new Error("again"))
    const { checkpointId } = await runtime.runParallel({ tasks }, session)
    const [first, second] = await Promise.all([
      runtime.runParallel({ checkpointId }, session),
      runtime.runParallel({ checkpointId }, session),
    ])
    expect(first.status).toBe("failed")
    expect(second).toEqual(first)
    const third = await runtime.runParallel({ checkpointId }, session)
    expect(third.status).toBe("completed")
    expect(dispatchSubagent).toHaveBeenCalledTimes(3)
  })

  it("marks a cancellation before dispatch as unattempted and resumes it exactly once", async () => {
    const { runtime, session, createArtifact, dispatchSubagent } = planContext()
    const ac = new AbortController()
    const create = createArtifact.getMockImplementation()!
    createArtifact.mockImplementation(async (input) => {
      const result = await create(input)
      if (input.kind === "checkpoint") ac.abort()
      return result
    })
    const stopped = await runtime.runParallel({ tasks }, { ...session, signal: ac.signal })
    expect(dispatchSubagent).not.toHaveBeenCalled()
    expect(stopped).toMatchObject({ status: "cancelled", results: [{ attempted: false }] })
    const resumed = await runtime.runParallel({ checkpointId: stopped.checkpointId }, session)
    expect(resumed.status).toBe("completed")
    await runtime.runParallel({ checkpointId: stopped.checkpointId }, session)
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
  })
  it("does not assume that a cancelled dispatch with no run ID was never tried", async () => {
    const { runtime, session, dispatchSubagent } = planContext()
    dispatchSubagent.mockRejectedValueOnce(
      Object.assign(new Error("stopped"), { name: "AbortError" })
    )
    const stopped = await runtime.runParallel({ tasks }, session)
    const resumed = await runtime.runParallel({ checkpointId: stopped.checkpointId }, session)
    expect(resumed.status).toBe("cancelled")
    expect(dispatchSubagent).toHaveBeenCalledTimes(1)
  })

  it("provides the actual outcome and sources to a tool-free reviewer and labels link-only evidence", async () => {
    const { runtime, session, dispatchSubagent, artifacts } = planContext()
    const goal = "Compare July tariffs"
    const source = "https://example.org/schedule"
    const draft = await runtime.createDeliverable({
      ...session,
      title: "Brief",
      goal,
      sources: [source],
      kind: "report",
      content: "Annual rates.",
    })
    dispatchSubagent.mockResolvedValueOnce(success)
    const verdict = await runtime.reviewDeliverable({ ...session, ...draft })
    expect(dispatchSubagent.mock.calls[0][1]).toContain(goal)
    expect(dispatchSubagent.mock.calls[0][1]).toContain(source)
    expect(dispatchSubagent.mock.calls[0][1]).toMatch(/unverified/i)
    expect(verdict).toMatchObject({ status: "pass-with-caveats", sourceReview: "references-only" })
    expect(artifacts.get(verdict.reviewArtifactId)?.content).toContain(source)
    const read = await runtime.runParallel({ checkpointId: draft.checkpointId }, session)
    expect(read.delivery?.status).toBe("needs-review")
  })

  it("makes specialist evidence available without exceeding the review budget", async () => {
    const { runtime, session, dispatchSubagent } = planContext()
    dispatchSubagent
      .mockResolvedValueOnce({ ...success, text: "Evidence x" + "y".repeat(5000) })
      .mockResolvedValueOnce(success)
    const { checkpointId } = await runtime.runParallel({ tasks, goal: "Original goal" }, session)
    const draft = await runtime.createDeliverable({
      ...session,
      checkpointId,
      title: "Brief",
      kind: "report",
      content: "x".repeat(60000),
    })
    const verdict = await runtime.reviewDeliverable({ ...session, ...draft })
    const prompt = dispatchSubagent.mock.calls[1][1]
    expect(prompt).toContain("Original goal")
    expect(prompt).toContain("Evidence x")
    expect(prompt.length).toBeLessThanOrEqual(62000)
    expect(verdict.truncated).toBe(true)
    expect(verdict.scope.end).toBeLessThan(60000)
    expect(verdict.scope.end).toBeGreaterThan(0)
  })

  it.each(["removed", "changed", "owner", "target", "session"])(
    "withdraws acceptance when a review receipt is %s and permits a new review",
    async (reason) => {
      const { runtime, session, dispatchSubagent, artifacts } = planContext()
      const draft = await runtime.createDeliverable({
        ...session,
        title: "Memo",
        kind: "report",
        content: "Done.",
      })
      dispatchSubagent.mockResolvedValue(success)
      const { reviewArtifactId } = await runtime.reviewDeliverable({ ...session, ...draft })
      const read = async () =>
        (await runtime.runParallel({ checkpointId: draft.checkpointId }, session)).delivery
      expect((await read())?.status).toBe("accepted")
      const receipt = artifacts.get(reviewArtifactId)!
      if (reason === "removed") artifacts.delete(reviewArtifactId)
      if (reason === "changed") artifacts.set(reviewArtifactId, { ...receipt, version: 2 })
      if (reason === "owner")
        artifacts.set(reviewArtifactId, {
          ...receipt,
          metadata: {
            ...receipt.metadata,
            plugin: { ...receipt.metadata!.plugin!, ownerPluginId: "foreign" },
          },
        })
      if (reason === "target")
        artifacts.set(reviewArtifactId, {
          ...receipt,
          metadata: { ...receipt.metadata, derivedFromVersionId: 42 },
        })
      if (reason === "session") artifacts.set(reviewArtifactId, { ...receipt, sessionId: "other" })
      const checked = await read()
      expect(checked?.status).toBe("needs-review")
      expect(checked?.reviewIssue).toBeTruthy()
      expect(checked?.reviewArtifactId).toBeUndefined()
      expect(checked?.reviewArtifactIds).toBeUndefined()
      await runtime.reviewDeliverable({ ...session, ...draft })
      expect((await read())?.status).toBe("accepted")
    }
  )

  it("checks every window receipt before composing an approval", async () => {
    const { runtime, session, dispatchSubagent, artifacts } = planContext()
    const draft = await runtime.createDeliverable({
      ...session,
      title: "Long",
      kind: "report",
      content: "x".repeat(60001),
    })
    dispatchSubagent.mockResolvedValue(success)
    const first = await runtime.reviewDeliverable({ ...session, ...draft })
    const initial = artifacts.get(first.reviewArtifactId)!
    artifacts.set(first.reviewArtifactId, { ...initial, version: 2 })
    await runtime.reviewDeliverable({ ...session, ...draft, startOffset: first.scope.end })
    const read = await runtime.runParallel({ checkpointId: draft.checkpointId }, session)
    expect(read.delivery?.status).toBe("needs-review")
    expect(JSON.parse(artifacts.get(draft.checkpointId!)!.content).status).toBe("needs-review")
  })

  it.each(["analyst", "researcher", "deliverable-reviewer"] as const)(
    "requires a substantive %s result before accepting the work",
    async (role) => {
      const { runtime, session, dispatchSubagent, artifacts } = planContext()
      dispatchSubagent
        .mockResolvedValueOnce({ ...success, text: "  \n", finishReason: "stop" })
        .mockResolvedValueOnce(success)
      const first = await runtime.runParallel({ tasks: [{ role, prompt: "Inspect" }] }, session)
      expect(first).toMatchObject({
        status: "failed",
        results: [{ status: "failed", error: expect.stringMatching(/empty|no text/i) }],
      })
      const draft = await runtime.createDeliverable({
        ...session,
        title: "Brief",
        checkpointId: first.checkpointId,
        kind: "report",
        content: "Done",
      })
      await runtime.reviewDeliverable({ ...session, ...draft })
      expect(JSON.parse(artifacts.get(first.checkpointId!)!.content).status).toBe("needs-review")
    }
  )
})

it("keeps a version change while filing the receipt from becoming an approval", async () => {
  const { runtime, artifacts, session, dispatchSubagent, createArtifact } = planContext()
  const draft = await runtime.createDeliverable({
    ...session,
    title: "Brief",
    kind: "report",
    content: "Before.",
  })
  const create = createArtifact.getMockImplementation()!
  createArtifact.mockImplementation(async (input) => {
    const id = await create(input)
    if (input.kind === "review") {
      const original = artifacts.get(draft.artifactId)!
      artifacts.set(draft.artifactId, { ...original, version: 2, content: "After." })
    }
    return id
  })
  dispatchSubagent.mockResolvedValueOnce({
    channel: "text",
    toolsAvailable: false,
    text: "Final: PASS",
  })
  const result = await runtime.reviewDeliverable({ ...session, ...draft })
  expect(result).toMatchObject({ ok: false, stale: true, status: "unknown" })
  expect(JSON.parse(artifacts.get(draft.checkpointId!)!.content).status).toBe("needs-review")
})

it.each(["deliverable", "review", "task-inputs", "checkpoint"] as const)(
  "cancels %s creation while the host resolves its chat",
  async (step) => {
    const { artifacts, createArtifact, ctx, dispatchSubagent, openArtifact } = makeContext()
    const runtime = createWorkRuntime(ctx)
    const controller = new AbortController()
    const execution = { sessionId: "session-1", signal: controller.signal }
    if (step === "review") artifacts.set("source-1", makeArtifact({ id: "source-1" }))
    if (step === "checkpoint")
      createArtifact.mockImplementationOnce(createArtifact.getMockImplementation()!)
    createArtifact.mockImplementationOnce(async (options) => {
      await Promise.resolve()
      controller.abort()
      ;(options as { signal?: AbortSignal }).signal?.throwIfAborted()
      return "unexpected"
    })
    const run =
      step === "review"
        ? runtime.reviewDeliverable({ artifactId: "source-1" }, execution)
        : step === "task-inputs"
          ? runtime.runParallel({ tasks: [{ role: "analyst", prompt: "Review" }] }, execution)
          : runtime.createDeliverable({
              kind: "report",
              title: "Report",
              content: "Contents",
              goal: "Decide",
              ...execution,
            })
    await expect(run).rejects.toMatchObject({ name: "AbortError" })
    for (const [options] of createArtifact.mock.calls) expect(options).toMatchObject(execution)
    expect(openArtifact).not.toHaveBeenCalled()
    if (step === "task-inputs") expect(dispatchSubagent).not.toHaveBeenCalled()
  }
)
