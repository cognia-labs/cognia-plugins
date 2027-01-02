import type { Artifact } from "@cognia/plugin-sdk"
import type { PluginArtifactAPI } from "@cognia/plugin-sdk"
import type { BuiltInSkillResult } from "@cognia/plugin-sdk"

type ArtifactVersion = ReturnType<PluginArtifactAPI["listVersions"]>[number]
import manifestJson from "../plugin.json"
import { createOfficeTools } from "./tools"

jest.mock("./xlsx", () => {
  const actual = jest.requireActual("./xlsx")
  return { ...actual, validateXlsxPackage: jest.fn(actual.validateXlsxPackage) }
})

import { createOfficeRuntime, normalizeXlsxName, type OfficePluginContext } from "./runtime"
import { createWorkbook, WORKBOOK_ARTIFACT_KIND } from "./model"
import { exportWorkbookXlsx, validateXlsxPackage, XLSX_MIME } from "./xlsx"

function context() {
  const artifacts = new Map<string, Artifact>()
  const createArtifact = jest.fn(
    async (input: Parameters<PluginArtifactAPI["createArtifact"]>[0]) => {
      const id = `artifact-${artifacts.size + 1}`
      artifacts.set(id, {
        id,
        sessionId: input.sessionId ?? "",
        messageId: input.messageId ?? "",
        type: "code",
        title: input.title,
        content: input.content,
        language: input.language,
        version: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {
          ...input.metadata,
          plugin: {
            kind: input.kind!,
            schemaVersion: input.schemaVersion!,
            ownerPluginId: "cognia-office",
          },
        },
      })
      return id
    }
  )
  const versions = new Map<string, ArtifactVersion[]>()
  const updateArtifact = jest.fn(
    (id: string, update: Parameters<PluginArtifactAPI["updateArtifact"]>[1]) => {
      const source = artifacts.get(id)!
      if (update.expectedVersion !== source.version)
        throw new Error(`artifact version conflict for ${id}`)
      versions.set(id, [
        ...(versions.get(id) ?? []),
        {
          id: `${id}-v${source.version}`,
          artifactId: id,
          title: source.title,
          content: source.content,
          version: source.version,
          createdAt: new Date(),
        },
      ])
      const next = {
        ...source,
        title: update.title ?? source.title,
        content: update.content ?? source.content,
        version: source.version + 1,
      }
      artifacts.set(id, next)
      return next
    }
  )
  const listVersions = jest.fn((id: string) => versions.get(id) ?? [])
  const restoreVersion = jest.fn((id: string, versionId: string, expectedVersion: number) => {
    const snapshot = (versions.get(id) ?? []).find((version) => version.id === versionId)!
    return updateArtifact(id, { content: snapshot.content, expectedVersion })
  })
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
  const en = manifestJson.i18n.locales.en as Record<string, string>
  const invokeBuiltIn = jest.fn(
    async (
      _skillId: string,
      _args: Record<string, unknown>,
      _options: { sessionId: string; signal?: AbortSignal }
    ): Promise<BuiltInSkillResult> => ({
      status: "ok",
      data: { spreadsheetToken: "sht-1" },
    })
  )
  const ctx = {
    pluginId: "cognia-office",
    artifact: {
      createArtifact,
      updateArtifact,
      getArtifact: (id: string) => artifacts.get(id) ?? null,
      openArtifact: jest.fn(),
      listVersions,
      restoreVersion,
    },
    files: { save, open: jest.fn(), readAttachment: jest.fn() },
    skills: { invokeBuiltIn, listBuiltIns: jest.fn() },
    i18n: { t: (key: string) => en[key] ?? key },
  } as unknown as OfficePluginContext
  return { artifacts, createArtifact, ctx, invokeBuiltIn, save, updateArtifact }
}

