import { compare, type Finding, type FindingCode, type Scope, type Summary, type Source, type ReadState } from "./model"

export const REVIEW_KEY = "sentry.finding-review.v1"
export const ACTIONS = ["acknowledged","follow-up","reopened"] as const
export type ReviewAction = typeof ACTIONS[number]
export interface ReviewEvent {
  id: string
  at: number
  code: FindingCode
  action: ReviewAction
  source: Source
  /** The specific observation reviewed, never an Agent operation ID. */
  sampledAt: number
  count?: number
}
export interface ReviewStore { version:1; scopes: Array<{scope:Scope; events: ReviewEvent[]}> }
const CODE_SET = new Set<string>(["no-instructions","hooks-unverified","external-attention",
  "facts-unavailable","surfaces-incomplete","external-unavailable","runtimes-unavailable",
  "permission-metadata-unknown","external-state-review"])
const SOURCES = new Set<string>(["facts","surfaces","external","runtimes"])
export function validReview(x: unknown): x is ReviewEvent {
  if (!x || typeof x !== "object") return false
  const r = x as ReviewEvent
  return typeof r.id === "string" && Number.isFinite(r.at) && Number.isFinite(r.sampledAt) &&
    CODE_SET.has(r.code) && (ACTIONS as readonly string[]).includes(r.action) && SOURCES.has(r.source) &&
    (r.count === undefined || Number.isSafeInteger(r.count) && r.count >= 0)
}
export function storeOf(x: unknown): ReviewStore {
  if (x === undefined || x === null) return {version:1,scopes:[]}
  if(typeof x!=="object")throw new Error("Invalid review store")
  const s = x as ReviewStore
  if(s.version!==1||!Array.isArray(s.scopes)||s.scopes.some(row=>!row||(row.scope!==null&&typeof row.scope!=="string")||!Array.isArray(row.events)||row.events.some(e=>!validReview(e))))throw new Error("Invalid review store")
  if(new Set(s.scopes.map(r=>r.scope)).size!==s.scopes.length)throw new Error("Invalid duplicate review scope")
  // Project identity and selected, fixed-format fields only. No free-text review notes.
  return {version:1,scopes:s.scopes.filter(row=>row && (row.scope===null||typeof row.scope==="string") && Array.isArray(row.events))
    .map(row=>({scope:row.scope,events:row.events.filter(validReview).map(e=>({
      id:e.id,at:e.at,code:e.code,action:e.action,source:e.source,sampledAt:e.sampledAt,...(e.count===undefined?{}:{count:e.count})
    }))}))}
}
export function eventsFor(store:ReviewStore,scope:Scope): ReviewEvent[] {
  return store.scopes.find(row=>row.scope===scope)?.events ?? []
}
export function replaceScope(store:ReviewStore,scope:Scope,events:ReviewEvent[]): ReviewStore {
  return {version:1,scopes:[...store.scopes.filter(row=>row.scope!==scope),...(events.length?[{scope,events}]:[])]}
}
export interface ReviewView {
  action?: ReviewAction
  event?: ReviewEvent
  stale: boolean
}
/** A review is a person's triage annotation, NEVER a risk disposition or enforcement verdict. */
export function reviewOf(finding:Finding,events:readonly ReviewEvent[],sampledAt?:number):ReviewView {
  const event=events.find(e=>e.code===finding.code)
  if (!event) return {stale:false}
  return {action:event.action,event,stale:event.source!==finding.source||event.count!==finding.count||(sampledAt!==undefined&&event.sampledAt!==sampledAt)}
}
export interface SourceChange { source: Source; before: ReadState; after: ReadState }
export interface MetricChange { key:string; before:number; after:number; source:Source }
export interface SummaryDiff { beforeAt:number; afterAt:number; sources:SourceChange[]; metrics:MetricChange[] }
export function diffSummary(before:Summary,after:Summary):SummaryDiff {
  const sources=(["facts","surfaces","external","runtimes"] as const)
    .filter(k=>before.sources[k]!==after.sources[k])
    .map(source=>({source,before:before.sources[source],after:after.sources[source]}))
  const metrics:MetricChange[]=[]
  function add(source:Source,key:string,a:number|null|undefined,b:number|null|undefined) {
    if(before.sources[source]!=="available"||after.sources[source]!=="available")return
    if(typeof a==="number" && typeof b==="number" && a!==b)metrics.push({key,before:a,after:b,source})
  }
  const p=before.posture,q=after.posture
  add("facts","mcpEnabled",p?.mcpEnabled,q?.mcpEnabled);add("facts","mcpDisabled",p?.mcpDisabled,q?.mcpDisabled)
  add("facts","skillsEnabled",p?.skillsEnabled,q?.skillsEnabled);add("facts","skillsTotal",p?.skillsTotal,q?.skillsTotal)
  add("facts","hooks",p?.hooks,q?.hooks);add("facts","permissionRules",p?.permissions.reduce((a,b)=>a+b.count,0),q?.permissions.reduce((a,b)=>a+b.count,0))
  add("surfaces","surfacesTotal",before.surfaces?.total,after.surfaces?.total)
  add("surfaces","surfacesModified",before.surfaces?.modified,after.surfaces?.modified)
  add("external","externalTotal",before.external?.total,after.external?.total)
  add("external","externalEnabled",before.external?.enabled,after.external?.enabled)
  add("external","externalAttention",before.external?.attention,after.external?.attention)
  add("runtimes","runtimesInstalled",before.runtimes?.installed,after.runtimes?.installed)
  add("runtimes","runtimesMissing",before.runtimes?.unavailable,after.runtimes?.unavailable)
  return {beforeAt:before.sampledAt,afterAt:after.sampledAt,sources,metrics}
}
export function reviewReport(summary:Summary,scope:Scope,events:readonly ReviewEvent[],before?:Summary,reviewHistoryAvailable=true):string {
  // Fixed fields, no review or asset display names, no project identifiers.
  const reviews=summary.findings.map(f=>{
    const current=reviewOf(f,events,summary.sampledAt)
    return {code:f.code,annotation:reviewHistoryAvailable?(current.action??"not-reviewed"):"unknown",stale:current.stale,
      ...(current.event?{reviewedAt:current.event.at,reviewedObservationAt:current.event.sampledAt}:{})}
  })
  return JSON.stringify({schema:"cognia-agent-sentry/posture-review-v2",evidence:"configuration-and-readiness-observation-only",
    runtimeEnforcement:"not-verified",reviewHistory:reviewHistoryAvailable?"available":"unknown",scopeKind:scope===null?"account":"workspace",summary,reviews,
    ...(before?{comparison:{...diffSummary(before,summary),findings:compare(before,summary)}}:{})},null,2)
}
