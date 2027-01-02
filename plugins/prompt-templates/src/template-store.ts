/**
 * Prompt-template persistence over the plugin's own storage namespace.
 *
 * One owner for the `template:<name>` key scheme, shared by the slash commands
 * and the Context Workbench panel. Subscribers receive each committed change.
 *
 * Bodies are stored and returned VERBATIM — whatever text went in (newlines,
 * indentation) is what `/template <name>` puts into the composer.
 */

import type { PluginContext } from "@cognia/plugin-sdk"

export const KEY_PREFIX = "template:"

export interface TemplateEntry {
  name: string
  body: string
}

type TemplateStorage = Pick<PluginContext["storage"], "get" | "set" | "remove" | "keys" | "has">

type Saved = "created" | "replaced"
type TemplateChange = ({ type: Saved } & TemplateEntry) | { type: "removed"; name: string }

export interface TemplateStore {
  list(): Promise<string[]>
  readAll(): Promise<TemplateEntry[]>
  read(name: string): Promise<string | undefined>
  save(name: string, body: string, replace?: boolean): Promise<Saved | "exists" | "missing">
  remove(name: string): Promise<boolean | "removedWithoutUndo">
  undo(name: string): Promise<boolean>
  subscribe(listener: (change: TemplateChange) => void): () => void
}

const UNDO_MS = 5 * 60_000
const REVISIONS_KEY = "recent-template-edits"
type Revision = { id: string; expires: number }
type VersionedBody = { body: string; revision: string }
type UndoRecord = Revision & { previous: string; type: "removed" | "replaced" }

function isVersioned(value: unknown): value is VersionedBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "body" in value &&
    typeof value.body === "string" &&
    "revision" in value &&
    typeof value.revision === "string"
  )
}

async function revisionSlot(name: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const undoByStorage = new WeakMap<TemplateStorage, Map<string, UndoRecord>>()
let writeQueue = Promise.resolve()

function serializeWrites<T>(write: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) {
    return navigator.locks.request("cognia:prompt-templates:write", write)
  }
  const result = writeQueue.then(write)
  writeQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

export function createTemplateStore(storage: TemplateStorage): TemplateStore {
  const listeners = new Set<(change: TemplateChange) => void>()
  const emit = (change: TemplateChange) => {
    for (const listener of [...listeners]) listener(change)
  }
  const key = (name: string) => `${KEY_PREFIX}${name}`
  const list = async () =>
    (await storage.keys())
      .filter((k) => k.startsWith(KEY_PREFIX))
      .map((k) => k.slice(KEY_PREFIX.length))
      .sort()
  const read = async (name: string) => {
    const value = await storage.get<unknown>(key(name))
    const body = isVersioned(value) ? value.body : value
    return typeof body === "string" && body.length ? body : undefined
  }

  const revisions = async () => (await storage.get<Record<string, Revision>>(REVISIONS_KEY)) ?? {}
  const recordRemoval = async (name: string): Promise<Revision> => {
    const now = Date.now()
    const recent = await revisions()
    for (const [key, row] of Object.entries(recent)) if (row.expires <= now) delete recent[key]
    const revision = { id: crypto.randomUUID(), expires: now + UNDO_MS }
    recent[await revisionSlot(name)] = revision
    await storage.set(REVISIONS_KEY, recent)
    return revision
  }

  const undo = undoByStorage.get(storage) ?? new Map<string, UndoRecord>()
  undoByStorage.set(storage, undo)
  const mutate = <T>(fn: () => Promise<T>) =>
    serializeWrites(() => {
      for (const [name, change] of undo) if (change.expires <= Date.now()) undo.delete(name)
      return fn()
    })

  return {
    list,
    read,
    async readAll() {
      const names = await list()
      return Promise.all(
        names.map(async (name) => {
          const body = await read(name)
          if (!body) throw new Error("Template body unavailable")
          return { name, body }
        })
      )
    },
    save(name, body, replace = false) {
      return mutate<Saved | "exists" | "missing">(async () => {
        if (!replace && (await storage.has(key(name)))) return "exists"
        const previous = replace ? await read(name) : undefined
        if (replace && previous === undefined) return "missing"
        if (previous === undefined) {
          await storage.set(key(name), body)
          undo.delete(name)
        } else {
          const id = crypto.randomUUID()
          await storage.set<VersionedBody>(key(name), { body, revision: id })
          undo.set(name, { type: "replaced", previous, id, expires: Date.now() + UNDO_MS })
        }
        const type = replace ? "replaced" : "created"
        emit({ type, name, body })
        return type
      })
    },
    remove(name) {
      return mutate(async () => {
        const previous = await read(name)
        if (previous === undefined) return false
        await storage.remove(key(name))
        undo.delete(name)
        try {
          const revision = await recordRemoval(name)
          undo.set(name, { type: "removed", previous, ...revision })
        } catch (error) {
          if (!(
            error instanceof Error &&
            (error.name === "QuotaExceededError" ||
              error.message.startsWith("Plugin storage limit exceeded"))
          )) {
            throw error
          }
        } finally {
          emit({ type: "removed", name })
        }
        return undo.has(name) ? true : "removedWithoutUndo"
      })
    },
    undo(name) {
      return mutate(async () => {
        const last = undo.get(name)
        if (!last) return false
        if (last.type === "replaced") {
          const value = await storage.get<unknown>(key(name))
          if (!isVersioned(value) || value.revision !== last.id) {
            undo.delete(name)
            return false
          }
          await storage.set(key(name), last.previous)
        } else {
          const slot = await revisionSlot(name)
          const recent = await revisions()
          if (recent[slot]?.id !== last.id || (await storage.has(key(name)))) {
            undo.delete(name)
            return false
          }
          const remaining = { ...recent }
          delete remaining[slot]
          if (Object.keys(remaining).length) await storage.set(REVISIONS_KEY, remaining)
          else await storage.remove(REVISIONS_KEY)
          try {
            await storage.set(key(name), last.previous)
          } catch (error) {
            await storage.set(REVISIONS_KEY, recent)
            throw error
          }
        }
        undo.delete(name)
        emit({
          type: last.type === "removed" ? "created" : "replaced",
          name,
          body: last.previous,
        })
        return true
      })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