it("creates, inspects, atomically edits, validates, and exports a native workbook", async () => {
  const { ctx, save, updateArtifact } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Reconciliation",
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "A1", value: { type: "string", value: "Trade" } },
    ],
    sessionId: "s1",
  })
  expect(created.artifactId).toBe("artifact-1")
  expect(ctx.artifact.getArtifact(created.artifactId)?.metadata?.plugin?.kind).toBe(
    WORKBOOK_ARTIFACT_KIND
  )
  expect(runtime.inspect(created.artifactId)).toMatchObject({
    version: 1,
    sheets: [{ cellCount: 1 }],
  })

  const edited = await runtime.applyOperations({
    artifactId: created.artifactId,
    expectedVersion: 1,
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "B1", value: { type: "number", value: 10 } },
    ],
  })
  expect(edited.version).toBe(2)
  expect(updateArtifact).toHaveBeenCalledWith(
    created.artifactId,
    expect.objectContaining({ expectedVersion: 1 })
  )
  expect(runtime.validate(created.artifactId).ok).toBe(true)
  await expect(runtime.exportXlsx(created.artifactId, "recon.xlsx")).resolves.toMatchObject({
    ok: true,
    saved: true,
    filename: "recon.xlsx",
    message: expect.stringContaining("save dialog"),
    byteLength: expect.any(Number),
  })
  expect((ctx.artifact.createArtifact as jest.Mock).mock.calls[0][0].metadata).toMatchObject({
    sourceOrigin: "tool",
    userInitiated: false,
  })
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ suggestedName: "recon.xlsx", bytes: expect.any(Uint8Array) })
  )
})

it("syncs all workbook sheets through the allowlisted Lark built-in seam", async () => {
  const { ctx, invokeBuiltIn } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Inventory" })
  await expect(runtime.syncLark(created.artifactId, "s1")).resolves.toMatchObject({ ok: true })
  expect(invokeBuiltIn).toHaveBeenCalledWith(
    "lark.sheets.create",
    expect.objectContaining({ title: "Inventory", sheets: [{ title: "Sheet1", values: [] }] }),
    expect.objectContaining({ sessionId: "s1" })
  )
  expect(invokeBuiltIn.mock.calls[0][1]).not.toHaveProperty("folderToken")

  await runtime.syncLark(created.artifactId, "s1", { folderToken: "fld-2" })
  expect(invokeBuiltIn).toHaveBeenLastCalledWith(
    "lark.sheets.create",
    expect.objectContaining({ title: "Inventory", folderToken: "fld-2" }),
    expect.objectContaining({ sessionId: "s1" })
  )
})

it("requires explicit acknowledgement before exporting unsupported imported features", async () => {
  const { artifacts, ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Legacy workbook" })
  const artifact = artifacts.get(created.artifactId)!
  const workbook = JSON.parse(artifact.content)
  workbook.unsupportedFeatures = ["Pivot tables cannot be preserved losslessly."]
  artifacts.set(created.artifactId, { ...artifact, content: JSON.stringify(workbook) })

  await expect(runtime.exportXlsx(created.artifactId)).resolves.toMatchObject({
    ok: false,
    requiresConfirmation: true,
    unsupportedFeatures: ["Pivot tables cannot be preserved losslessly."],
    error: expect.stringContaining("allowUnsupportedFeatureLoss"),
  })
  expect(save).not.toHaveBeenCalled()
  await expect(runtime.exportXlsx(created.artifactId, undefined, true)).resolves.toMatchObject({
    ok: true,
  })
})

it("creates a workbook from delimited content and chooses a safe default filename", async () => {
  const { ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Quarter:One/Two",
    content: "SKU,Qty\nA-1,4",
  })
  expect(created).not.toHaveProperty("workbook")
  expect(created.summary.sheets[0]).toMatchObject({ usedRange: "A1:B2", cellCount: 4 })
  expect(runtime.readRange(created.artifactId).sheets[0]).toMatchObject({
    rows: [
      ["SKU", "Qty"],
      ["A-1", 4],
    ],
  })
  await runtime.exportXlsx(created.artifactId)
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      suggestedName: "Quarter-One-Two.xlsx",
      mimeType: XLSX_MIME,
    })
  )
})

