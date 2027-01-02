import type { PluginContext } from "@cognia/plugin-sdk"
import { decodeCell, encodeCell } from "./a1"
import { normalizeExportName, summarizeSave } from "./export-file"
import { loadFormulaFunctions, recalculateWorkbook } from "./formula-eval"
import {
  applyWorkbookOperations,
  createWorkbook,
  parseWorkbook,
  summarizeWorkbook,
  validateWorkbook,
  WORKBOOK_ARTIFACT_KIND,
  WORKBOOK_SCHEMA_VERSION,
  type WorkbookDocument,
  type WorkbookOperation,
} from "./model"
import { formatWorkbookText, readWorkbook, type ReadWorkbookOptions } from "./read-range"
import {
  type DelimitedColumnType,
  exportWorkbookXlsx,
  importDelimitedWorkbook,
  importWorkbookXlsx,
  validateXlsxPackage,
  XLSX_MIME,
} from "./xlsx"

export type OfficePluginContext = Pick<
  PluginContext,
  "pluginId" | "artifact" | "files" | "skills" | "i18n"
>

export type OfficeRuntime = ReturnType<typeof createOfficeRuntime>

/** A `.xlsx` filename `ctx.files.save` accepts, built from a title or model-supplied name. */
export function normalizeXlsxName(value: string | undefined): string {
  return normalizeExportName(value, "xlsx", "workbook")
}

