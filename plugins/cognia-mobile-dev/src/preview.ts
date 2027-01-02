import { releaseOwnedChild } from "./owned-child"
import { admitted } from "./admission"
import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
type H = Pick<PluginContext, "shell" | "network">
type Child = ReturnType<H["shell"]["spawn"]>
export function encodeImage(buffer: ArrayBuffer) {
  const a = new Uint8Array(buffer)
  const png =
    a.length > 20 &&
    a[0] === 137 &&
    a[1] === 80 &&
    a[2] === 78 &&
    a[3] === 71 &&
    a[4] === 13 &&
    a[5] === 10 &&
    a[6] === 26 &&
    a[7] === 10 &&
    [73, 69, 78, 68, 174, 66, 96, 130].every((v, i) => v === a[a.length - 8 + i])
  const jpeg =
    a.length > 4 &&
    a[0] === 255 &&
    a[1] === 216 &&
    a[2] === 255 &&
    a[a.length - 2] === 255 &&
    a[a.length - 1] === 217
  if (!png && !jpeg) throw Error("Incomplete or unrecognized screenshot; no image was returned")
  let binary = ""
  for (let i = 0; i < a.length; i += 8192) binary += String.fromCharCode(...a.subarray(i, i + 8192))
  return { mimeType: png ? "image/png" : "image/jpeg", data: btoa(binary), byteLength: a.length }
}
export async function capture(h: H, d: Binding) {
  if (d.platform === "android") {
    const r = await h.network.get<ArrayBuffer>(
      "http://127.0.0.1:" + d.port + "/helper/" + d.id + "/screenshot.png",
      { responseType: "arraybuffer", timeout: 15000 },
    )
    if (!r.ok) throw Error("Device screenshot failed: HTTP " + r.status)
    return encodeImage(r.data)
  }
  const run = async (cmd: string, args: string[]) => {
    const r = await admitted(() => h.shell.execute(cmd, { args, timeout: 20000 }), "shell:execute")
    if (!r.success || r.code !== 0) throw Error(cmd + " screenshot step failed: " + r.stderr)
    return r.stdout.trim()
  }
  const file = await run("mktemp", ["/tmp/cognia-mobile-shot.XXXXXXXX"])
  if (!/^\/(?:private\/)?tmp\/cognia-mobile-shot\.[a-z0-9]+$/i.test(file))
    throw Error("Invalid temporary screenshot path")
  try {
    await run("xcrun", ["simctl", "io", d.id, "screenshot", "--type=jpeg", file])
    const buf = Uint8Array.from(atob((await run("base64", ["-i", file])).replace(/\s/g, "")), (x) =>
      x.charCodeAt(0),
    )
    return encodeImage(buf.buffer)
  } finally {
    await run("unlink", [file])
  }
}
export class Previews {
  private services = new Map<
    string,
    { child: Child; port: number; device: string; ready: boolean; error?: string }
  >()
  constructor(private h: H) {}
  state(s: string) {
    const v = this.services.get(s)
    return v ? { port: v.port, device: v.device, ready: v.ready, ...(v.error ? { error: v.error } : {}) } : null
  }
  async start(s: string, b: Binding) {
    if (b.platform !== "android")
      throw Error(
        "Start serve-sim externally: its CLI does not expose an explicit loopback bind address",
      )
    if (this.services.has(s) || [...this.services.values()].some((v) => v.port === b.port))
      throw Error("An owned preview already uses this session or port")
    const child = this.h.shell.spawn(
      "serve-avd",
      [b.id, "--host", "127.0.0.1", "--port", String(b.port)],
      { timeout: 600000 },
    )
    const rec: { child: Child; port: number; device: string; ready: boolean; error?: string } = {
      child, port: b.port, device: b.id, ready: false,
    }
    this.services.set(s, rec)
    // Both pipes must keep draining; upstream logs may contain device data and are not copied into the chat.
    const drain = async (stream: ReadableStream<string>) => {
      const r = stream.getReader()
      try {
        while (!(await r.read()).done) {
          /* drain */
        }
      } finally {
        r.releaseLock()
      }
    }
    const clear = () => {
      if (this.services.get(s) === rec) this.services.delete(s)
    }
    const release = async () => {
      try {
        await releaseOwnedChild(child)
        clear()
      } catch {
        rec.ready = false
        rec.error = "Owned preview stop unconfirmed; retry Stop on this handle"
      }
    }
    void Promise.all([drain(child.stdout), drain(child.stderr), child.exited])
      .then(() => { rec.ready = false; rec.error = "Owned preview process exited" })
      .catch(() => { rec.ready = false; rec.error = "Owned preview stream or exit receipt interrupted" })
      .then(release)
    try {
      const pid = await child.ready
      for (let i = 0; i < 25 && this.services.get(s) === rec && !rec.error; i++) {
        // Upstream can auto-increment a busy port. Never claim an unrelated listener's health as success.
        const own = await admitted(
          () =>
            this.h.shell.execute("lsof", {
              args: ["-nP", "-a", "-p", String(pid), "-iTCP:" + b.port, "-sTCP:LISTEN", "-Fn"],
              timeout: 3000,
            }),
          "shell:execute",
        )
        if (
          own.success &&
          own.code === 0 &&
          own.stdout.split(/\r?\n/).includes("n127.0.0.1:" + b.port) &&
          own.stdout.split(/\r?\n/).filter((line) => line.startsWith("n")).every(
            (line) => line === "n127.0.0.1:" + b.port || line === "n[::1]:" + b.port
          )
        ) {
          try {
            const r = await this.h.network.get<{ status?: string }>(
              "http://127.0.0.1:" + b.port + "/helper/" + b.id + "/health",
              { timeout: 1000 },
            )
            if (this.services.get(s) === rec && !rec.error && r.ok && r.data?.status === "ok") {
              rec.ready = true
              return this.state(s)
            }
          } catch {
            /* Keep waiting only for our listener. */
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      throw Error(
        "Preview not ready on the exact selected port and device; check serve-avd, lsof, and whether the port is busy",
      )
    } catch (e) {
      rec.ready = false
      rec.error ??= "Owned preview readiness not confirmed"
      await release()
      if (this.services.get(s) === rec) throw Error(rec.error)
      throw e
    }
  }
  async stop(s: string) {
    const r = this.services.get(s)
    if (!r) return
    r.ready = false
    try {
      await releaseOwnedChild(r.child)
    } catch {
      r.error = "Owned preview stop unconfirmed; retry Stop on this handle"
      throw Error(r.error)
    }
    if (this.services.get(s) === r) this.services.delete(s)
  }
  dispose() {
    for (const s of this.services.keys()) void this.stop(s).catch(() => {})
  }
}
