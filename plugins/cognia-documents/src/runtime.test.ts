jest.mock("./docx", () => ({
  exportDocx: jest.fn(async () => Uint8Array.from([1, 2, 3])),
  importDocx: jest.fn(),
  validateDocxRoundTrip: jest.fn(async () => ({ valid: true, text: "Hello", issues: [] })),
}))

import type { Artifact, ExportResult } from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"
import { createDocumentTools } from "./tools"
import { exportDocx, importDocx, validateDocxRoundTrip } from "./docx"
import { createDocument, DOCUMENT_ARTIFACT_KIND } from "./model"
import { createDocumentsRuntime, normalizeDocxName } from "./runtime"

const EN = manifestJson.i18n.locales.en as Record<string, string>
const translate = (key: string) => EN[key] ?? key

interface VersionRow {
  id: string
  artifactId: string
  title: string
  content: string
  version: number
  createdAt: Date
}

function makeCtx() {
  const artifacts = new Map<string, Artifact>()
  const versions = new Map<string, VersionRow[]>()
  const save = jest.fn(
    async (): Promise<{
      saved: boolean
      platform?: "desktop" | "mobile" | "web"
      location?: string
    }> => ({
      saved: true,
      platform: "desktop",
    })
  )
  const exportSession = jest.fn(async (): Promise<ExportResult> => ({
    success: true,
    blob: new Blob([Uint8Array.from([9, 8, 7])]),
    filename: "chat.docx",
  }))
  const ctx = {
    pluginId: "cognia-documents",
    artifact: {
      createArtifact: jest.fn(async (input: { title: string; content: string }) => {
        artifacts.set("d1", {
          id: "d1",
          sessionId: "",
          messageId: "",
          type: "document",
          title: input.title,
          content: input.content,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            plugin: {
              kind: DOCUMENT_ARTIFACT_KIND,
              schemaVersion: 1,
              ownerPluginId: "cognia-documents",
            },
          },
        })
        return "d1"
      }),
      getArtifact: (id: string) => artifacts.get(id) ?? null,
      updateArtifact: (_id: string, update: { content?: string; title?: string }) => {
        const current = artifacts.get("d1")!
        versions.set("d1", [
          ...(versions.get("d1") ?? []),
          {
            id: `v${current.version}`,
            artifactId: "d1",
            title: current.title,
            content: current.content,
            version: current.version,
            createdAt: current.updatedAt,
          },
        ])
        const next = {
          ...current,
          content: update.content ?? current.content,
          title: update.title ?? current.title,
          version: current.version + 1,
        }
        artifacts.set("d1", next)
        return next
      },
      openArtifact: jest.fn(),
      listVersions: (id: string) => versions.get(id) ?? [],
      restoreVersion: (id: string, versionId: string) => {
        const snapshot = (versions.get(id) ?? []).find((v) => v.id === versionId)
        if (!snapshot) throw new Error("Version not found")
        const current = artifacts.get(id)!
        const next = { ...current, content: snapshot.content, version: current.version + 1 }
        artifacts.set(id, next)
        return next
      },
    },
    files: {
      save,
      readAttachment: jest.fn(async () => ({
        id: "h1",
        name: "in.docx",
        mimeType: "application/octet-stream",
        size: 3,
        bytes: Uint8Array.from([1, 2, 3]),
      })),
    },
    export: { exportSession },
    i18n: { t: translate },
  } as never
  return { ctx, artifacts, versions, save, exportSession }
}

it("creates, edits, validates, and exports a document artifact", async () => {
  const { ctx, artifacts, save } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await expect(runtime.create({ title: "Brief", text: "Hello" })).resolves.toMatchObject({
    artifactId: "d1",
  })
  await expect(
    runtime.apply({
      artifactId: "d1",
      expectedVersion: 1,
      operations: [{ op: "appendParagraph", text: "World" }],
    })
  ).resolves.toMatchObject({ version: 2 })
  await expect(runtime.validate("d1")).resolves.toMatchObject({ ok: true })
  await expect(runtime.exportDocx("d1")).resolves.toMatchObject({
    ok: true,
    saved: true,
    platform: "desktop",
    filename: "Brief.docx",
    message: expect.stringContaining("save dialog"),
  })
  const imported = JSON.parse(artifacts.get("d1")!.content)
  imported.importedFeatures = ["tracked-changes"]
  artifacts.get("d1")!.content = JSON.stringify(imported)
  save.mockClear()
  await expect(runtime.exportDocx("d1")).resolves.toMatchObject({
    ok: false,
    requiresConfirmation: true,
    unsupportedFeatures: ["tracked-changes"],
    error: expect.stringContaining("allowUnsupportedFeatureLoss"),
  })
  expect(save).not.toHaveBeenCalled()
  await expect(runtime.exportDocx("d1", undefined, true)).resolves.toMatchObject({ ok: true })
  expect(save).toHaveBeenCalled()
})

