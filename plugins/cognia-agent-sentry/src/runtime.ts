import type { PluginContext } from "@cognia/plugin-sdk"
import { type Scope, type Snapshot, type Summary, type ReadState, type Source, type Change, type FindingCode,
  read, postureOf, surfacesOf, mcpOf, configSurfacesOf, agentsOf, inventoryOf, findingsOf, compare } from "./model"
import { REVIEW_KEY, eventsFor, replaceScope, storeOf, reviewReport, type ReviewAction, type ReviewEvent } from "./review"

export type SentryHost = Pick<PluginContext,"agentConfig"|"externalAgents"|"project"|"storage"|"clipboard"|"configuration"|"ui">
export interface Workspace { id: string; name: string }
export interface State {
  workspaces: Workspace[]
  workspaceError: boolean
  selected: Scope
  busy: boolean
  writing?: boolean
  startedAt?: number
  snapshot?: Snapshot
  history: Summary[]
  changes: Change[]
  reviews: ReviewEvent[]
  reviewsAvailable?: boolean
  failure?: "scope" | "history" | "save" | "copy" | "clear" | "review-read" | "review-save" | "review-clear" | "navigation"
  copied?: boolean
  copiedAt?: number
}
const KEY = "sentry.posture-history.v1"
interface Stored { version: 1; scopes: Array<{ scope: Scope; reports: Summary[] }> }
function historyOf(x: Stored | undefined, scope: Scope): Summary[] {
  if (x?.version !== 1 || !Array.isArray(x.scopes)) return []
  const saved = x.scopes.find(entry => entry.scope === scope)
  return Array.isArray(saved?.reports) ? saved.reports.filter(s => s?.version === 1 && Number.isFinite(s.sampledAt) && Array.isArray(s.findings) && !!s.sources) : []
}
export class SentryRuntime {
  private state: State = { workspaces: [], workspaceError: false, selected: null, busy: false, history: [], changes: [], reviews:[] }
  private listeners = new Set<() => void>()
  private epoch = 0
  private inventoryEpoch = 0
  private dead = false
  private storageBusy = false
  constructor(private host: SentryHost, private now = Date.now) {}
  get = () => this.state
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  private publish(patch: Partial<State>) {
    if (this.dead) return
    this.state = { ...this.state, ...patch }
    this.listeners.forEach(fn => fn())
  }
  async initialize() {
    if (this.dead) return
    const n = ++this.inventoryEpoch
    const projects = await read(() => this.host.project.listProjects())
    if (this.dead || n !== this.inventoryEpoch) return
    if (!projects.ok) { this.publish({workspaceError:true}); return }
    const names = projects.value.map(p => ({ id:p.id, name:p.name }))
    this.publish({ workspaces:names, workspaceError:false })
    const current = this.host.project.getCurrentProjectId()
    if (this.epoch === 0) {
      await this.select(current && names.some(p => p.id === current) ? current : null)
    } else if (this.state.selected && !names.some(p => p.id === this.state.selected)) {
      // An absent project cannot silently become account-only.
      ++this.epoch
      this.publish({ busy:false, snapshot:undefined, history:[], changes:[], reviews:[],reviewsAvailable:false, failure:"scope" })
    }
  }
  async select(scope: Scope) {
    if (this.dead || this.storageBusy) return
    if (scope !== null && !this.state.workspaces.some(w => w.id === scope)) {
      this.publish({failure:"scope"}); return
    }
    const n = ++this.epoch
    this.publish({ selected:scope, busy:false, snapshot:undefined, history:[], changes:[], reviews:[],reviewsAvailable:false, failure:undefined, copied:false })
    const [old,reviews] = await Promise.all([read(() => this.host.storage.get<Stored>(KEY)),read(async()=>storeOf(await this.host.storage.get(REVIEW_KEY)))])
    if (this.dead || n !== this.epoch) return
    this.publish({...old.ok ? {history:historyOf(old.value,scope)} : { failure:"history" as const },reviewsAvailable:reviews.ok,reviews:reviews.ok?eventsFor(reviews.value,scope):[],...!reviews.ok&&old.ok?{failure:"review-read" as const}:{}})
  }
  async refresh(includeExternal: boolean) {
    if (this.dead || this.state.busy || this.storageBusy) return
    const scope = this.state.selected
    if (scope !== null && !this.state.workspaces.some(w => w.id === scope)) { this.publish({failure:"scope"}); return }
    const n = ++this.epoch
    const startedAt = this.now()
    this.publish({busy:true, startedAt, snapshot:undefined, changes:[], failure:undefined, copied:false})
    const [facts, surfaces, agents, runtimes, saved, reviewStore] = await Promise.all([
      read(() => this.host.agentConfig.readFacts({workspaceId:scope})),
      read(() => this.host.agentConfig.listSurfaces({workspaceId:scope})),
      includeExternal ? read(() => this.host.externalAgents.list()) : Promise.resolve(null),
      includeExternal ? read(() => this.host.externalAgents.listRuntimes({refresh:false})) : Promise.resolve(null),
      read(() => this.host.storage.get<Stored>(KEY)),
      read(async()=>storeOf(await this.host.storage.get(REVIEW_KEY))),
    ])
    if (this.dead || n !== this.epoch) return
    if (surfaces.ok && surfaces.value.workspaceId !== scope) {
      this.publish({busy:false,failure:"scope"}); return
    }
    const rows = agents?.ok ? agentsOf(agents.value) : []
    const sources: Record<Source,ReadState> = {
      facts:facts.ok ? "available" : "unavailable",
      surfaces:surfaces.ok ? (surfaces.value.failed.length || surfaces.value.surfaces.some(s => s.unavailable) ? "partial" : "available") : "unavailable",
      external:agents === null ? "not-requested" : agents.ok ? "available" : "unavailable",
      runtimes:runtimes === null ? "not-requested" : runtimes.ok && runtimes.value.available ? "available" : "unavailable",
    }
    const base: Omit<Summary,"findings"> = { version:1, sampledAt:this.now(), sources,
      ...(facts.ok ? {posture:postureOf(facts.value)} : {}),
      ...(surfaces.ok ? {surfaces:surfacesOf(surfaces.value)} : {}),
      ...(agents?.ok ? {external:inventoryOf(rows)} : {}),
      ...(runtimes?.ok && runtimes.value.available ? {runtimes:{
        total:runtimes.value.runtimes.length,
        installed:runtimes.value.runtimes.filter(r => r.resolution === "installed").length,
        unavailable:runtimes.value.runtimes.filter(r => r.resolution === "missing").length,
        packageRunner:runtimes.value.runtimes.filter(r=>r.resolution==="package-runner").length,
        notLocal:runtimes.value.runtimes.filter(r=>r.resolution==="not-local").length,
      }} : {}),
    }
    const summary = {...base, findings:findingsOf(base)}
    const history = saved.ok ? historyOf(saved.value,scope) : []
    this.publish({busy:false, snapshot:{scope,summary,agents:rows,mcp:facts.ok ? mcpOf(facts.value) : [],configSurfaces:surfaces.ok ? configSurfacesOf(surfaces.value) : []}, history, changes:compare(history[0],summary), reviewsAvailable:reviewStore.ok,reviews:reviewStore.ok?eventsFor(reviewStore.value,scope):[], ...(!saved.ok ? {failure:"history" as const} : !reviewStore.ok?{failure:"review-read" as const}: {})})
  }
  cancel() {
    if (this.dead || !this.state.busy) return
    ++this.epoch
    this.publish({busy:false,snapshot:undefined,changes:[],copied:false})
  }
  async save() {
    const snapshot = this.state.snapshot
    if (this.dead || !snapshot || this.state.busy || this.storageBusy) return
    this.storageBusy = true
    this.publish({writing:true})
    const n = this.epoch
    try {
      let old = await this.host.storage.get<Stored>(KEY)
      if (this.dead || n !== this.epoch) return
      if (old?.version !== 1 || !Array.isArray(old.scopes)) old = {version:1,scopes:[]}
      const previous = historyOf(old,snapshot.scope)
      const depth = this.host.configuration.getOrDefault<number>("historyLength",20)
      const reports = [snapshot.summary,...previous.filter(s => s.sampledAt !== snapshot.summary.sampledAt)]
        .slice(0, Number.isInteger(depth) && depth >= 5 && depth <= 100 ? depth : 20)
      await this.host.storage.set(KEY,{version:1,scopes:[...old.scopes.filter(s => s.scope !== snapshot.scope),{scope:snapshot.scope,reports}]} satisfies Stored)
      if (n === this.epoch) this.publish({history:reports,changes:compare(previous.find(s=>s.sampledAt!==snapshot.summary.sampledAt),snapshot.summary),failure:undefined})
    } catch { this.publish({failure:"save"}) }
    finally { this.storageBusy = false; this.publish({writing:false}) }
  }
  async clear() {
    if (this.dead || this.storageBusy || this.state.busy) return
    const scope = this.state.selected
    this.storageBusy = true
    this.publish({writing:true})
    try {
      const old = await this.host.storage.get<Stored>(KEY)
      if (old?.version === 1 && Array.isArray(old.scopes))
        await this.host.storage.set(KEY,{version:1,scopes:old.scopes.filter(s => s.scope !== scope)} satisfies Stored)
      this.publish({history:[],changes:this.state.snapshot ? compare(undefined,this.state.snapshot.summary) : [],failure:undefined})
    } catch { this.publish({failure:"clear"}) }
    finally { this.storageBusy = false; this.publish({writing:false}) }
  }
  async mark(code:FindingCode,action:ReviewAction) {
    const snapshot=this.state.snapshot
    if(this.dead||!snapshot||this.state.busy||this.storageBusy)return
    const finding=snapshot.summary.findings.find(f=>f.code===code)
    if(!finding)return
    this.storageBusy=true
    this.publish({writing:true,copied:false})
    try {
      const store=storeOf(await this.host.storage.get(REVIEW_KEY))
      if(this.dead)return
      const previous=eventsFor(store,snapshot.scope)
      const current=previous.find(x=>x.code===code)
      // Repeated click does not create a duplicate event for the same observation.
      if(current?.action===action&&current.sampledAt===snapshot.summary.sampledAt&&current.count===finding.count) {
        this.publish({reviews:previous,reviewsAvailable:true,failure:undefined});return
      }
      const at=this.now()
      const id=globalThis.crypto?.randomUUID?.()??String(at)+":"+String(previous.length)
      const event:ReviewEvent={id,at,code,action,source:finding.source,sampledAt:snapshot.summary.sampledAt,
        ...(finding.count!==undefined?{count:finding.count}:{})}
      const next=[event,...previous]
      await this.host.storage.set(REVIEW_KEY,replaceScope(store,snapshot.scope,next))
      if(this.state.selected===snapshot.scope)this.publish({reviews:next,reviewsAvailable:true,failure:undefined})
    }catch{this.publish({failure:"review-save"})}
    finally{this.storageBusy=false;this.publish({writing:false})}
  }
  async clearReviews() {
    if(this.dead||this.state.busy||this.storageBusy)return
    const scope=this.state.selected
    this.storageBusy=true
    this.publish({writing:true,copied:false})
    try {
      const store=storeOf(await this.host.storage.get(REVIEW_KEY))
      if(this.dead)return
      await this.host.storage.set(REVIEW_KEY,replaceScope(store,scope,[]))
      if(this.state.selected===scope)this.publish({reviews:[],reviewsAvailable:true,failure:undefined})
    }catch{this.publish({failure:"review-clear"})}
    finally{this.storageBusy=false;this.publish({writing:false})}
  }
  async openSettings(target:"agent"|"mcp"|"settings"|"prompts") {
    if(this.dead)return
    // Fixed native routes, not externally supplied URLs. Only UI navigation.
    const href=target==="agent"?"/settings?section=agents":target==="mcp"?"/settings?section=mcp":target==="prompts"?"/settings?section=prompts":"/settings"
    try{await this.host.ui.navigate(href)}catch{this.publish({failure:"navigation"})}
  }
  async copy(sampledAt?:number,comparisonBeforeAt?:number) {
    if (this.dead || this.state.busy || this.storageBusy) return
    const current=this.state.snapshot
    const historical=sampledAt===undefined?undefined:current?.summary.sampledAt===sampledAt?current.summary:this.state.history.find(s=>s.sampledAt===sampledAt)
    const summary=sampledAt===undefined?current?.summary:historical
    if(!summary)return
    const n = this.epoch
    const previous=comparisonBeforeAt===undefined?this.state.history.find(s=>s.sampledAt<summary.sampledAt):this.state.history.find(s=>s.sampledAt===comparisonBeforeAt&&s.sampledAt<summary.sampledAt)
    if(comparisonBeforeAt!==undefined&&!previous)return
    // Don't attach later annotations to an earlier observation.
    const annotations=this.state.reviews.filter(e=>e.sampledAt<=summary.sampledAt)
    try {
      await this.host.clipboard.writeText(reviewReport(summary,this.state.selected,annotations,previous,this.state.reviewsAvailable===true))
      if (n === this.epoch) this.publish({copied:true,copiedAt:summary.sampledAt,failure:undefined})
    } catch { if(n === this.epoch) this.publish({failure:"copy"}) }
  }
  dispose() { this.dead = true; ++this.epoch; ++this.inventoryEpoch; this.listeners.clear() }
}
