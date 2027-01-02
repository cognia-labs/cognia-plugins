/**
 * In-memory example shared-memory adapter for the agent-team-examples plugin.
 *
 * Demonstrates the bidirectional `PluginSharedMemoryAdapterDef` contract end
 * to end (write / read / listChanges / delete / clear) without any external
 * service. Storage is per adapter instance, process-local and volatile — a
 * real adapter would back this with a remote store (GitHub Issue, Lark Wiki,
 * sqlite, …). The orchestrator's mirror writes and
 * `syncSharedMemoryFromAdapter` reverse-pull both exercise this adapter when a
 * team selects it.
 *
 * Built by a factory so every caller (the manifest, each test) owns its own
 * store: there is no module-level state for a test to reach in and reset.
 */

import {
  defineSharedMemoryAdapter,
  type PluginSharedMemoryAdapterDef,
  type SharedMemoryAdapterChangeSet,
  type SharedMemoryEntry,
} from "@cognia/plugin-sdk"

export const DEMO_SHARED_MEMORY_ADAPTER_ID = "cognia-agent-team-examples:in-memory"

export function createDemoSharedMemoryAdapter(): PluginSharedMemoryAdapterDef {
  type Row = { entry: SharedMemoryEntry; sequence: number }
  type Team = { cursor: number; pulled: boolean; rows: Map<string, Row> }
  const store = new Map<string, Team>()
  function team(teamId: string): Team {
    let state = store.get(teamId)
    if (!state) {
      state = { cursor: 0, pulled: false, rows: new Map() }
      store.set(teamId, state)
    }
    return state
  }

  return defineSharedMemoryAdapter({
    id: DEMO_SHARED_MEMORY_ADAPTER_ID,
    name: "In-Memory (example)",
    description:
      "Example adapter: a volatile, process-local mirror that demonstrates the adapter contract. Entries are lost on reload.",
    icon: "Database",
    async write(teamId, entry) {
      const state = team(teamId)
      state.rows.set(entry.key, { entry, sequence: ++state.cursor })
    },
    async read(teamId, key) {
      return store.get(teamId)?.rows.get(key)?.entry
    },
    async listChanges(teamId, sinceVersion = 0): Promise<SharedMemoryAdapterChangeSet> {
      const state = team(teamId)
      const reset = !state.pulled || sinceVersion > state.cursor
      state.pulled = true
      state.cursor = Math.max(sinceVersion, state.cursor)
      const entries = Array.from(state.rows.values())
        .filter((row) => reset || row.sequence > sinceVersion)
        .map((row) => row.entry)
      return { entries, cursor: state.cursor }
    },
    async delete(teamId, key) {
      const state = store.get(teamId)
      if (state?.rows.delete(key)) state.cursor++
    },
    async clear(teamId) {
      const state = store.get(teamId)
      if (state?.rows.size) {
        state.rows.clear()
        state.cursor++
      }
    },
  })
}

/** The instance the plugin manifest contributes. */
export const demoSharedMemoryAdapter = createDemoSharedMemoryAdapter()
