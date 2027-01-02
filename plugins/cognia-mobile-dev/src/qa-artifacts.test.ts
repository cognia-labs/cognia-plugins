import { QaArtifacts } from "./qa-artifacts"
import type { QaImage, QaReport } from "./qa-scenarios"
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOb0AAAAASUVORK5CYII="
const image: QaImage = { mimeType: "image/png", data: png, byteLength: atob(png).length }
const report: QaReport = {
  runId: "r/../x",
  scenarioId: "recipe",
  scenarioName: "Smoke",
  revision: 4,
  device: { id: "emulator-5554", name: "Pixel", platform: "android", port: 3200 },
  scope: "scenario",
  startedAt: 1,
  finishedAt: 10,
  status: "failed",
  steps: [
    {
      index: 0,
      kind: "screenshot",
      step: { kind: "screenshot" },
      status: "passed",
      message: "captured",
      evidence: {
        mimeType: image.mimeType,
        byteLength: image.byteLength,
        artifact: { runId: "r/../x", stepIndex: 0, deviceId: "emulator-5554", capturedAt: 5 },
      },
    },
  ],
}
function fixture() {
  const data = new Map<string, string>(),
    dirs = new Set<string>()
  const createArtifact = jest.fn(async (_opts: unknown) => "artifact-1")
  const fs = {
    getDataDir: () => "plugins_runtime/cognia-mobile-dev/data",
    exists: jest.fn(async (p: string) => data.has(p) || dirs.has(p)),
    mkdir: jest.fn(async (p: string) => {
      dirs.add(p)
    }),
    writeText: jest.fn(async (p: string, s: string) => {
      data.set(p, s)
    }),
    readText: jest.fn(async (p: string) => {
      const s = data.get(p)
      if (s === undefined) throw Error("not found")
      return s
    }),
    move: jest.fn(async (a: string, b: string) => {
      data.set(b, data.get(a)!)
      data.delete(a)
    }),
    readDir: jest.fn(async (p: string) =>
      [...data.keys()]
        .filter((k) => k.startsWith(p + "/"))
        .map((k) => ({ name: k.slice(p.length + 1), isFile: true })),
    ),
    remove: jest.fn(async (p: string) => {
      data.delete(p)
    }),
  }
  const host = { fs, artifact: { createArtifact } } as never
  return { data, fs, createArtifact, host, archive: new QaArtifacts(host) }
}
test("explicit persistence survives another module instance, is session-specific and does not expose image bytes through list", async () => {
  const f = fixture()
  expect(await f.archive.save("../chat", report, () => image)).toEqual({
    runId: report.runId,
    imageCount: 1,
    saved: true,
  })
  const restarted = new QaArtifacts(f.host)
  expect(await restarted.list("../chat")).toEqual([report])
  expect(await restarted.list("different")).toEqual([])
  expect(await restarted.image("../chat", report.runId, 0)).toEqual(image)
  await expect(restarted.image("different", report.runId, 0)).rejects.toThrow("No locally saved")
  expect([...f.data.keys()][0]).toContain("session-..%2Fchat/run-r%2F..%2Fx.json")
  expect(f.createArtifact).not.toHaveBeenCalled()
})
test("explicit export defaults to metadata; explicit include images creates same-chat artifact only", async () => {
  const f = fixture()
  await f.archive.save("chat", report, () => image)
  const result = await f.archive.exportReport("chat", report.runId)
  expect(result).toEqual({ artifactId: "artifact-1", runId: report.runId, imageCount: 0 })
  const first = f.createArtifact.mock.calls[0][0] as { sessionId: string; content: string }
  expect(first).toMatchObject({ sessionId: "chat", kind: "qa-report", schemaVersion: 1 })
  expect(JSON.parse(first.content).images).toBeUndefined()
  await f.archive.exportReport("chat", report.runId, true)
  expect(
    JSON.parse((f.createArtifact.mock.calls[1][0] as { content: string }).content).images[0].image,
  ).toEqual(image)
  await expect(f.archive.exportReport("other", report.runId, true)).rejects.toThrow()
  expect(f.createArtifact).toHaveBeenCalledTimes(2)
})
test("invalid evidence or missing frame is rejected without persisting; never overwrite existing", async () => {
  const f = fixture()
  await expect(f.archive.save("chat", report, () => ({ ...image, byteLength: 1 }))).rejects.toThrow(
    "does not match",
  )
  expect(f.data.size).toBe(0)
  await expect(
    f.archive.save("chat", report, () => {
      throw Error("missing frame")
    }),
  ).rejects.toThrow("missing frame")
  expect(f.data.size).toBe(0)
  await f.archive.save("chat", report, () => image)
  await expect(f.archive.save("chat", report, () => image)).rejects.toThrow("already saved")
  expect(await f.archive.forget("other", report.runId)).toBe(false)
  expect(await f.archive.forget("chat", report.runId)).toBe(true)
  expect(f.data.size).toBe(0)
})
test("readback rejects corrupt archive and failed move does not pretend persistence", async () => {
  const f = fixture()
  f.fs.move.mockRejectedValueOnce(Error("denied"))
  await expect(f.archive.save("chat", report, () => image)).rejects.toThrow("denied")
  expect(f.data.size).toBe(0)
  await f.archive.save("chat", report, () => image)
  const key = [...f.data.keys()][0]
  const raw = JSON.parse(f.data.get(key)!)
  raw.session = "other"
  f.data.set(key, JSON.stringify(raw))
  await expect(f.archive.load("chat", report.runId)).rejects.toThrow("Invalid QA archive")
  await expect(f.archive.forget("chat", report.runId)).rejects.toThrow("Invalid QA archive")
  expect(f.data.has(key)).toBe(true)
})