export function createOfficeRuntime(ctx: OfficePluginContext) {
  /**
   * Derive every formula's value from its formula, in place, before a commit
   * — the stored value is never an agent's assertion. Import skips this and
   * keeps the source file's cached values.
   */
  async function recalculate(workbook: WorkbookDocument) {
    return recalculateWorkbook(workbook, await loadFormulaFunctions())
  }

  async function preparePackage(workbook: WorkbookDocument, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const recalculation = await recalculate(workbook)
    signal?.throwIfAborted()
    const bytes = await exportWorkbookXlsx(workbook)
    signal?.throwIfAborted()
    const reopened = await validateXlsxPackage(bytes, workbook)
    signal?.throwIfAborted()
    return { bytes, reopened, recalculation }
  }

  function ownedArtifact(artifactId: string) {
    const artifact = ctx.artifact.getArtifact(artifactId)
    if (!artifact) throw new Error(`workbook artifact not found: ${artifactId}`)
    if (artifact.metadata?.plugin?.kind !== WORKBOOK_ARTIFACT_KIND) {
      throw new Error(`artifact is not a Cognia Office workbook: ${artifactId}`)
    }
    // The host lets any plugin read any artifact; only this plugin's own
    // workbooks are ones it can vouch for (and update).
    if (artifact.metadata.plugin.ownerPluginId !== ctx.pluginId) {
      throw new Error(`workbook artifact is not owned by ${ctx.pluginId}: ${artifactId}`)
    }
    return artifact
  }

  function readArtifact(artifactId: string) {
    const artifact = ownedArtifact(artifactId)
    return { artifact, workbook: parseWorkbook(artifact.content) }
  }

  type History = ReturnType<typeof ctx.artifact.listVersions>
  const history = ctx.artifact as typeof ctx.artifact & {
    loadVersions?: (artifactId: string) => Promise<History>
    restoreVersion(
      id: string,
      versionId: string,
      expectedVersion: number,
      options: { agentAuthored?: boolean }
    ): ReturnType<typeof ctx.artifact.restoreVersion> & { staged?: "review" }
  }
  function withVersions<T>(
    id: string,
    signal: AbortSignal | undefined,
    consume: (rows: History, currentVersion: number) => T
  ) {
    signal?.throwIfAborted()
    const artifact = ownedArtifact(id)
    const loaded = (rows: History, current = artifact) => {
      if (rows.some((row) => row.artifactId !== id))
        throw new Error("History belongs to a different artifact")
      parseWorkbook(current.content)
      return consume(rows, current.version)
    }
    if (!history.loadVersions) return loaded(history.listVersions(id))
    return history.loadVersions(id).then((rows) => {
      signal?.throwIfAborted()
      return loaded(rows, ownedArtifact(id))
    })
  }

  async function createArtifact(
    workbook: WorkbookDocument,
    options: { sessionId?: string; messageId?: string; signal?: AbortSignal }
  ) {
    options.signal?.throwIfAborted()
    const artifactId = await ctx.artifact.createArtifact({
      title: workbook.title,
      content: JSON.stringify(workbook),
      type: "code",
      language: "json",
      kind: WORKBOOK_ARTIFACT_KIND,
      schemaVersion: WORKBOOK_SCHEMA_VERSION,
      sessionId: options.sessionId,
      messageId: options.messageId,
      ...(options.signal && { signal: options.signal }),
      metadata: {
        sourceOrigin: "tool",
        // Every artifact this runtime creates comes from an agent tool call.
        userInitiated: false,
        previewable: true,
        exportFormats: ["raw"],
      },
    })
    ctx.artifact.openArtifact(artifactId)
    return artifactId
  }

  return {
    create: async (input: {
      title: string
      sheetTitle?: string
      operations?: WorkbookOperation[]
      content?: string
      columnTypes?: DelimitedColumnType[]
      sessionId?: string
      messageId?: string
      signal?: AbortSignal
    }) => {
      input.signal?.throwIfAborted()
      const workbook = applyWorkbookOperations(
        input.content?.trim()
          ? await importDelimitedWorkbook(
              input.content,
              input.title,
              ctx.i18n.t("import.untitled"),
              input.columnTypes
            )
          : createWorkbook(input.title, input.sheetTitle),
        input.operations ?? []
      )
      const recalculation = await recalculate(workbook)
      const artifactId = await createArtifact(workbook, input)
      return {
        ok: true as const,
        artifactId,
        version: 1,
        summary: summarizeWorkbook(workbook),
        findings: validateWorkbook(workbook),
        recalculation,
      }
    },

    importXlsx: async (input: {
      handle?: string
      title?: string
      sessionId?: string
      messageId?: string
      signal?: AbortSignal
    }) => {
      input.signal?.throwIfAborted()
      const file = input.handle
        ? await ctx.files.readAttachment(input.handle)
        : (await ctx.files.open({ accept: [".xlsx", XLSX_MIME], maxBytes: 50 * 1024 * 1024 }))[0]
      input.signal?.throwIfAborted()
      if (!file) return { ok: false as const, cancelled: true as const }
      const workbook = await importWorkbookXlsx(
        file.bytes,
        input.title ?? "",
        file.name,
        ctx.i18n.t("import.untitled")
      )
      const artifactId = await createArtifact(workbook, input)
      return {
        ok: true as const,
        artifactId,
        version: 1,
        summary: summarizeWorkbook(workbook),
        findings: validateWorkbook(workbook),
        warnings: workbook.unsupportedFeatures,
      }
    },

    inspect: (artifactId: string) => {
      const { artifact, workbook } = readArtifact(artifactId)
      const summary = summarizeWorkbook(workbook)
      return {
        ok: true as const,
        artifactId,
        version: artifact.version,
        title: workbook.title,
        sheets: summary.sheets,
        summary,
        warnings: workbook.unsupportedFeatures,
      }
    },

    readRange: (
      artifactId: string,
      options: ReadWorkbookOptions & {
        format?: "grid" | "text"
        textWindow?: { start: number; end: number }
      } = {}
    ) => {
      const { artifact, workbook } = readArtifact(artifactId)
      const { format = "grid", textWindow, ...readOptions } = options
      if (format !== "grid" && format !== "text") throw new Error(`invalid format: ${format}`)
      if (
        textWindow &&
        (format !== "text" ||
          !Number.isSafeInteger(textWindow.start) ||
          !Number.isSafeInteger(textWindow.end) ||
          textWindow.start < 0 ||
          textWindow.end <= textWindow.start)
      )
        throw new Error("textWindow requires text format and an increasing nonnegative range")
      const read = readWorkbook(workbook, readOptions)
      return {
        ok: true as const,
        artifactId,
        version: artifact.version,
        title: workbook.title,
        truncated: read.truncated,
        cellsReturned: read.cellsReturned,
        ...(format === "text" ? formatWorkbookText(read, textWindow) : { sheets: read.sheets }),
      }
    },

    applyOperations: async (input: {
      artifactId: string
      expectedVersion: number
      operations: WorkbookOperation[]
      changeDescription?: string
      agentAuthored?: boolean
      signal?: AbortSignal
    }) => {
      const { workbook } = readArtifact(input.artifactId)
      const updated = applyWorkbookOperations(workbook, input.operations)
      const recalculation = await recalculate(updated)
      // A call the host already gave up on must not land a version after it.
      input.signal?.throwIfAborted()
      // `expectedVersion` still guards the write: an edit that landed while the
      // function library loaded makes this one fail instead of overwriting it.
      const artifact = ctx.artifact.updateArtifact(input.artifactId, {
        content: JSON.stringify(updated),
        title: updated.title,
        expectedVersion: input.expectedVersion,
        agentAuthored: input.agentAuthored,
        changeDescription: input.changeDescription,
      })
      const staged =
        artifact.staged ??
        (artifact.version === input.expectedVersion ? ("unchanged" as const) : ("applied" as const))
      if (staged === "applied") ctx.artifact.openArtifact(input.artifactId)
      return {
        ok: true as const,
        artifactId: input.artifactId,
        version: artifact.version,
        staged,
        summary: summarizeWorkbook(updated),
        findings: validateWorkbook(updated),
        recalculation,
      }
    },

    listVersions: (artifactId: string, signal?: AbortSignal) =>
      withVersions(artifactId, signal, (versions, currentVersion) => ({
        ok: true as const,
        artifactId,
        currentVersion,
        versions: versions.map((version) => ({
          versionId: version.id,
          version: version.version,
          title: version.title,
          createdAt: version.createdAt,
          changeDescription: version.changeDescription,
        })),
      })),

    restoreVersion: ({
      artifactId,
      versionId,
      expectedVersion,
      signal,
      agentAuthored,
    }: {
      artifactId: string
      versionId: string
      expectedVersion: number
      signal?: AbortSignal
      agentAuthored?: boolean
    }) =>
      withVersions(artifactId, signal, (versions) => {
        const target = versions.find((version) => version.id === versionId)
        if (!target) throw new Error(`workbook version not found: ${versionId}`)
        // Refuse a snapshot this schema cannot open before it becomes current.
        const restoredWorkbook = parseWorkbook(target.content)
        const artifact = history.restoreVersion(artifactId, versionId, expectedVersion, {
          agentAuthored,
        })
        const staged =
          artifact.staged ??
          (artifact.version === expectedVersion ? ("unchanged" as const) : ("applied" as const))
        if (staged === "applied") ctx.artifact.openArtifact(artifactId)
        return {
          ok: true as const,
          artifactId,
          version: artifact.version,
          staged,
          summary: summarizeWorkbook(restoredWorkbook),
          findings: validateWorkbook(restoredWorkbook),
        }
      }),

    validatePackage: async (artifactId: string, signal?: AbortSignal) => {
      const { workbook } = readArtifact(artifactId)
      const findings = validateWorkbook(workbook)
      if (findings.some((finding) => finding.severity === "error"))
        return { ok: false, artifactId, findings, reopened: false }
      const { reopened, recalculation } = await preparePackage(workbook, signal)
      return {
        ok:
          reopened &&
          !workbook.unsupportedFeatures.length &&
          recalculation.status === "complete" &&
          !recalculation.errorCount &&
          !recalculation.issueCount,
        artifactId,
        findings,
        recalculation,
        reopened,
      }
    },
    validate: (artifactId: string) => {
      const { workbook } = readArtifact(artifactId)
      const findings = validateWorkbook(workbook)
      return {
        ok: !findings.some((finding) => finding.severity === "error"),
        artifactId,
        findings,
      }
    },

    exportXlsx: async (
      artifactId: string,
      suggestedName?: string,
      allowUnsupportedFeatureLoss = false,
      signal?: AbortSignal
    ) => {
      const { workbook } = readArtifact(artifactId)
      const findings = validateWorkbook(workbook)
      if (findings.some((finding) => finding.severity === "error")) {
        return {
          ok: false as const,
          artifactId,
          findings,
          error: "The workbook has validation errors; fix them before exporting.",
        }
      }
      if (workbook.unsupportedFeatures.length > 0 && !allowUnsupportedFeatureLoss) {
        return {
          ok: false as const,
          artifactId,
          requiresConfirmation: true as const,
          unsupportedFeatures: workbook.unsupportedFeatures,
          error:
            "The workbook contains unsupported features that the export would drop. Ask the " +
            "user to confirm, then retry with allowUnsupportedFeatureLoss: true.",
        }
      }
      const { bytes, reopened, recalculation } = await preparePackage(workbook, signal)
      if (!reopened)
        return {
          ok: false as const,
          artifactId,
          reason: "invalid-package" as const,
          error: "The generated XLSX did not reopen cleanly, so nothing was saved.",
        }
      const filename = normalizeXlsxName(suggestedName ?? workbook.title)
      // Generating a large workbook can outlast the tool's timeout; a call the
      // host already gave up on must not open a save dialog afterwards.
      signal?.throwIfAborted()
      const outcome = await ctx.files.save({ suggestedName: filename, mimeType: XLSX_MIME, bytes })
      return {
        ...summarizeSave(outcome, filename),
        artifactId,
        byteLength: bytes.byteLength,
        findings,
        recalculation,
      }
    },

    syncLark: async (
      artifactId: string,
      sessionId: string,
      options: { folderToken?: string; signal?: AbortSignal } = {}
    ) => {
      options.signal?.throwIfAborted()
      const { workbook } = readArtifact(artifactId)
      const hidden = workbook.sheets.filter((sheet) => sheet.visibility)
      if (hidden.length)
        return {
          ok: false as const,
          artifactId,
          reason: "hidden-sheets" as const,
          sheets: hidden.map((sheet) => sheet.title),
          error:
            "Lark sync cannot keep sheets hidden. Export XLSX or sync a copy containing only the sheets you want to share.",
        }
      let cells = 0
      const plans = []
      for (const sheet of workbook.sheets) {
        options.signal?.throwIfAborted()
        let rows = 0
        let columns = 0
        for (const ref in sheet.cells) {
          const { r, c } = decodeCell(ref)
          rows = Math.max(rows, r + 1)
          columns = Math.max(columns, c + 1)
        }
        cells += rows * columns
        if (cells > MAX_LARK_SYNC_CELLS) {
          const range = `A1:${encodeCell({ r: rows - 1, c: columns - 1 })}`
          return {
            ok: false as const,
            artifactId,
            reason: "sync-limit" as const,
            cells,
            limit: MAX_LARK_SYNC_CELLS,
            sheet: sheet.title,
            range,
            error: `${sheet.title}!${range} brings the sync to ${cells} cells including blanks. Move distant cells or split the workbook into copies of at most ${MAX_LARK_SYNC_CELLS} cells each.`,
          }
        }
        plans.push({ sheet, rows, columns })
      }
      options.signal?.throwIfAborted()
      const result = await ctx.skills.invokeBuiltIn(
        "lark.sheets.create",
        {
          title: workbook.title,
          ...(options.folderToken ? { folderToken: options.folderToken } : {}),
          sheets: plans.map(({ sheet, rows, columns }) => {
            options.signal?.throwIfAborted()
            const values = Array.from({ length: rows }, () => Array<unknown>(columns).fill(null))
            for (const ref in sheet.cells) {
              const { r, c } = decodeCell(ref)
              const cell = sheet.cells[ref]
              values[r][c] = cell.formula ? `=${cell.formula}` : (cell.value ?? null)
            }
            return { title: sheet.title, values }
          }),
        },
        { sessionId, signal: options.signal }
      )
      if (result.status !== "ok") return { ok: false as const, artifactId, result }
      return { ok: true as const, artifactId, result: result.data }
    },
  }
}

// The Lark bridge accepts only dense grids, so empty coordinates also cost a slot.
export const MAX_LARK_SYNC_CELLS = 100_000
