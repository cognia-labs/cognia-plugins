import type { PluginContext } from "@cognia/plugin-sdk"

export type PendingDelivery = { previous?: string; target?: string; nonce?: string }
type Fingerprints = Record<string, string>

export interface SyncState {
  version: 2 | 3
  fingerprints: Fingerprints
  pending?: Record<string, PendingDelivery>
  /** Earliest deletion expiry per persisted segment. Zero means none. */
  segments?: number[]
}

const INLINE_LIMIT = 1024
const SEGMENTS = 32
const DAY = 86_400_000

export const deletionFingerprint = () => `deleted:${Math.ceil(Date.now() / DAY) + 30}`

export class CalendarCheckpointUnavailable extends Error {
  constructor(cause?: unknown) {
    super(
      "Feishu calendar checkpoint unavailable. Restore the checkpoint or reset sync for a full scan.",
      { cause }
    )
    this.name = "CalendarCheckpointUnavailable"
  }
}

function segmentOf(id: string) {
  let value = 0
  for (let i = 0; i < id.length; ++i) value = (Math.imul(value, 31) + id.charCodeAt(i)) | 0
  return (value >>> 0) % SEGMENTS
}

function expiryOf(values: Fingerprints) {
  let earliest = 0
  for (const value of Object.values(values)) {
    if (!value.startsWith("deleted:")) continue
    const expiry = Number(value.slice(8))
    if (!earliest || expiry < earliest) earliest = expiry
  }
  return earliest
}

// A SHA-256 digest takes 44 Base64 characters instead of 64 hex digits.
// Recode the inline map in place before staging any duplicate segment.
function pack(values: Fingerprints): Fingerprints {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (value.startsWith("deleted:")) return [key, value]
      let bytes = ""
      for (let i = 0; i < value.length; i += 2)
        bytes += String.fromCharCode(parseInt(value.slice(i, i + 2), 16))
      return [key, btoa(bytes)]
    })
  )
}

function unpack(values: unknown): Fingerprints {
  if (!values || typeof values !== "object" || Array.isArray(values))
    throw new CalendarCheckpointUnavailable()
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (!key || typeof value !== "string") throw new CalendarCheckpointUnavailable()
      if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
        const digest = Array.from(atob(value), (byte) =>
          byte.charCodeAt(0).toString(16).padStart(2, "0")
        ).join("")
        return [key, digest]
      }
      if (!/^(?:[0-9a-f]{64}|deleted:(?:[0-9a-f]{64}|\d{1,10}))$/.test(value))
        throw new CalendarCheckpointUnavailable()
      return [key, value]
    })
  )
}

function compact(
  values: Fingerprints,
  pending: SyncState["pending"],
  today: number,
  incoming?: Set<string>
) {
  let changed = false
  for (const [key, value] of Object.entries(values)) {
    if (!value.startsWith("deleted:") || (pending && Object.hasOwn(pending, key))) continue
    if (value.length === 72) {
      // Legacy tombstones have no date. Start their retention window on upgrade.
      values[key] = deletionFingerprint()
      changed = true
    } else if (Number(value.slice(8)) <= today && !incoming?.has(key)) {
      delete values[key]
      changed = true
    }
  }
  return changed
}

