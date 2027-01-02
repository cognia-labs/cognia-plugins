import type { PluginContext } from "@cognia/plugin-sdk"
import { parseQaScenario, type QaReport, type QaImage } from "./qa-scenarios"

type Host = Pick<PluginContext, "fs" | "artifact"> & Partial<Pick<PluginContext, "lifecycle">>
type Envelope = {
  version: 1
  session: string
  report: QaReport
  images: Array<{ index: number; image: QaImage }>
}
const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x)
const count = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0
const nonempty = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(x)
function encoded(x: string) {
  if (!nonempty(x)) throw Error("Invalid QA archive identity")
  return encodeURIComponent(x)
}
function validate(report: unknown): asserts report is QaReport {
  if (
    !record(report) ||
    !nonempty(report.runId) ||
    !nonempty(report.scenarioId) ||
    !nonempty(report.scenarioName) ||
    !count(report.revision) ||
    report.revision < 1 ||
    !count(report.startedAt) ||
    !count(report.finishedAt) ||
    report.startedAt > report.finishedAt ||
    !["passed", "failed", "cancelled", "unverified"].includes(String(report.status)) ||
    !["scenario", "read-only-retry"].includes(String(report.scope)) ||
    !record(report.device) ||
    !["ios", "android"].includes(String(report.device.platform)) ||
    !nonempty(report.device.id) ||
    !nonempty(report.device.name) ||
    (report.device.port !== 3200 && report.device.port !== 3201) ||
    !Array.isArray(report.steps)
  )
    throw Error("Invalid QA report")
  const indexes = new Set<number>()
  for (const raw of report.steps) {
    if (
      !record(raw) ||
      !count(raw.index) ||
      indexes.has(raw.index) ||
      !record(raw.step) ||
      raw.step.kind !== raw.kind ||
      !["not-run", "passed", "dispatched", "failed", "cancelled", "blocked"].includes(
        String(raw.status),
      ) ||
      typeof raw.message !== "string"
    )
      throw Error("Invalid QA step report")
    indexes.add(raw.index)
    parseQaScenario({
      id: report.scenarioId,
      name: report.scenarioName,
      revision: report.revision,
      steps: [raw.step],
    })
    if (
      raw.kind === "screenshot" &&
      raw.status === "passed" &&
      (!record(raw.evidence) || raw.evidence.artifact === undefined)
    )
      throw Error("Passed screenshot has no captured evidence")
    if (record(raw.evidence) && raw.evidence.artifact !== undefined) {
      const a = raw.evidence.artifact
      if (
        raw.kind !== "screenshot" ||
        raw.status !== "passed" ||
        !record(a) ||
        a.runId !== report.runId ||
        a.stepIndex !== raw.index ||
        a.deviceId !== report.device.id ||
        !count(a.capturedAt) ||
        a.capturedAt < report.startedAt ||
        a.capturedAt > report.finishedAt ||
        !["image/png", "image/jpeg"].includes(String(raw.evidence.mimeType)) ||
        !count(raw.evidence.byteLength) ||
        raw.evidence.byteLength === 0
      )
        throw Error("Invalid screenshot evidence attribution")
    }
  }
}
function imageOk(
  img: unknown,
  expected: { mimeType?: string; byteLength?: number },
): asserts img is QaImage {
  if (
    !record(img) ||
    !["image/png", "image/jpeg"].includes(String(img.mimeType)) ||
    img.mimeType !== expected.mimeType ||
    img.byteLength !== expected.byteLength ||
    !count(img.byteLength) ||
    typeof img.data !== "string" ||
    !img.data ||
    img.data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(img.data)
  )
    throw Error("Screenshot data does not match evidence")
  const b = atob(img.data)
  const png = b.length > 20 && b.startsWith("\x89PNG\r\n\x1a\n") && b.endsWith("IEND\xaeB\x60\x82")
  const jpeg = b.length > 4 && b.startsWith("\xff\xd8\xff") && b.endsWith("\xff\xd9")
  if (b.length !== img.byteLength || (img.mimeType === "image/png" ? !png : !jpeg))
    throw Error("Screenshot bytes do not match evidence")
}
function parse(raw: string, session: string, runId: string): Envelope {
  const obj: unknown = JSON.parse(raw)
  if (!record(obj) || obj.version !== 1 || obj.session !== session || !Array.isArray(obj.images))
    throw Error("Invalid QA archive")
  validate(obj.report)
  if (obj.report.runId !== runId) throw Error("QA archive identity mismatch")
  const required = obj.report.steps.filter((s) => s.evidence?.artifact)
  if (required.length !== obj.images.length) throw Error("Incomplete saved screenshot evidence")
  for (const step of required) {
    const images = obj.images.filter((im) => record(im) && im.index === step.index)
    if (images.length !== 1) throw Error("Missing or duplicate saved screenshot")
    imageOk(images[0].image, step.evidence!)
  }
  return obj as Envelope
}

/** Explicit-only local archive. SDK data directory confines writes to the plugin;
 * names are encoded, never user paths. Archived runs cannot resume live execution. */