test("a cancelled export never commits the QA result after reading an archive", async () => {
  const f = fixture()
  await f.archive.save("chat", report, () => image)
  const controller = new AbortController()
  f.createArtifact.mockImplementationOnce(async (options) => {
    await Promise.resolve()
    controller.abort()
    ;(options as { signal?: AbortSignal }).signal?.throwIfAborted()
    return "unexpected"
  })
  await expect(
    f.archive.exportReport("chat", report.runId, true, controller.signal)
  ).rejects.toMatchObject({ name: "AbortError" })
  await expect(
    f.archive.exportReport("chat", report.runId, false, controller.signal)
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(f.createArtifact).toHaveBeenCalledTimes(1)
})

test("panel exports without a tool run still stop when the plugin is deactivated", async () => {
  const f = fixture()
  const controller = new AbortController()
  Object.assign(f.host, { lifecycle: { signal: controller.signal } })
  await f.archive.save("chat", report, () => image)
  controller.abort()
  await expect(f.archive.exportReport("chat", report.runId)).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(f.createArtifact).not.toHaveBeenCalled()
})

test("PNG header and length alone cannot validate truncated archive evidence", async () => {
  const f = fixture()
  const broken = { ...image, data: btoa(atob(image.data).slice(0, -1) + "x") }
  await expect(f.archive.save("chat", report, () => broken)).rejects.toThrow("bytes do not match")
  expect(f.data.size).toBe(0)
})
test("cancelled local save before publication removes its temporary archive", async () => {
  const f = fixture(), ctrl = new AbortController()
  const write = f.fs.writeText.getMockImplementation()!
  f.fs.writeText.mockImplementationOnce(async (path, content) => {
    await write(path, content)
    ctrl.abort()
  })
  await expect(f.archive.save("chat", report, () => image, ctrl.signal)).rejects.toMatchObject({ name: "AbortError" })
  expect(f.fs.move).not.toHaveBeenCalled()
  expect(f.data.size).toBe(0)
})
test("a successful move keeps a truthful receipt even if cancellation arrives after commit", async () => {
  const f = fixture(), ctrl = new AbortController()
  const move = f.fs.move.getMockImplementation()!
  f.fs.move.mockImplementationOnce(async (from, to) => {
    await move(from, to)
    ctrl.abort()
  })
  await expect(f.archive.save("chat", report, () => image, ctrl.signal)).resolves.toMatchObject({ saved: true })
  expect(await f.archive.load("chat", report.runId)).toEqual(report)
})