export function calendarCheckpoint(
  storage: Pick<PluginContext["storage"], "get" | "set">,
  key: string
) {
  const partKey = (index: number) => `${key}:part:${index}`
  const read = async <T>(name: string) => {
    try {
      return await storage.get<T>(name)
    } catch (cause) {
      throw new CalendarCheckpointUnavailable(cause)
    }
  }
  const write = async (name: string, value: unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    await storage.set(name, value)
    if (JSON.stringify(await read(name)) !== JSON.stringify(value))
      throw new Error("Feishu calendar checkpoint could not be saved")
    signal.throwIfAborted()
  }

  async function header(required: boolean) {
    const raw = await read<SyncState | { version: 1 }>(key)
    if (!required && (raw === undefined || raw?.version === 1)) return undefined
    if (!raw || (raw.version !== 2 && raw.version !== 3)) throw new CalendarCheckpointUnavailable()
    if (
      raw.version === 3 &&
      (!Array.isArray(raw.segments) ||
        !raw.segments.length ||
        raw.segments.length > SEGMENTS ||
        !raw.segments.every((n) => Number.isSafeInteger(n) && n >= 0))
    )
      throw new CalendarCheckpointUnavailable()
    if (
      raw.pending !== undefined &&
      (!raw.pending ||
        typeof raw.pending !== "object" ||
        Array.isArray(raw.pending) ||
        Object.values(raw.pending).some(
          (entry) =>
            !entry ||
            typeof entry !== "object" ||
            Array.isArray(entry) ||
            [entry.previous, entry.target, entry.nonce].some(
              (v) => v !== undefined && typeof v !== "string"
            )
        ))
    )
      throw new CalendarCheckpointUnavailable()
    return { ...raw, fingerprints: unpack(raw.fingerprints) }
  }

  // Move one group at a time. Until the header commits, its inline rows are
  // authoritative and a retry can overwrite the unreferenced parts safely.
  async function partition(current: SyncState, signal: AbortSignal) {
    const segments = [...(current.segments ?? [])]
    const packed = pack(current.fingerprints)
    await write(key, { ...current, fingerprints: packed }, signal)
    const remaining = new Map(Object.entries(packed))
    const parts = Array.from({ length: SEGMENTS }, () => new Map<string, string>())
    for (const [id, value] of remaining) parts[segmentOf(id)].set(id, value)
    while (segments.length < SEGMENTS) {
      // Bound duplicate bytes by the space the recoding released, even
      // when consecutive segment numbers contain many more rows than others.
      let staged = 0
      for (let i = segments.length; i < SEGMENTS; ++i) {
        const values = Object.fromEntries(parts[i])
        const size = JSON.stringify(values).length
        if (staged && staged + size > 256 * 1024) break
        await write(partKey(i), values, signal)
        staged += size
        segments.push(expiryOf(values))
        for (const id of parts[i].keys()) remaining.delete(id)
      }
      current = {
        ...current,
        version: 3,
        segments: [...segments],
        fingerprints: Object.fromEntries(remaining),
      }
      await write(key, current, signal)
    }
    return current
  }

  async function load(current: SyncState, ids: string[] | undefined, signal: AbortSignal) {
    const today = Math.floor(Date.now() / DAY)
    const incoming = ids && new Set(ids)
    const changed = compact(current.fingerprints, current.pending, today, incoming)
    if (current.version === 2 && Object.keys(current.fingerprints).length <= INLINE_LIMIT) {
      if (changed) await write(key, current, signal)
      return current
    }
    if ((current.segments?.length ?? 0) < SEGMENTS) current = await partition(current, signal)
    const segments = [...current.segments!]
    const needed = ids && new Set(ids.map(segmentOf))
    const rows = new Map<string, string>()
    let pruned = false
    for (const [index, expiry] of segments.entries()) {
      const due = expiry > 0 && expiry <= today
      if (needed && !needed.has(index) && !due) continue
      const values = unpack(await read(partKey(index)))
      if (due && compact(values, current.pending, today, incoming)) {
        await write(partKey(index), pack(values), signal)
        segments[index] = expiryOf(values)
        pruned = true
      }
      for (const [id, value] of Object.entries(values)) rows.set(id, value)
    }
    if (pruned) await write(key, { ...current, segments }, signal)
    return { ...current, segments, fingerprints: Object.fromEntries(rows) }
  }

  async function save(current: SyncState, signal: AbortSignal, changed: string[] = []) {
    if (!current.segments) return write(key, current, signal)
    const segments = [...current.segments]
    const dirty = new Set(changed.map(segmentOf))
    if (dirty.size) {
      const parts = new Map([...dirty].map((index) => [index, new Map<string, string>()]))
      for (const [id, value] of Object.entries(current.fingerprints))
        parts.get(segmentOf(id))?.set(id, value)
      for (const [index, rows] of parts) {
        const values = Object.fromEntries(rows)
        await write(partKey(index), pack(values), signal)
        segments[index] = expiryOf(values)
      }
    }
    // Pending nonces remain durable until every changed segment is readable.
    await write(key, { ...current, segments, fingerprints: {} }, signal)
    current.segments = segments
  }
  return { header, load, save }
}