it("reports where a mobile export landed, and a cancelled save as not written", async () => {
  const { ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Mobile" })
  save.mockResolvedValueOnce({
    saved: true,
    platform: "mobile",
    location: "file:///Documents/cognia/exports/Mobile.xlsx",
  })
  await expect(runtime.exportXlsx(created.artifactId)).resolves.toMatchObject({
    ok: true,
    platform: "mobile",
    location: "file:///Documents/cognia/exports/Mobile.xlsx",
    message: expect.stringContaining("Documents/cognia/exports"),
  })
  save.mockResolvedValueOnce({ saved: false })
  await expect(runtime.exportXlsx(created.artifactId)).resolves.toMatchObject({
    ok: false,
    saved: false,
    cancelled: true,
  })
})

it("normalizes model-supplied export names", () => {
  expect(normalizeXlsxName("q3/report")).toBe("q3-report.xlsx")
  expect(normalizeXlsxName("report.XLSX")).toBe("report.xlsx")
  expect(normalizeXlsxName("")).toBe("workbook.xlsx")
})

it("imports from authorized attachments and from the picker, including cancellation", async () => {
  const first = context()
  const bytes = await exportWorkbookXlsx(createWorkbook("Imported", "Data"))
  const file = {
    id: "file-1",
    name: "imported.xlsx",
    mimeType: XLSX_MIME,
    size: bytes.byteLength,
    bytes,
  }
  ;(first.ctx.files.readAttachment as jest.Mock).mockResolvedValue(file)
  await expect(
    createOfficeRuntime(first.ctx).importXlsx({ handle: "attachment-1", title: "Named" })
  ).resolves.toMatchObject({ ok: true, summary: { title: "Named" }, findings: [] })
  expect(first.ctx.files.readAttachment).toHaveBeenCalledWith("attachment-1")

  const second = context()
  ;(second.ctx.files.open as jest.Mock).mockResolvedValue([file])
  await expect(createOfficeRuntime(second.ctx).importXlsx({})).resolves.toMatchObject({ ok: true })
  expect(second.ctx.files.open).toHaveBeenCalledWith({
    accept: [".xlsx", XLSX_MIME],
    maxBytes: 50 * 1024 * 1024,
  })

  const cancelled = context()
  ;(cancelled.ctx.files.open as jest.Mock).mockResolvedValue([])
  await expect(createOfficeRuntime(cancelled.ctx).importXlsx({})).resolves.toEqual({
    ok: false,
    cancelled: true,
  })
})

it("rejects missing, foreign, and invalid workbook artifacts", async () => {
  const { artifacts, ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  expect(() => runtime.inspect("missing")).toThrow("not found")

  artifacts.set("foreign", {
    id: "foreign",
    sessionId: "",
    messageId: "",
    type: "code",
    title: "foreign",
    content: "{}",
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  expect(() => runtime.inspect("foreign")).toThrow("not a Cognia Office workbook")

  const created = await runtime.create({ title: "Invalid" })
  const artifact = artifacts.get(created.artifactId)!
  artifacts.set(created.artifactId, {
    ...artifact,
    content: JSON.stringify({ ...JSON.parse(artifact.content), title: "" }),
  })
  expect(() => runtime.validate(created.artifactId)).toThrow("title.empty")
  await expect(runtime.exportXlsx(created.artifactId)).rejects.toThrow("title.empty")
  expect(save).not.toHaveBeenCalled()
})

it("returns a fail-closed Lark result and serializes formulas and sparse columns", async () => {
  const { ctx, invokeBuiltIn } = context()
  invokeBuiltIn.mockResolvedValueOnce({
    status: "error",
    message: "missing command",
  })
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Lark sync",
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "A1", value: { type: "number", formula: "1+1" } },
      { op: "setCell", sheet: "Sheet1", cell: "AA2", value: { type: "string", value: "far" } },
    ],
  })
  await expect(runtime.syncLark(created.artifactId, "s1")).resolves.toMatchObject({
    ok: false,
    result: { status: "error" },
  })
  const [, args, options] = invokeBuiltIn.mock.calls[0]
  const sheets = (args as { sheets: Array<{ values: unknown[][] }> }).sheets
  expect(sheets[0].values[0][0]).toBe("=1+1")
  expect(sheets[0].values[1][26]).toBe("far")
  expect(options).toEqual({ sessionId: "s1", signal: undefined })
})

