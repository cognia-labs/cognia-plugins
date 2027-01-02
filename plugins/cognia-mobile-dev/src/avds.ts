import type { PluginContext } from "@cognia/plugin-sdk"
import { releaseOwnedChild } from "./owned-child"
import { admitted } from "./admission"
type Shell = PluginContext["shell"]
type Child = ReturnType<Shell["spawn"]>
export function avdNames(raw: string) {
  return [
    ...new Set(
      raw
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter((x) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(x)),
    ),
  ]
}
export function validPort(p: number) {
  return Number.isInteger(p) && p >= 5554 && p <= 5682 && p % 2 === 0
}
type Owned = {
  id: string
  avd: string
  serial: string
  child: Child
  pid?: number
  started: number
  lines: string[]
  exit?: string
}
export class Avds {
  private owned = new Map<string, Owned>()
  private last = new Map<string, Owned>()
  private starting = new Set<string>()
  private closed = false
  constructor(private shell: Shell) {}
  private async exec(program: string, args: string[]) {
    if (this.closed) throw Error("Plugin inactive")
    const r = await admitted(
      () => this.shell.execute(program, { args, timeout: 15000 }),
      "shell:execute",
    )
    if (!r.success || r.code !== 0) throw Error(program + " failed (" + r.code + "): " + r.stderr)
    return r.stdout.trim()
  }
  reservedByOther(s: string, serial: string) {
    return [...this.owned.entries()].some(([key, r]) => key !== s && r.serial === serial)
  }
  async list() {
    return avdNames(await this.exec("emulator", ["-list-avds"]))
  }
  status(s: string) {
    const x = this.owned.get(s) ?? this.last.get(s)
    return (
      x && {
        running: this.owned.get(s) === x,
        exit: x.exit,
        id: x.id,
        name: x.avd,
        expectedSerial: x.serial,
        pid: x.pid,
        expiresAt: x.started + 600000,
        logs: x.lines.join(""),
      }
    )
  }
  async start(s: string, avd: string, port: number) {
    if (this.closed || !s || this.starting.has(s) || this.owned.has(s) || !validPort(port))
      throw Error("Select an available even emulator console port and no existing owned process")
    const serial = "emulator-" + port
    if ([...this.owned.values()].some((r) => r.serial === serial || r.avd === avd))
      throw Error("AVD or port already selected in another chat")
    this.starting.add(s)
    let rec: Owned | undefined
    try {
      if (!(await this.list()).includes(avd)) throw Error("Choose an installed AVD name")
      const devices = (await this.exec("adb", ["devices"]))
        .split(/\r?\n/)
        .map((x) => x.trim().split(/\s+/)[0])
        .filter((x) => /^emulator-\d+$/.test(x))
      if (devices.includes(serial)) throw Error("Selected serial is already in use")
      for (const d of devices) {
        const name = await this.exec("adb", ["-s", d, "emu", "avd", "name"])
        if (name.split(/\r?\n/)[0] === avd)
          throw Error("AVD already running; bind that device instead")
      }
      // lsof returns 1 with no matching sockets; any process that holds the console
      // or its adjacent ADB port blocks launch, including non-listening sockets.
      for (const p of [port, port + 1]) {
        const r = await admitted(
          () => this.shell.execute("lsof", { args: ["-nP", "-iTCP:" + p, "-Fp"], timeout: 5000 }),
          "shell:execute",
        )
        if (r.code !== 1 || r.stdout.trim() || r.stderr.trim())
          throw Error("Port " + p + " is busy or could not be checked")
      }
      if (this.closed || [...this.owned.values()].some((r) => r.serial === serial || r.avd === avd))
        throw Error("AVD reservation changed")
      const child = this.shell.spawn(
        "emulator",
        ["-avd", avd, "-port", String(port), "-no-snapshot-save"],
        { timeout: 600000 },
      )
      rec = { id: crypto.randomUUID(), avd, serial, child, started: Date.now(), lines: [] }
      this.owned.set(s, rec)
      this.last.set(s, rec)
      const current = rec
      const drain = async (stream: ReadableStream<string>) => {
        const r = stream.getReader()
        try {
          for (;;) {
            const v = await r.read()
            if (v.done) break
            current.lines.push(v.value)
          }
        } finally {
          r.releaseLock()
        }
      }
      const release = () => {
        if (this.owned.get(s) === current) this.owned.delete(s)
      }
      void Promise.all([drain(child.stdout), drain(child.stderr), child.exited])
        .then(([, , code]) => {
          current.exit ??= "Emulator process exited (" + code + ")"
        })
        .catch((e) => {
          current.exit ??= String(e)
        })
        .then(async () => {
          try {
            await releaseOwnedChild(child)
            release()
          } catch {
            current.exit = "Owned emulator stop unconfirmed; retry Stop on this handle"
          }
        })
      rec.pid = await child.ready
      if (this.closed || this.owned.get(s) !== rec)
        throw Error("Emulator process exited before admission")
      return this.status(s)
    } catch (e) {
      if (rec) {
        try {
          await releaseOwnedChild(rec.child)
          if (this.owned.get(s) === rec) this.owned.delete(s)
        } catch {
          rec.exit = "Owned emulator stop unconfirmed; retry Stop on this handle"
          throw Error(rec.exit)
        }
      }
      throw e
    } finally {
      this.starting.delete(s)
    }
  }
  async readiness(s: string) {
    const r = this.owned.get(s)
    if (!r?.pid) throw Error("No owned AVD startup")
    if (r.exit) return { ready: false, reason: r.exit }
    try {
      // Name alone is not serial identity. And neither proves the child owns the
      // console. The emulator may exec QEMU (same PID), but if it forks, withhold
      // ownership rather than grabbing a separately started emulator.
      const own = await admitted(
        () =>
          this.shell.execute("lsof", {
            args: [
              "-nP",
              "-a",
              "-p",
              String(r.pid),
              "-iTCP:" + r.serial.slice(9),
              "-sTCP:LISTEN",
              "-Fn",
            ],
            timeout: 3000,
          }),
        "shell:execute",
      )
      if (
        !own.success ||
        own.code !== 0 ||
        !own.stdout.split(/\r?\n/).some((s) => s.endsWith(":" + r.serial.slice(9)))
      )
        return { ready: false, reason: "Waiting for child console ownership" }
      const name = await this.exec("adb", ["-s", r.serial, "emu", "avd", "name"])
      if (name.split(/\r?\n/)[0] !== r.avd) throw Error("AVD identity changed")
      const boot = await this.exec("adb", [
        "-s",
        r.serial,
        "shell",
        "getprop",
        "sys.boot_completed",
      ])
      return {
        ready: boot === "1" && this.owned.get(s) === r && !r.exit,
        device: r.serial,
        name: r.avd,
        reason: boot === "1" ? "Boot readback" : "Android still booting",
      }
    } catch {
      return { ready: false, reason: "Expected owned emulator not yet verified" }
    }
  }
  async stop(s: string) {
    const r = this.owned.get(s)
    if (!r) return
    r.exit = "Owned emulator stopping"
    try {
      await releaseOwnedChild(r.child)
    } catch {
      r.exit = "Owned emulator stop unconfirmed; retry Stop on this handle"
      throw Error(r.exit)
    }
    if (this.owned.get(s) === r) this.owned.delete(s)
    r.exit = "Stopped by this session"
  }
  dispose() {
    this.closed = true
    for (const s of this.owned.keys()) void this.stop(s).catch(() => {})
    this.last.clear()
  }
}