it("never commits a cancelled creation and keeps a committed document on later cancellation", async () => {
  const { ctx, artifacts } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await expect(runtime.create({ title: "No", signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(artifacts.size).toBe(0)
  const controller = new AbortController()
  const pending = runtime.create({ title: "Yes", signal: controller.signal })
  controller.abort()
  expect(await pending).toMatchObject({ ok: true, artifactId: "d1" })
  expect(artifacts.get("d1")?.title).toBe("Yes")
})

it("marks tool-created artifacts as not user-initiated", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Brief" })
  const createArtifact = (ctx as unknown as { artifact: { createArtifact: jest.Mock } }).artifact
    .createArtifact
  expect(createArtifact.mock.calls[0][0].metadata).toMatchObject({
    sourceOrigin: "tool",
    userInitiated: false,
  })
})

it("imports DOCX with localized progress and importer labels", async () => {
  const { ctx } = makeCtx()
  jest.mocked(importDocx).mockResolvedValueOnce(createDocument("Imported"))
  const runtime = createDocumentsRuntime(ctx)
  const reportProgress = jest.fn()
  await expect(runtime.importDocx({ handle: "h1" }, { reportProgress })).resolves.toMatchObject({
    ok: true,
    artifactId: "d1",
  })
  expect(reportProgress).toHaveBeenCalledWith(10, "Reading DOCX file")
  expect(reportProgress).toHaveBeenCalledWith(40, "Parsing DOCX structure")
  expect(importDocx).toHaveBeenCalledWith(
    expect.any(Uint8Array),
    "in.docx",
    { emptyComment: "(empty comment)", unknownAuthor: "Unknown", untitled: "Document" },
    undefined
  )
})

it("hands a caller-chosen title to the importer, which keeps the file's own Title as content", async () => {
  const { ctx } = makeCtx()
  jest.mocked(importDocx).mockResolvedValueOnce(createDocument("Q3 review"))
  const runtime = createDocumentsRuntime(ctx)
  await runtime.importDocx({ handle: "h1", title: "Q3 review" })
  expect(importDocx).toHaveBeenLastCalledWith(
    expect.any(Uint8Array),
    "in.docx",
    expect.any(Object),
    "Q3 review"
  )
})

it("tells the model where a mobile export landed and when the user cancelled", async () => {
  const { ctx, save } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Plan", text: "x" })
  save.mockResolvedValueOnce({
    saved: true,
    platform: "mobile",
    location: "file:///Documents/cognia/exports/plan.docx",
  })
  await expect(runtime.exportDocx("d1", "plan")).resolves.toMatchObject({
    ok: true,
    platform: "mobile",
    location: "file:///Documents/cognia/exports/plan.docx",
    message: expect.stringContaining("Documents/cognia/exports"),
  })
  save.mockResolvedValueOnce({ saved: false })
  await expect(runtime.exportDocx("d1", "plan")).resolves.toMatchObject({
    ok: false,
    cancelled: true,
    saved: false,
  })
})

it("propagates setTitle to the artifact title", async () => {
  const { ctx, artifacts } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Old", text: "x" })
  await runtime.apply({
    artifactId: "d1",
    expectedVersion: 1,
    operations: [{ op: "setTitle", title: "Renamed" }],
  })
  expect(artifacts.get("d1")!.title).toBe("Renamed")
})

it("lists and restores artifact versions", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "v1 text" })
  await runtime.apply({
    artifactId: "d1",
    expectedVersion: 1,
    operations: [{ op: "replaceText", blockId: "b1", text: "v2 text" }],
  })
  const list = await runtime.listVersions("d1")
  expect(list).toMatchObject({ ok: true, currentVersion: 2 })
  expect(list.versions).toHaveLength(1)
  expect(list.versions[0]).toMatchObject({ versionId: "v1", version: 1 })
  const restored = await runtime.restoreVersion({
    artifactId: "d1",
    versionId: "v1",
    expectedVersion: 2,
  })
  expect(restored.summary.outline[0]).toMatchObject({ id: "b1", text: "v1 text" })
  expect(restored.version).toBe(3)
  expect(() =>
    runtime.restoreVersion({ artifactId: "d1", versionId: "missing", expectedVersion: 3 })
  ).toThrow("version not found")
})

