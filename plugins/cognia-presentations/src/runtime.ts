import type { PluginContext } from "@cognia/plugin-sdk"
import { normalizeExportName, summarizeSave } from "./export-file"
import {
  applyPresentationOperations,
  createPresentation,
  parsePresentation,
  PRESENTATION_ARTIFACT_KIND,
  PRESENTATION_SCHEMA_VERSION,
  PPTX_MIME,
  validatePresentation,
  type PresentationDeck,
  type PresentationOperation,
} from "./model"
import { exportPptx, importPptx, validatePptxRoundTrip } from "./pptx"

export type PresentationsPluginContext = Pick<
  PluginContext,
  "pluginId" | "artifact" | "files" | "i18n"
>

/** A `.pptx` filename `ctx.files.save` accepts, built from a title or model-supplied name. */
export function normalizePptxName(value: string | undefined): string {
  return normalizeExportName(value, "pptx", "presentation")
}
export function createPresentationsRuntime(ctx: PresentationsPluginContext) {
  const read = (artifactId: string) => {
    const artifact = ctx.artifact.getArtifact(artifactId)
    if (!artifact) throw new Error(`Presentation artifact not found: ${artifactId}`)
    if (artifact.metadata?.plugin?.kind !== PRESENTATION_ARTIFACT_KIND)
      throw new Error(`Artifact is not a Cognia presentation: ${artifactId}`)
    if (artifact.metadata?.plugin?.ownerPluginId !== ctx.pluginId)
      throw new Error(`Artifact is not owned by this plugin: ${artifactId}`)
    return { artifact, deck: parsePresentation(artifact.content) }
  }
  const createArtifact = async (
    deck: PresentationDeck,
    options: { sessionId?: string; messageId?: string; signal?: AbortSignal }
  ) => {
    options.signal?.throwIfAborted()
    const artifactId = await ctx.artifact.createArtifact({
      title: deck.title,
      content: JSON.stringify(deck),
      type: "document",
      language: "json",
      kind: PRESENTATION_ARTIFACT_KIND,
      schemaVersion: PRESENTATION_SCHEMA_VERSION,
      sessionId: options.sessionId,
      messageId: options.messageId,
      ...(options.signal && { signal: options.signal }),
      metadata: {
        sourceOrigin: "tool",
        // Every artifact this runtime creates comes from an agent tool call.
        userInitiated: false,
        previewable: true,
      },
    })
    ctx.artifact.openArtifact(artifactId)
    return artifactId
  }
  return {
    create: async (input: {
      title: string
      operations?: PresentationOperation[]
      sessionId?: string
      messageId?: string
      signal?: AbortSignal
    }) => {
      input.signal?.throwIfAborted()
      const deck = applyPresentationOperations(
        createPresentation(input.title),
        input.operations ?? []
      )
      return {
        ok: true as const,
        artifactId: await createArtifact(deck, input),
        deck,
        findings: validatePresentation(deck),
      }
    },
    importPptx: async (input: {
      handle?: string
      title?: string
      sessionId?: string
      messageId?: string
      signal?: AbortSignal
    }) => {
      input.signal?.throwIfAborted()
      const file = input.handle
        ? await ctx.files.readAttachment(input.handle)
        : (
            await ctx.files.open({
              accept: [".pptx", PPTX_MIME],
              multiple: false,
              maxBytes: 100 * 1024 * 1024,
            })
          )[0]
      input.signal?.throwIfAborted()
      if (!file) return { ok: false as const, cancelled: true as const }
      const deck = await importPptx(file.bytes, file.name)
      if (input.title?.trim()) deck.title = input.title.trim()
      return {
        ok: true as const,
        artifactId: await createArtifact(deck, input),
        deck,
        findings: validatePresentation(deck),
      }
    },
    inspect: (artifactId: string) => {
      const { artifact, deck } = read(artifactId)
      return {
        ok: true as const,
        artifactId,
        version: artifact.version,
        deck,
        findings: validatePresentation(deck),
      }
    },
    apply: (input: {
      artifactId: string
      expectedVersion: number
      operations: PresentationOperation[]
      changeDescription?: string
      agentAuthored?: boolean
      signal?: AbortSignal
    }) => {
      input.signal?.throwIfAborted()
      const { deck } = read(input.artifactId)
      const updated = applyPresentationOperations(deck, input.operations)
      const artifact = ctx.artifact.updateArtifact(input.artifactId, {
        content: JSON.stringify(updated),
        expectedVersion: input.expectedVersion,
        agentAuthored: input.agentAuthored,
        changeDescription: input.changeDescription ?? ctx.i18n.t("history.edit"),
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
        findings: validatePresentation(updated),
      }
    },
    validate: async (artifactId: string) => {
      const { deck } = read(artifactId)
      const findings = validatePresentation(deck)
      if (!findings.some((finding) => finding.severity === "error")) {
        const bytes = await exportPptx(deck)
        const reopened = await validatePptxRoundTrip(bytes, deck)
        if (!reopened.valid)
          findings.push({
            severity: "error",
            code: "pptx.roundtrip",
            message: `Generated PPTX did not reopen as this deck: ${reopened.issues.join(" ")}`,
          })
      }
      return { ok: !findings.some((finding) => finding.severity === "error"), artifactId, findings }
    },
    preview: (artifactId: string) => {
      read(artifactId)
      ctx.artifact.openArtifact(artifactId)
      return { ok: true as const, artifactId }
    },
    exportPptx: async (
      artifactId: string,
      suggestedName?: string,
      allowUnsupportedFeatureLoss = false,
      signal?: AbortSignal
    ) => {
      signal?.throwIfAborted()
      const { deck } = read(artifactId)
      if (deck.importedFeatures.length > 0 && !allowUnsupportedFeatureLoss) {
        return {
          ok: false as const,
          artifactId,
          requiresConfirmation: true as const,
          unsupportedFeatures: deck.importedFeatures,
          error: `Export would discard unsupported imported features: ${deck.importedFeatures.join(
            ", "
          )}. Ask the user to confirm, then retry with allowUnsupportedFeatureLoss: true.`,
        }
      }
      const findings = validatePresentation(deck)
      if (findings.some((finding) => finding.severity === "error"))
        return {
          ok: false as const,
          artifactId,
          findings,
          error: "The presentation has validation errors; fix them before exporting.",
        }
      const bytes = await exportPptx(deck)
      signal?.throwIfAborted()
      const reopened = await validatePptxRoundTrip(bytes, deck)
      signal?.throwIfAborted()
      if (!reopened.valid)
        return {
          ok: false as const,
          artifactId,
          error: `The generated PPTX did not reopen as this deck, so nothing was saved: ${reopened.issues.join(
            " "
          )}`,
        }
      const filename = normalizePptxName(
        suggestedName ?? deck.sourceFilename?.replace(/\.pptx$/i, "") ?? deck.title
      )
      const outcome = await ctx.files.save({ suggestedName: filename, mimeType: PPTX_MIME, bytes })
      return { ...summarizeSave(outcome, filename), artifactId, byteLength: bytes.byteLength }
    },
  }
}
