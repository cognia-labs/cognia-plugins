import type { PluginContext } from "@cognia/plugin-sdk"

export const PLUGIN_ID = "cognia-agent-sentry"
export const VIEW_ID = "agent-sentry"
export const OPEN_COMMAND = "sentry.open"
export const ACCOUNT = "account:"
export type Scope = string | null

type Facts = Awaited<ReturnType<PluginContext["agentConfig"]["readFacts"]>>
type Listing = Awaited<ReturnType<PluginContext["agentConfig"]["listSurfaces"]>>
type Agent = Awaited<ReturnType<PluginContext["externalAgents"]["list"]>>[number]
export type Source = "facts" | "surfaces" | "external" | "runtimes"
export type ReadState = "available" | "partial" | "unavailable" | "not-requested"
export type FindingCode = "no-instructions" | "hooks-unverified" | "external-attention" |
  "facts-unavailable" | "surfaces-incomplete" | "external-unavailable" | "runtimes-unavailable" | "permission-metadata-unknown" | "external-state-review"
export interface Finding {
  code: FindingCode
  count?: number
  severity: "review" | "unknown"
  source: Source
}
export interface CountRow { key: string; count: number }
export interface Posture {
  instructionsEnabled: boolean
  instructionMode?: string
  includesGlobal?: boolean
  loadsProjectAgents?: boolean
  hooksAvailable: boolean
  hooks: number | null
  permissions: CountRow[]
  permissionOrigins: CountRow[]
  hookScopes: CountRow[]
  mcpEnabled: number
  mcpDisabled: number
  skillsEnabled: number
  skillsTotal: number
  skillsBuiltIn: number
}
export interface SurfaceInventory { kinds: CountRow[]; total: number; modified: number; unavailable: number; failed: number }
export interface AgentAsset {
  // Names and ids are UI-only; never persisted or exported.
  id: string; name: string; enabled: boolean; protocol: string; connection: string; readiness: string; isolation: string
}
export interface ExternalInventory { total: number; enabled: number; attention: number; protocols: CountRow[]; sharedEnabled?:number }
export interface RuntimeInventory { total: number; installed: number; unavailable: number; packageRunner?:number; notLocal?:number }
export interface Summary {
  version: 1
  sampledAt: number
  sources: Record<Source, ReadState>
  posture?: Posture
  surfaces?: SurfaceInventory
  external?: ExternalInventory
  runtimes?: RuntimeInventory
  findings: Finding[]
}
export interface McpAsset { id:string; name:string; enabled:boolean; transport:string; pluginOwned:boolean }
export interface SurfaceAsset { key:string; name:string; kind:string; modified:boolean; unavailable:boolean; builtIn:boolean }
export interface Snapshot { scope: Scope; summary: Summary; agents: AgentAsset[]; mcp: McpAsset[]; configSurfaces: SurfaceAsset[] }
export type IssueResult<T> = { ok: true; value: T } | { ok: false }
export async function read<T>(fn: () => Promise<T>): Promise<IssueResult<T>> {
  try { return { ok: true, value: await fn() } } catch { return { ok: false } }
}
export function counts(keys: readonly string[]): CountRow[] {
  const result = new Map<string, number>()
  for (const key of keys) result.set(key, (result.get(key) ?? 0) + 1)
  return [...result].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ key, count }))
}
// Fixed categories only in reports: no names, patterns, paths, command arguments, URLs or credentials.
export function postureOf(f: Facts): Posture {
  return {
    instructionsEnabled: f.instructions.enabled,
    instructionMode:f.instructions.mode,includesGlobal:f.instructions.includeGlobal,loadsProjectAgents:f.instructions.loadProjectAgents,
    hooksAvailable: f.hooksAvailable,
    hooks: f.hooksAvailable ? f.hooks.length : null,
    permissions: counts(f.permissionRules.map(({ verdict }) =>
      verdict === "allow" || verdict === "ask" || verdict === "deny" ? verdict : "other")),
    permissionOrigins: counts(f.permissionRules.map(({origin}) => ["cognia-tools","cognia-commands","claude-user","claude-project","claude-local"].includes(origin) ? origin : "other")),
    hookScopes: f.hooksAvailable ? counts(f.hooks.map(({scope})=>["user","project","local"].includes(scope)?scope:"other")) : [],
    mcpEnabled: f.mcpServers.filter(x => x.enabled).length,
    mcpDisabled: f.mcpServers.filter(x => !x.enabled).length,
    skillsEnabled: f.skills.enabled, skillsTotal: f.skills.total, skillsBuiltIn: f.skills.builtIn,
  }
}
const SURFACE_KINDS = new Set(["feature-template","role","procedure","project-rule","runtime-baseline","protocol","composer-template","agent-definition"])
function kindOf(kind:string):string { return SURFACE_KINDS.has(kind) ? kind : "other" }
export function mcpOf(f:Facts):McpAsset[] {
  return f.mcpServers.map(x=>({id:x.id,name:x.name,enabled:x.enabled,transport:x.transport,pluginOwned:x.pluginOwned}))
}
export function configSurfacesOf(s:Listing):SurfaceAsset[] {
  return s.surfaces.map(x=>({key:x.key,name:x.name,kind:kindOf(x.kind),modified:x.modified,unavailable:!!x.unavailable,builtIn:x.builtIn}))
}
export function surfacesOf(s: Listing): SurfaceInventory {
  return {
    kinds: counts(s.surfaces.map(x => kindOf(x.kind))),
    total: s.surfaces.length, modified: s.surfaces.filter(x => x.modified).length,
    unavailable: s.surfaces.filter(x => x.unavailable).length, failed: s.failed.length,
  }
}
const PROTOCOLS = new Set(["acp","codex-app-server","codex-siwc-app-server","pi-rpc","opencode-v2","dsh-sdk","a2a","aider-cli"])
export function agentsOf(items: Agent[]): AgentAsset[] {
  return items.map(x => ({
    id: x.id, name: x.name, enabled: x.enabled, protocol: PROTOCOLS.has(x.protocol) ? x.protocol : "other",
    connection: x.connectionStatus, readiness: x.readiness.state, isolation: x.stateIsolation,
  }))
}
export function inventoryOf(items: AgentAsset[]): ExternalInventory {
  return { total: items.length, enabled: items.filter(x => x.enabled).length,
    attention: items.filter(x => x.enabled && (x.readiness === "blocked" || x.readiness === "error")).length,
    protocols: counts(items.map(x => x.protocol)),sharedEnabled:items.filter(x=>x.enabled&&x.isolation==="shared").length }
}
export function findingsOf(s: Omit<Summary,"findings">): Finding[] {
  const result: Finding[] = []
  const add = (code: FindingCode, severity: Finding["severity"], source: Source, count?: number) =>
    result.push({ code, severity, source, ...(count !== undefined ? { count } : {}) })
  if (s.sources.facts === "unavailable") add("facts-unavailable", "unknown", "facts")
  if (s.posture && !s.posture.instructionsEnabled) add("no-instructions", "review", "facts")
  const other=s.posture?.permissions.find(x=>x.key==="other")?.count
  if(other) add("permission-metadata-unknown","unknown","facts",other)
  if(s.external?.sharedEnabled) add("external-state-review","review","external",s.external.sharedEnabled)
  if (s.posture && !s.posture.hooksAvailable) add("hooks-unverified", "unknown", "facts")
  if (s.sources.surfaces === "unavailable" || s.sources.surfaces === "partial")
    add("surfaces-incomplete", "unknown", "surfaces", s.surfaces?.failed)
  if (s.external?.attention) add("external-attention", "review", "external", s.external.attention)
  if (s.sources.external === "unavailable") add("external-unavailable", "unknown", "external")
  if (s.sources.runtimes === "unavailable") add("runtimes-unavailable", "unknown", "runtimes")
  return result
}
// Never label resolved findings if the corresponding source is unavailable or wasn't requested.
export interface Change { kind: "new" | "still" | "not-seen" | "unverified"; code: FindingCode }
export function compare(previous: Summary | undefined, next: Summary): Change[] {
  const prior = new Map(previous?.findings.map(f => [f.code, f]) ?? [])
  const current = next.findings.map(f => ({ kind: prior.has(f.code) ? "still" as const : "new" as const, code: f.code }))
  const missing = [...prior.values()].filter(f => !next.findings.some(n => n.code === f.code))
    .map(f => ({ kind: next.sources[f.source] === "available" ? "not-seen" as const : "unverified" as const, code: f.code }))
  return [...current,...missing]
}
export function report(summary: Summary, scope?: Scope): string {
  return JSON.stringify({
    schema: "cognia-agent-sentry/posture-v1",
    evidence: "configuration-and-readiness-observation-only",
    runtimeEnforcement: "not-verified",
    scopeKind: scope === null ? "account" : scope === undefined ? "not-specified" : "workspace",
    scope: "explicit workspace selection; facts include account-level settings/MCP/Skills and desktop primary-root Claude facts; external/runtime inventory (if requested) is account-level",
    summary,
  }, null, 2)
}
