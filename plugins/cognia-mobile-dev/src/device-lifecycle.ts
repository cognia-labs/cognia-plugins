import type { PluginContext } from "@cognia/plugin-sdk"
import {
  applyDeviceEnvironment,
  listDeviceSnapshots,
  parseEnvironmentOperation,
} from "./device-environment"
import { origin, type Binding } from "./runtime"

type Host = Pick<PluginContext, "shell" | "network">
type Snapshot = Awaited<ReturnType<typeof listDeviceSnapshots>>["snapshots"][number]
type Own = { epoch: string; serial: string; row: Snapshot }
type Verify = () => Promise<void>
const uncertainty =
  "Snapshot action result not confirmed; effects may have occurred. Inspect the device before continuing."
const check = (signal?: AbortSignal) => {
  if (signal?.aborted) throw Error("Cancelled before snapshot dispatch")
}
const same = (a: Snapshot, b: Snapshot) =>
  a.id === b.id && a.tag === b.tag && a.size === b.size && a.date === b.date
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v)

/**
 * Ownership is established by successful save AND fresh readback in the current
 * binding, never by a name prefix or a caller assertion. Rebinding deliberately
 * loses mutation authority. External snapshots remain read-only.
 */
export class OwnedSnapshots {
  private entries = new Map<string, Map<string, Own>>()
  private active = new Set<string>()
  private closed = false
  constructor(private readonly host: Host) {}

  private ensure(s: string, b: Binding, epoch: string, signal?: AbortSignal) {
    origin(b)
    check(signal)
    if (this.closed || !s || !epoch || b.platform !== "android")
      throw Error("An active Android binding is required for snapshots")
  }

  private async guard<T>(s: string, run: () => Promise<T>) {
    if (this.active.has(s)) throw Error("Snapshot operation in progress")
    this.active.add(s)
    try {
      return await run()
    } finally {
      this.active.delete(s)
    }
  }

  private match(s: string, b: Binding, epoch: string, row: Snapshot) {
    const owner = this.entries.get(s)?.get(row.tag)
    return !!owner && owner.epoch === epoch && owner.serial === b.id && same(owner.row, row)
  }

  async list(s: string, b: Binding, epoch: string, signal?: AbortSignal) {
    this.ensure(s, b, epoch, signal)
    const listing = await listDeviceSnapshots(this.host, b, signal)
    this.ensure(s, b, epoch, signal)
    return {
      ...listing,
      snapshots: listing.snapshots.map((row) => ({
        ...row,
        owned:
          listing.snapshots.filter((r) => r.tag === row.tag).length === 1 &&
          this.match(s, b, epoch, row),
      })),
    }
  }

  async save(
    s: string,
    b: Binding,
    epoch: string,
    input: unknown,
    verify: Verify,
    signal?: AbortSignal,
  ) {
    this.ensure(s, b, epoch, signal)
    const op = parseEnvironmentOperation(input)
    if (op.kind !== "save-snapshot") throw Error("Expected save-snapshot")
    return this.guard(s, async () => {
      await verify()
      this.ensure(s, b, epoch, signal)
      const receipt = await applyDeviceEnvironment(this.host, b, op, signal)
      const name = receipt.snapshotName
      if (!name) throw Error(uncertainty)
      // A save acknowledged by the console remains acknowledged if listing
      // fails; do not claim ownership, and expose the generated tag for review.
      let verified = false
      try {
        await verify()
        this.ensure(s, b, epoch, signal)
        const listing = await listDeviceSnapshots(this.host, b, signal)
        await verify()
        this.ensure(s, b, epoch, signal)
        const matches = listing.snapshots.filter((r) => r.tag === name)
        if (matches.length === 1 && matches[0].id) {
          let map = this.entries.get(s)
          if (!map) {
            map = new Map()
            this.entries.set(s, map)
          }
          map.set(name, { epoch, serial: b.id, row: matches[0] })
          verified = true
        }
      } catch {
        /* no authority on uncertain readback */
      }
      return { ...receipt, owned: verified, ownership: verified ? "verified" : "unverified" }
    })
  }

  async mutate(
    s: string,
    b: Binding,
    epoch: string,
    operation: "load" | "delete",
    tag: string,
    verify: Verify,
    onDispatch?: () => void,
    signal?: AbortSignal,
  ) {
    this.ensure(s, b, epoch, signal)
    if (operation !== "load" && operation !== "delete") throw Error("Unknown snapshot operation")
    if (typeof tag !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(tag))
      throw Error("Invalid snapshot tag")
    // Loading rollback requires the caller's invalidation hook; even an
    // unknown transport outcome invalidates all runtime continuity.
    if (operation === "load" && !onDispatch)
      throw Error("Restore requires a runtime invalidation callback")
    return this.guard(s, async () => {
      const owner = this.entries.get(s)?.get(tag)
      if (!owner || owner.epoch !== epoch || owner.serial !== b.id)
        throw Error("Only a snapshot saved and confirmed by this current binding can be changed")
      const list = await listDeviceSnapshots(this.host, b, signal)
      const matches = list.snapshots.filter((r) => r.tag === tag)
      if (matches.length !== 1 || !same(owner.row, matches[0]))
        throw Error("Snapshot listing changed; mutation not dispatched")
      await verify()
      this.ensure(s, b, epoch, signal)
      if (this.entries.get(s)?.get(tag) !== owner) throw Error("Snapshot ownership changed")
      // Revoke permission before any mutation dispatch. No automatic retry
      // after unknown receipt, even if the user sees the old snapshot.
      if (operation === "load") this.entries.delete(s)
      else this.entries.get(s)?.delete(tag)
      onDispatch?.()
      let response
      try {
        response = await this.host.network.post<unknown>(
          origin(b) + "/helper/" + encodeURIComponent(b.id) + "/action",
          { action: "snapshot", op: operation, name: tag },
          { timeout: operation === "load" ? 220000 : 190000, signal },
        )
      } catch {
        throw Error(uncertainty)
      }
      if (
        !response.ok ||
        !object(response.data) ||
        response.data.ok !== true ||
        !object(response.data.result) ||
        response.data.result.op !== operation ||
        response.data.result.name !== tag
      )
        throw Error(uncertainty)
      const receipt = {
        device: b.id,
        platform: b.platform,
        operation,
        snapshotName: tag,
        status: "acknowledged" as const,
        appVerified: false,
      }
      if (operation === "load")
        return {
          ...receipt,
          requiresRebind: true,
          reachable: response.data.result.reachable === true,
          absenceVerified: false,
        }
      // Acknowledged deletion is not a verified absence without fresh listing.
      let absenceVerified = false
      try {
        await verify()
        this.ensure(s, b, epoch, signal)
        const latest = await listDeviceSnapshots(this.host, b, signal)
        await verify()
        this.ensure(s, b, epoch, signal)
        absenceVerified =
          (latest.snapshots.length !== 0 || latest.emptyListVerified) &&
          !latest.snapshots.some((r) => r.tag === tag)
      } catch {
        /* report acknowledged only */
      }
      return { ...receipt, requiresRebind: false, reachable: false, absenceVerified }
    })
  }

  drop(s: string) {
    this.entries.delete(s)
  }
  dispose() {
    this.closed = true
    this.entries.clear()
  }
}