export class QaArtifacts {
  private pending = new Set<string>()
  constructor(private host: Host) {}
  private dir(session: string) {
    return this.host.fs.getDataDir() + "/qa-archives-v1/session-" + encoded(session)
  }
  private path(session: string, runId: string) {
    return this.dir(session) + "/run-" + encoded(runId) + ".json"
  }
  private async envelope(session: string, runId: string) {
    const path = this.path(session, runId)
    if (!(await this.host.fs.exists(path))) throw Error("No locally saved QA report in this chat")
    return parse(await this.host.fs.readText(path), session, runId)
  }
  async save(
    session: string,
    report: QaReport,
    image: (index: number) => QaImage,
    signal = this.host.lifecycle?.signal,
  ): Promise<{ runId: string; imageCount: number; saved: true }> {
    signal?.throwIfAborted()
    validate(report)
    const path = this.path(session, report.runId)
    if (this.pending.has(path)) throw Error("QA archive operation pending")
    this.pending.add(path)
    // A unique temporary file is never visible in list; on success move publishes it.
    const tmp = path + ".pending-" + crypto.randomUUID()
    try {
      if (await this.host.fs.exists(path)) throw Error("QA run is already saved")
      const cloned = JSON.parse(JSON.stringify(report)) as QaReport
      const images = cloned.steps
        .filter((s) => s.evidence?.artifact)
        .map((s) => {
          const value = image(s.index)
          imageOk(value, s.evidence!)
          return { index: s.index, image: value }
        })
      const envelope: Envelope = { version: 1, session, report: cloned, images }
      const content = JSON.stringify(envelope)
      parse(content, session, report.runId)
      signal?.throwIfAborted()
      await this.host.fs.mkdir(this.dir(session), true)
      signal?.throwIfAborted()
      await this.host.fs.writeText(tmp, content)
      if (await this.host.fs.exists(path)) throw Error("QA run is already saved")
      // Publishing is the commit point. Do not claim cancellation undid a move
      // already dispatched; finish readback and return its truthful receipt.
      signal?.throwIfAborted()
      await this.host.fs.move(tmp, path)
      const saved = await this.envelope(session, report.runId)
      if (JSON.stringify(saved) !== content) throw Error("QA archive verification failed")
      return { runId: report.runId, imageCount: images.length, saved: true }
    } finally {
      this.pending.delete(path)
      // Only the randomly named file owned by this call; never recursive removal.
      try {
        if (await this.host.fs.exists(tmp)) await this.host.fs.remove(tmp, false)
      } catch {
        /* no false cleanup success */
      }
    }
  }
  async list(session: string): Promise<QaReport[]> {
    const dir = this.dir(session)
    if (!(await this.host.fs.exists(dir))) return []
    const entries = await this.host.fs.readDir(dir)
    const reports: QaReport[] = []
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.startsWith("run-") || !entry.name.endsWith(".json")) continue
      const runId = decodeURIComponent(entry.name.slice(4, -5))
      if (entry.name !== "run-" + encoded(runId) + ".json")
        throw Error("Unexpected QA archive file identity")
      reports.push(await this.load(session, runId))
    }
    return reports.sort((a, b) => b.finishedAt - a.finishedAt)
  }
  async load(session: string, runId: string): Promise<QaReport> {
    return (await this.envelope(session, runId)).report
  }
  async image(session: string, runId: string, stepIndex: number): Promise<QaImage> {
    if (!count(stepIndex)) throw Error("Invalid screenshot step")
    const match = (await this.envelope(session, runId)).images.find((i) => i.index === stepIndex)
    if (!match) throw Error("No saved screenshot from that step in this chat")
    return match.image
  }
  async forget(session: string, runId: string): Promise<boolean> {
    const path = this.path(session, runId)
    if (this.pending.has(path)) throw Error("QA archive operation pending")
    this.pending.add(path)
    try {
      if (!(await this.host.fs.exists(path))) return false
      await this.envelope(session, runId)
      await this.host.fs.remove(path, false)
      if (await this.host.fs.exists(path)) throw Error("QA archive removal not verified")
      return true
    } finally {
      this.pending.delete(path)
    }
  }
  async exportReport(
    session: string,
    runId: string,
    includeImages = false,
    signal = this.host.lifecycle?.signal
  ) {
    signal?.throwIfAborted()
    const envelope = await this.envelope(session, runId)
    signal?.throwIfAborted()
    // Artifact is explicit chat-owned JSON; no raw screenshots in tool response.
    const content = JSON.stringify(
      {
        format: "cognia-mobile-dev.qa-report.v1",
        report: envelope.report,
        ...(includeImages ? { images: envelope.images } : {}),
      },
      null,
      2,
    )
    const artifactId = await this.host.artifact.createArtifact({
      sessionId: session,
      ...(signal ? { signal } : {}),
      kind: "qa-report",
      schemaVersion: 1,
      title: "Mobile QA · " + envelope.report.scenarioName,
      type: "text",
      language: "json",
      content,
    })
    if (!nonempty(artifactId)) throw Error("No artifact creation receipt")
    return { artifactId, runId, imageCount: includeImages ? envelope.images.length : 0 }
  }
}