it("separates the workbook read extent from the supplied review text window", async () => {
  const runtime = createOfficeRuntime(context().ctx)
  const { artifactId } = await runtime.create({
    title: "Book",
    content: "Key,Amount\n001,12\n002,34",
  })
  const end = "## Sheet1 (A1:B3)\nKey\tAmount\n001\t12".length
  const result = runtime.readRange(artifactId, { format: "text", textWindow: { start: 0, end } })
  expect(result).toMatchObject({
    truncated: false,
    sheets: [{ range: "A1:B2", readRange: "A1:B3", truncated: true, unreadRanges: ["A3:B3"] }],
  })
})

it("reads cells as a grid or as text for prompts", async () => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Read",
    operations: [
      {
        op: "setRange",
        sheet: "Sheet1",
        range: "A1:B2",
        values: [
          [
            { type: "string", value: "Qty" },
            { type: "string", value: "Double" },
          ],
          [
            { type: "number", value: 2 },
            { type: "number", value: 4, formula: "A2*2" },
          ],
        ],
      },
    ],
  })
  expect(runtime.readRange(created.artifactId, { sheet: "Sheet1", range: "B2" })).toMatchObject({
    ok: true,
    version: 1,
    truncated: false,
    sheets: [{ range: "B2", rows: [[4]], formulas: { B2: "=A2*2" } }],
  })
  const text = runtime.readRange(created.artifactId, { format: "text" })
  expect(text).toMatchObject({
    text: "## Sheet1 (A1:B2)\nQty\tDouble\n2\t4\n\nFormulas:\nB2: =A2*2",
  })
  expect(text.sheets[0]).not.toHaveProperty("rows")
  expect(() =>
    runtime.readRange(created.artifactId, { format: "csv" as unknown as "text" })
  ).toThrow("invalid format")
})

it("lists and restores workbook versions, refusing unknown snapshots", async () => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "History" })
  await runtime.applyOperations({
    artifactId: created.artifactId,
    expectedVersion: 1,
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "A1", value: { type: "string", value: "v2" } },
    ],
    changeDescription: "Fill A1",
  })
  const listed = await runtime.listVersions(created.artifactId)
  expect(listed).toMatchObject({
    ok: true,
    currentVersion: 2,
    versions: [{ versionId: "artifact-1-v1", version: 1, title: "History" }],
  })
  const restored = await runtime.restoreVersion({
    artifactId: created.artifactId,
    versionId: "artifact-1-v1",
    expectedVersion: 2,
  })
  expect(restored).toMatchObject({ ok: true, version: 3, summary: { sheets: [{ cellCount: 0 }] } })
  expect(ctx.artifact.openArtifact).toHaveBeenLastCalledWith(created.artifactId)
  expect(() =>
    runtime.restoreVersion({
      artifactId: created.artifactId,
      versionId: "nope",
      expectedVersion: 3,
    })
  ).toThrow("version not found")
})

it("returns summaries and findings from edits instead of the workbook payload", async () => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Edits" })
  expect(created).toMatchObject({ version: 1, findings: [] })
  const edited = await runtime.applyOperations({
    artifactId: created.artifactId,
    expectedVersion: 1,
    operations: [{ op: "merge", sheet: "Sheet1", range: "A1:B1" }],
  })
  expect(edited).not.toHaveProperty("workbook")
  expect(edited.summary.sheets[0]).toMatchObject({ usedRange: "A1:B1", merges: 1 })
})

it("derives formula values on create and on every edit, reporting the recalculation", async () => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Totals",
    operations: [
      {
        op: "setRange",
        sheet: "Sheet1",
        range: "A1:A3",
        values: [
          [{ type: "number", value: 2 }],
          [{ type: "number", value: 3 }],
          // The asserted value is wrong; the stored one must be the computed 5.
          [{ type: "number", formula: "=SUM(A1:A2)", value: 999 }],
        ],
      },
    ],
  })
  expect(created.recalculation).toMatchObject({ status: "complete", evaluated: 1, errorCount: 0 })
  expect(runtime.readRange(created.artifactId, { sheet: "Sheet1", range: "A3" })).toMatchObject({
    sheets: [{ rows: [[5]] }],
  })

  const edited = await runtime.applyOperations({
    artifactId: created.artifactId,
    expectedVersion: 1,
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "A1", value: { type: "number", value: 10 } },
      { op: "setCell", sheet: "Sheet1", cell: "B1", value: { type: "number", formula: "A3/0" } },
    ],
  })
  expect(edited.recalculation).toMatchObject({
    status: "complete",
    errorCount: 1,
    errorCells: [{ sheet: "Sheet1", cell: "B1", error: "#DIV/0!" }],
  })
  expect(runtime.readRange(created.artifactId, { sheet: "Sheet1", range: "A3:B3" })).toMatchObject({
    sheets: [{ rows: [[13, null]] }],
  })
})