it("exports a session transcript through the export API and save dialog", async () => {
  const { ctx, save, exportSession } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  const result = await runtime.exportTranscript({ sessionId: "s1" })
  expect(exportSession).toHaveBeenCalledWith("s1", { format: "docx" })
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: "chat.docx" }))
  expect(result).toMatchObject({ ok: true, filename: "chat.docx", byteLength: 3 })
})

it("surfaces transcript export failures", async () => {
  const { ctx, exportSession } = makeCtx()
  exportSession.mockResolvedValueOnce({ success: false, error: "denied" })
  const runtime = createDocumentsRuntime(ctx)
  await expect(runtime.exportTranscript({ sessionId: "s1" })).resolves.toMatchObject({
    ok: false,
    error: "denied",
  })
})

it("stops before reopening a DOCX when generation outlasts the tool", async () => {
  const { ctx, save } = makeCtx()
  await createDocumentsRuntime(ctx).create({ title: "Plan", text: "x" })
  const control = new AbortController()
  jest.mocked(validateDocxRoundTrip).mockClear()
  jest.mocked(exportDocx).mockImplementationOnce(async () => {
    await Promise.resolve()
    control.abort()
    return Uint8Array.of(1)
  })
  const tool = createDocumentTools(ctx)[6]
  await expect(
    tool.execute({ artifactId: "d1" }, { config: {}, signal: control.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(validateDocxRoundTrip).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

it("skips saving a DOCX if the last progress callback cancels the tool", async () => {
  const { ctx, save } = makeCtx()
  await createDocumentsRuntime(ctx).create({ title: "Plan", text: "x" })
  const control = new AbortController()
  const tool = createDocumentTools(ctx)[6]
  await expect(
    tool.execute(
      { artifactId: "d1" },
      {
        config: {},
        signal: control.signal,
        reportProgress: (percent) => {
          if (percent === 80) control.abort()
        },
      }
    )
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(save).not.toHaveBeenCalled()
})

it.each(["session", "bytes"])("stops a transcript cancelled during %s export", async (stage) => {
  const { ctx, save, exportSession } = makeCtx()
  const control = new AbortController()
  const blob = new Blob()
  const read = jest.spyOn(blob, "arrayBuffer").mockImplementation(async () => {
    await Promise.resolve()
    if (stage === "bytes") control.abort()
    return new ArrayBuffer(1)
  })
  exportSession.mockImplementationOnce(async () => {
    await Promise.resolve()
    if (stage === "session") control.abort()
    return { success: true, blob }
  })
  const tool = createDocumentTools(ctx)[9]
  await expect(
    tool.execute({}, { config: {}, sessionId: "s1", signal: control.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(exportSession).toHaveBeenCalledWith("s1", { format: "docx" })
  expect(read).toHaveBeenCalledTimes(stage === "session" ? 0 : 1)
  expect(save).not.toHaveBeenCalled()
})

it.each([
  ["documents_export_docx", { artifactId: "d1" }, "Plan.docx"],
  ["documents_export_transcript", {}, "chat.docx"],
] as const)("preserves the %s receipt on late cancellation", async (name, args, filename) => {
  const { ctx, save } = makeCtx()
  await createDocumentsRuntime(ctx).create({ title: "Plan", text: "x" })
  const control = new AbortController()
  save.mockImplementationOnce(async () => {
    control.abort()
    return { saved: true, platform: "web", location: "downloads" }
  })
  const tool = createDocumentTools(ctx).find((entry) => entry.name === name)!
  await expect(
    tool.execute(args, { config: {}, sessionId: "s1", signal: control.signal })
  ).resolves.toMatchObject({ ok: true, saved: true, location: "downloads", filename })
  expect(save).toHaveBeenCalledTimes(1)
})

it("aborts long-running operations when the signal fires", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "x" })
  const controller = new AbortController()
  controller.abort()
  await expect(runtime.validate("d1", { signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  })
  await expect(
    runtime.exportDocx("d1", undefined, false, { signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
})

it("normalizes suggested filenames without duplicating .docx", () => {
  expect(normalizeDocxName("report.docx")).toBe("report.docx")
  expect(normalizeDocxName("report")).toBe("report.docx")
  expect(normalizeDocxName("a/b:c")).toBe("a-b-c.docx")
  expect(normalizeDocxName("")).toBe("document.docx")
})

it("builds a document from Markdown and reports what the conversion flattened", async () => {
  const { ctx, artifacts } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  const created = await runtime.create({
    title: "Report",
    markdown:
      "# Findings\n\nRevenue grew **12%** — see [the filing](https://sec.gov).\n\n- one\n- two",
  })
  expect(created).not.toHaveProperty("model")
  expect(created.summary).toMatchObject({
    blockCount: 4,
    blockTypes: { heading: 1, paragraph: 1, "list-item": 2 },
    outline: [
      { id: "b1", type: "heading", level: 1, text: "Findings" },
      { id: "b2", type: "paragraph", text: "Revenue grew 12% — see the filing (https://sec.gov)." },
      { id: "b3", type: "list-item", text: "one" },
      { id: "b4", type: "list-item", text: "two" },
    ],
  })
  expect(created.conversionNotes).toEqual([
    'Links were kept as "text (url)".',
    "Bold, italic, strikethrough, and code-span markers were removed; document text is plain.",
  ])
  expect(
    (ctx as { artifact: { createArtifact: jest.Mock } }).artifact.createArtifact
  ).toHaveBeenCalledWith(
    expect.objectContaining({ metadata: expect.objectContaining({ exportFormats: ["raw"] }) })
  )

  const applied = await runtime.apply({
    artifactId: "d1",
    expectedVersion: 1,
    operations: [{ op: "appendMarkdown", markdown: "> quoted" }],
  })
  expect(applied).toMatchObject({ version: 2, summary: { blockTypes: { quote: 1 } } })
  expect(applied).not.toHaveProperty("conversionNotes")
  expect(JSON.parse(artifacts.get("d1")!.content).blocks.at(-1)).toMatchObject({
    type: "quote",
    text: "quoted",
  })
})

it("reads a document back as Markdown with optional block-id markers", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({
    title: "Memo",
    markdown: "## Scope\n\nText",
    operations: [{ op: "addComment", blockId: "b2", text: "Cite this", author: "Ana" }],
  })
  const read = runtime.readMarkdown("d1")
  expect(read).toMatchObject({
    ok: true,
    version: 1,
    title: "Memo",
    markdown: "## Scope\n\nText",
    comments: [{ blockId: "b2", text: "Cite this", author: "Ana", resolved: false }],
    changes: [],
  })
  expect(runtime.readMarkdown("d1", { blockIds: true }).markdown).toBe(
    "<!-- block:b1 -->\n## Scope\n\n<!-- block:b2 -->\nText"
  )
})

it("refuses a document artifact owned by another plugin", async () => {
  const { ctx, artifacts } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "x" })
  const artifact = artifacts.get("d1")!
  artifacts.set("d1", {
    ...artifact,
    metadata: {
      plugin: { kind: DOCUMENT_ARTIFACT_KIND, schemaVersion: 1, ownerPluginId: "intruder" },
    },
  })
  expect(() => runtime.inspect("d1")).toThrow("not owned by cognia-documents")
})

it("refuses to save a package that did not reopen, with a locale-neutral reason", async () => {
  const { ctx, save } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "x" })
  ;(validateDocxRoundTrip as jest.Mock).mockResolvedValueOnce({
    valid: false,
    text: "",
    issues: ["Comment m1 does not reopen on its block with its text and state."],
  })
  await expect(runtime.exportDocx("d1")).resolves.toMatchObject({
    ok: false,
    reason: "invalid-package",
    error: expect.stringContaining("did not reopen"),
  })
  expect(save).not.toHaveBeenCalled()
})

it("refuses to export a document with validation errors and lists them", async () => {
  const { ctx, artifacts, save } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "x" })
  const artifact = artifacts.get("d1")!
  const model = JSON.parse(artifact.content)
  model.comments.push({ id: "m9", blockId: "gone", text: "orphan", author: "A", resolved: false })
  artifacts.set("d1", { ...artifact, content: JSON.stringify(model) })
  await expect(runtime.exportDocx("d1")).resolves.toMatchObject({
    ok: false,
    findings: [expect.objectContaining({ severity: "error", code: "comment.orphan" })],
  })
  expect(save).not.toHaveBeenCalled()
})

it("reports what Markdown in an edit flattened", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  await runtime.create({ title: "Doc", text: "x" })
  await expect(
    runtime.apply({
      artifactId: "d1",
      expectedVersion: 1,
      operations: [{ op: "insertMarkdown", afterBlockId: "b1", markdown: "See ![chart](c.png)" }],
    })
  ).resolves.toMatchObject({
    version: 2,
    conversionNotes: ["Images were replaced by their alt text."],
  })
})

it("requests artifact review for tool edits and returns the pending receipt unchanged", async () => {
  const { ctx } = makeCtx()
  const { artifactId } = await createDocumentsRuntime(ctx).create({ title: "Notes", text: "First" })
  const api = (ctx as { artifact: import("@cognia/plugin-sdk").PluginArtifactAPI }).artifact
  const current = api.getArtifact(artifactId)!
  const write = jest
    .spyOn(api, "updateArtifact")
    .mockReturnValueOnce({ ...current, staged: "review" })
  jest.mocked(api.openArtifact).mockClear()
  const tool = createDocumentTools(ctx as never).find(
    (entry) => entry.name === "documents_apply_operations"
  )!
  const receipt = await tool.execute(
    { artifactId, expectedVersion: 1, operations: [{ op: "appendParagraph", text: "Proposed" }] },
    { signal: new AbortController().signal } as never
  )
  expect(write).toHaveBeenCalledWith(
    artifactId,
    expect.objectContaining({ agentAuthored: true, expectedVersion: 1 })
  )
  expect(receipt).toMatchObject({ ok: true, artifactId, version: 1, staged: "review" })
  expect(api.openArtifact).not.toHaveBeenCalled()
  expect(api.getArtifact(artifactId)).toEqual(current)
})

it("keeps manual document edits out of the agent review flow", async () => {
  const { ctx } = makeCtx()
  const runtime = createDocumentsRuntime(ctx)
  const { artifactId } = await runtime.create({ title: "Notes" })
  const api = (ctx as { artifact: import("@cognia/plugin-sdk").PluginArtifactAPI }).artifact
  const write = jest.spyOn(api, "updateArtifact")
  const receipt = await runtime.apply({
    artifactId,
    expectedVersion: 1,
    operations: [{ op: "appendParagraph", text: "Manual" }],
  })
  expect(receipt).toMatchObject({ version: 2, staged: "applied" })
  expect(write.mock.calls[0][1].agentAuthored).toBeFalsy()
})

it.each([
  ["create", 0, { title: "Result" }],
  ["import", 1, { handle: "x" }],
] as const)(
  "%s forwards cancellation through the Host's asynchronous owner lookup",
  async (_verb, index, args) => {
    const { ctx } = makeCtx()
    if (index === 1) {
      jest.mocked(importDocx).mockResolvedValueOnce(createDocument("Result", "text"))
    }
    const control = new AbortController()
    const api = (
      ctx as unknown as { artifact: { createArtifact: jest.Mock; openArtifact: jest.Mock } }
    ).artifact
    const commit = jest.fn(() => "should-not-exist")
    api.createArtifact.mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
      await Promise.resolve()
      control.abort()
      options.signal?.throwIfAborted()
      return commit()
    })
    const tool = createDocumentTools(ctx as never)[index]
    await expect(
      tool.execute(args, { sessionId: "chat-a", signal: control.signal } as never)
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(api.createArtifact.mock.calls[0][0].signal).toBe(control.signal)
    expect(commit).not.toHaveBeenCalled()
    expect(api.openArtifact).not.toHaveBeenCalled()
  }
)

describe("history after reactivation", () => {
  async function coldHistory() {
    const { ctx, artifacts } = makeCtx()
    const { artifactId } = await createDocumentsRuntime(ctx).create({ title: "History" })
    const current = artifacts.get(artifactId)!
    const saved = {
      id: "v1",
      artifactId,
      title: "History",
      content: current.content,
      version: 1,
      createdAt: new Date(),
    }
    current.version = 2
    const listVersions = jest.fn(() => [])
    const loadVersions = jest.fn(async (_id: string) => [saved])
    const restoreVersion = jest.fn((_id: string, _version: string, expected: number) => {
      if (current.version !== expected) throw new Error("version conflict")
      return { ...current, version: expected + 1 }
    })
    const api = (ctx as Parameters<typeof createDocumentTools>[0]).artifact
    Object.assign(api, { listVersions, loadVersions, restoreVersion })
    const tools = createDocumentTools(ctx)
    const list = (signal?: AbortSignal) => tools[7].execute({ artifactId }, { signal } as never)
    const restore = (signal?: AbortSignal) =>
      tools[8].execute({ artifactId, versionId: "v1", expectedVersion: 2 }, { signal } as never)
    jest.mocked(api.openArtifact).mockClear()
    return {
      artifactId,
      current,
      saved,
      list,
      restore,
      api,
      listVersions,
      loadVersions,
      restoreVersion,
    }
  }
  it("proposes an agent restore for review and preserves the live version", async () => {
    const f = await coldHistory()
    const before = { ...f.current }
    f.restoreVersion.mockImplementationOnce(
      (_id, _version, expected, options?: { agentAuthored?: boolean }) => {
        if (!options?.agentAuthored) throw new Error("Agent request bypassed review")
        return { ...f.current, version: expected, staged: "review" }
      }
    )
    await expect(f.restore()).resolves.toMatchObject({
      ok: true,
      artifactId: f.artifactId,
      version: 2,
      staged: "review",
    })
    expect(f.current).toEqual(before)
    expect(f.api.openArtifact).not.toHaveBeenCalled()
  })
  it("leaves the preview closed when the revision already matches", async () => {
    const f = await coldHistory()
    f.restoreVersion.mockReturnValueOnce(f.current)
    await expect(f.restore()).resolves.toMatchObject({ version: 2, staged: "unchanged" })
    expect(f.api.openArtifact).not.toHaveBeenCalled()
  })

  it("loads the persisted history independently for listing and restoring with a cold cache", async () => {
    const f = await coldHistory()
    await expect(f.list()).resolves.toMatchObject({
      currentVersion: 2,
      versions: [{ versionId: "v1", version: 1 }],
    })
    await expect(f.restore()).resolves.toMatchObject({ version: 3, staged: "applied" })
    expect(f.api.openArtifact).toHaveBeenCalledWith(f.artifactId)
    expect(f.loadVersions).toHaveBeenCalledTimes(2)
    expect(f.loadVersions).toHaveBeenCalledWith(f.artifactId)
    expect(f.listVersions).not.toHaveBeenCalled()
    expect(f.restoreVersion).toHaveBeenCalledWith(f.artifactId, "v1", 2, { agentAuthored: true })
  })
  it("preserves an empty loaded history without falling back to stale memory", async () => {
    const f = await coldHistory()
    f.loadVersions.mockResolvedValue([])
    Object.assign(f.api, { listVersions: jest.fn(() => [f.saved]) })
    await expect(f.list()).resolves.toMatchObject({ versions: [] })
    await expect(f.restore()).rejects.toThrow("version not found")
    expect(f.restoreVersion).not.toHaveBeenCalled()
  })
  it.each(["list", "restore"] as const)(
    "stops %s on cancellation before or during history loading",
    async (action) => {
      const f = await coldHistory()
      await expect(f[action](AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" })
      expect(f.loadVersions).not.toHaveBeenCalled()
      const control = new AbortController()
      f.loadVersions.mockImplementationOnce(async () => {
        control.abort()
        return [f.saved]
      })
      await expect(f[action](control.signal)).rejects.toMatchObject({ name: "AbortError" })
      expect(f.restoreVersion).not.toHaveBeenCalled()
      expect(f.api.openArtifact).not.toHaveBeenCalled()
    }
  )
  it.each(["list", "restore"] as const)(
    "rejects %s for a foreign version or a failed load",
    async (action) => {
      const f = await coldHistory()
      f.loadVersions.mockResolvedValueOnce([{ ...f.saved, artifactId: "other" }])
      await expect(f[action]()).rejects.toThrow(/different artifact/)
      f.loadVersions.mockRejectedValueOnce(new Error("history unavailable"))
      await expect(f[action]()).rejects.toThrow("history unavailable")
      expect(f.listVersions).not.toHaveBeenCalled()
      expect(f.restoreVersion).not.toHaveBeenCalled()
    }
  )
  it("keeps the caller's expected version if another edit lands during loading", async () => {
    const f = await coldHistory()
    f.loadVersions.mockImplementationOnce(async () => {
      f.current.version = 3
      return [f.saved]
    })
    await expect(f.restore()).rejects.toThrow("version conflict")
    expect(f.restoreVersion).toHaveBeenCalledWith(f.artifactId, "v1", 2, { agentAuthored: true })
    expect(f.api.openArtifact).not.toHaveBeenCalled()
  })
  it("checks ownership again after the history read", async () => {
    const f = await coldHistory()
    f.loadVersions.mockImplementationOnce(async () => {
      f.current.metadata!.plugin!.ownerPluginId = "other"
      return [f.saved]
    })
    await expect(f.restore()).rejects.toThrow("not owned")
    expect(f.restoreVersion).not.toHaveBeenCalled()
  })
})