it("refuses a workbook artifact that another plugin owns", async () => {
  const { artifacts, ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Owned" })
  const artifact = artifacts.get(created.artifactId)!
  artifacts.set(created.artifactId, {
    ...artifact,
    metadata: {
      ...artifact.metadata,
      plugin: { kind: WORKBOOK_ARTIFACT_KIND, schemaVersion: 1, ownerPluginId: "other" },
    },
  })
  expect(() => runtime.inspect(created.artifactId)).toThrow("not owned by cognia-office")
})

it("refuses to save a generated package that does not reopen", async () => {
  const { ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({ title: "Broken writer" })
  ;(validateXlsxPackage as jest.Mock).mockResolvedValueOnce(false)
  await expect(runtime.exportXlsx(created.artifactId)).resolves.toMatchObject({
    ok: false,
    reason: "invalid-package",
    error: expect.stringContaining("did not reopen"),
  })
  expect(save).not.toHaveBeenCalled()
})

describe("a call the host gave up on (timeout or cancel) commits nothing afterwards", () => {
  /** A file read that finishes only after the host has aborted the call. */
  async function lateImport(abortDuringRead: boolean) {
    const harness = context()
    const bytes = await exportWorkbookXlsx(createWorkbook("Imported", "Data"))
    const controller = new AbortController()
    ;(harness.ctx.files.readAttachment as jest.Mock).mockImplementation(async () => {
      if (abortDuringRead) controller.abort(new DOMException("timed out", "TimeoutError"))
      return { id: "f", name: "late.xlsx", mimeType: XLSX_MIME, size: bytes.byteLength, bytes }
    })
    const result = createOfficeRuntime(harness.ctx).importXlsx({
      handle: "attachment-1",
      signal: controller.signal,
    })
    return { harness, result }
  }

  it("does not create an artifact for an import that finishes late, and a retry creates one", async () => {
    const late = await lateImport(true)
    await expect(late.result).rejects.toMatchObject({ name: "TimeoutError" })
    expect(late.harness.createArtifact).not.toHaveBeenCalled()

    const retry = await lateImport(false)
    await expect(retry.result).resolves.toMatchObject({ ok: true })
    expect(retry.harness.createArtifact).toHaveBeenCalledTimes(1)
  })

  it("does not open a save for an export whose generation finished late", async () => {
    const { ctx, save } = context()
    const runtime = createOfficeRuntime(ctx)
    const created = await runtime.create({ title: "Book" })
    const controller = new AbortController()
    jest.mocked(validateXlsxPackage).mockImplementationOnce(async () => {
      controller.abort(new DOMException("timed out", "TimeoutError"))
      return true
    })
    await expect(
      runtime.exportXlsx(created.artifactId, undefined, false, controller.signal)
    ).rejects.toMatchObject({ name: "TimeoutError" })
    expect(save).not.toHaveBeenCalled()
  })

  it("does not land a create or an edit whose recalculation finished late", async () => {
    const { ctx, createArtifact, updateArtifact } = context()
    const runtime = createOfficeRuntime(ctx)
    const aborted = AbortSignal.abort(new DOMException("timed out", "TimeoutError"))
    await expect(runtime.create({ title: "Late", signal: aborted })).rejects.toMatchObject({
      name: "TimeoutError",
    })
    expect(createArtifact).not.toHaveBeenCalled()

    const created = await runtime.create({ title: "Book" })
    await expect(
      runtime.applyOperations({
        artifactId: created.artifactId,
        expectedVersion: 1,
        operations: [{ op: "addSheet", title: "Late" }],
        signal: aborted,
      })
    ).rejects.toMatchObject({ name: "TimeoutError" })
    expect(updateArtifact).not.toHaveBeenCalled()
  })
})

it("reopens a workbook in memory without a save dialog", async () => {
  const { ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({
    title: "Test",
    content: "ID,Count\n123,1",
    columnTypes: ["text"],
  })
  expect(runtime.readRange(artifactId).sheets[0]).toMatchObject({
    rows: [
      ["ID", "Count"],
      ["123", 1],
    ],
  })
  expect(await runtime.validatePackage(artifactId)).toMatchObject({ ok: true, reopened: true })
  expect(save).not.toHaveBeenCalled()
})

it.each(["auto", "number"] as const)("sums grouped decimals in %s columns", async (mode) => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const created = await runtime.create({
    title: "Sales",
    content: 'Price,Total\n"1,234.56",=SUM(A2:A3)\n25,',
    columnTypes: [mode],
  })
  expect(runtime.readRange(created.artifactId).sheets[0]).toMatchObject({
    rows: [
      ["Price", "Total"],
      [1234.56, 1259.56],
      [25, null],
    ],
  })
  expect(created.recalculation).toMatchObject({ status: "complete", errorCount: 0 })
})

it("keeps package integrity separate from formula validity", async () => {
  const { ctx } = context()
  const runtime = createOfficeRuntime(ctx)
  const broken = await runtime.create({ title: "Errors", content: "Name,Value\nRatio,=1/0" })
  expect(await runtime.validatePackage(broken.artifactId)).toMatchObject({
    ok: false,
    reopened: true,
    recalculation: { errorCount: 1 },
  })
})

it("requests artifact review for tool edits and returns the pending receipt unchanged", async () => {
  const { ctx } = context()
  const { artifactId } = await createOfficeRuntime(ctx).create({ title: "Budget" })
  const api = (ctx as { artifact: import("@cognia/plugin-sdk").PluginArtifactAPI }).artifact
  const current = api.getArtifact(artifactId)!
  const write = jest
    .spyOn(api, "updateArtifact")
    .mockReturnValueOnce({ ...current, staged: "review" })
  jest.mocked(api.openArtifact).mockClear()
  const tool = createOfficeTools(ctx as never).find(
    (entry) => entry.name === "office_apply_operations"
  )!
  const receipt = await tool.execute(
    { artifactId, expectedVersion: 1, operations: [{ op: "addSheet", title: "Proposed" }] },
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

it("keeps manual cell edits out of the agent review flow", async () => {
  const { ctx, updateArtifact } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({ title: "Budget" })
  const receipt = await runtime.applyOperations({
    artifactId,
    expectedVersion: 1,
    operations: [{ op: "addSheet", title: "Manual" }],
  })
  expect(receipt).toMatchObject({ version: 2, staged: "applied" })
  expect(updateArtifact.mock.calls[0][1].agentAuthored).toBeFalsy()
})

it("blocks exporting a workbook that would discard a merged cell's data", async () => {
  const { ctx, artifacts, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({ title: "Book" })
  const stored = artifacts.get(artifactId)!
  const parsed = JSON.parse(stored.content)
  parsed.sheets[0].merges = ["A1:B1"]
  parsed.sheets[0].cells.B1 = { type: "number", value: 0 }
  stored.content = JSON.stringify(parsed)
  await expect(runtime.exportXlsx(artifactId)).resolves.toMatchObject({
    ok: false,
    findings: [expect.objectContaining({ code: "merge.content", cell: "B1" })],
  })
  expect(save).not.toHaveBeenCalled()
})

it("checks the same workbook model and reopen result for validation and ordinary export", async () => {
  const { ctx, save } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({ title: "Budget" })
  const check = jest.mocked(validateXlsxPackage)
  check.mockClear()
  check.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
  expect(await runtime.validatePackage(artifactId)).toMatchObject({ ok: false, reopened: false })
  expect(await runtime.exportXlsx(artifactId)).toMatchObject({
    ok: false,
    reason: "invalid-package",
  })
  expect(check).toHaveBeenCalledTimes(2)
  expect(check.mock.calls.map(([, workbook]) => workbook?.title)).toEqual(["Budget", "Budget"])
  expect(save).not.toHaveBeenCalled()
})

it("stops before a value-only sync would expose a hidden worksheet", async () => {
  const { artifacts, ctx, invokeBuiltIn } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({
    title: "Budget",
    operations: [{ op: "addSheet", title: "Draft" }],
  })
  const artifact = artifacts.get(artifactId)!
  const workbook = JSON.parse(artifact.content)
  workbook.sheets[1].visibility = "veryHidden"
  artifacts.set(artifactId, { ...artifact, content: JSON.stringify(workbook) })
  expect(await runtime.syncLark(artifactId, "s1")).toMatchObject({
    ok: false,
    reason: "hidden-sheets",
    sheets: ["Draft"],
  })
  expect(invokeBuiltIn).not.toHaveBeenCalled()
})

it("budgets the whole rectangular Lark payload before invoking or allocating a large sparse grid", async () => {
  const { ctx, invokeBuiltIn } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({
    title: "Large",
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "CZ10000", value: { type: "number", value: 9 } },
    ],
  })
  const result = await runtime.syncLark(artifactId, "s1")
  expect(result).toMatchObject({
    ok: false,
    reason: "sync-limit",
    sheet: "Sheet1",
    range: "A1:CZ10000",
    cells: 1040000,
    limit: 100000,
    error: expect.stringMatching(/split/i),
  })
  expect(invokeBuiltIn).not.toHaveBeenCalled()
})

it("checks cancellation and combined sheet limits before Lark sync", async () => {
  const { ctx, invokeBuiltIn } = context()
  const runtime = createOfficeRuntime(ctx)
  const { artifactId } = await runtime.create({
    title: "Many",
    operations: [
      { op: "setCell", sheet: "Sheet1", cell: "Z2000", value: { type: "number", value: 5 } },
      { op: "addSheet", title: "Other" },
      { op: "setCell", sheet: "Other", cell: "Z2000", value: { type: "number", value: 6 } },
    ],
  })
  const controller = new AbortController()
  controller.abort()
  await expect(
    runtime.syncLark(artifactId, "s1", { signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(await runtime.syncLark(artifactId, "s1")).toMatchObject({
    ok: false,
    reason: "sync-limit",
    cells: 104000,
    limit: 100000,
    sheet: "Other",
  })
  expect(invokeBuiltIn).not.toHaveBeenCalled()
})

it.each([
  ["create", 0, { title: "Result" }],
  ["import", 1, { handle: "x" }],
] as const)(
  "%s forwards cancellation through the Host's asynchronous owner lookup",
  async (_verb, index, args) => {
    const { ctx } = context()
    if (index === 1) {
      const bytes = await exportWorkbookXlsx(createWorkbook("Imported", "Data"))
      ;(ctx.files.readAttachment as jest.Mock).mockResolvedValue({ bytes, name: "x.xlsx" })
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
    const tool = createOfficeTools(ctx as never)[index]
    await expect(
      tool.execute(args, { sessionId: "chat-a", signal: control.signal } as never)
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(api.createArtifact.mock.calls[0][0].signal).toBe(control.signal)
    expect(commit).not.toHaveBeenCalled()
    expect(api.openArtifact).not.toHaveBeenCalled()
  }
)

it("does not open the file picker for a cancelled workbook import", async () => {
  const { ctx } = context()
  await expect(
    createOfficeRuntime(ctx).importXlsx({ signal: AbortSignal.abort() })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(ctx.files.open).not.toHaveBeenCalled()
})

describe("history after reactivation", () => {
  async function coldHistory() {
    const { ctx, artifacts } = context()
    const { artifactId } = await createOfficeRuntime(ctx).create({ title: "History" })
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
    const api = (ctx as Parameters<typeof createOfficeTools>[0]).artifact
    Object.assign(api, { listVersions, loadVersions, restoreVersion })
    const tools = createOfficeTools(ctx)
    const list = (signal?: AbortSignal) => tools[9].execute({ artifactId }, { signal } as never)
    const restore = (signal?: AbortSignal) =>
      tools[10].execute({ artifactId, versionId: "v1", expectedVersion: 2 }, { signal } as never)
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
