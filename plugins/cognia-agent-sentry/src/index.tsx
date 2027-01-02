import { useSyncExternalStore, useState, useEffect } from "react"
import { definePlugin, definePluginManifest, type PluginContext, type PluginViewProps } from "@cognia/plugin-sdk"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Alert, AlertDescription, Badge, Button, Card, CardContent, CardHeader, CardTitle, ScrollArea,
  Select, SelectTrigger, SelectValue, SelectContent, SelectItem, Tabs, TabsList, TabsTrigger, TabsContent,
  Separator, Checkbox, Label, Input } from "@cognia/plugin-ui"
import manifestJson from "../plugin.json"
import { SentryRuntime, type State } from "./runtime"
import { PLUGIN_ID, VIEW_ID, OPEN_COMMAND, ACCOUNT, type Summary, type Source, type CountRow, compare } from "./model"
import { diffSummary, reviewOf, type ReviewAction } from "./review"

export const manifest = definePluginManifest(manifestJson)
let runtime: SentryRuntime | null = null
const listeners = new Set<() => void>()
function setRuntime(value: SentryRuntime | null) { runtime = value; listeners.forEach(fn => fn()) }
function subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } }
function getRuntime() { return runtime }

export function activateSentry(ctx: PluginContext) {
  const instance = new SentryRuntime(ctx)
  setRuntime(instance)
  ctx.lifecycle.onDispose(() => {
    instance.dispose()
    if (runtime === instance) setRuntime(null)
  }, PLUGIN_ID + ":runtime")
  return {
    runtime:instance,
    hooks:{
      onCommand: async (command: string) => {
        if (command !== OPEN_COMMAND && command !== "sentry") return false
        await ctx.ui.openViewContainer(VIEW_ID)
        void instance.initialize()
        return true
      },
    },
  }
}
export default definePlugin({
  manifest,
  activate:(ctx:PluginContext) => activateSentry(ctx).hooks,
})

type T = ReturnType<typeof usePluginTranslations>
const SOURCES: Source[] = ["facts","surfaces","external","runtimes"]
function Metric({title,value}:{title:string;value:number|string}) {
  return <Card><CardHeader className="p-3 pb-1"><CardTitle className="text-xs font-normal">{title}</CardTitle></CardHeader>
    <CardContent className="p-3 pt-1"><span className="text-2xl font-semibold tabular-nums">{value}</span></CardContent></Card>
}
function Counts({rows,t}:{rows:CountRow[];t:T}) {
  return rows.length ? <div className="flex flex-wrap gap-2">{rows.map(({key,count}) =>
    <Badge key={key} variant="outline">{key === "other" ? t("other") : ["feature-template","role","procedure","project-rule","runtime-baseline","protocol","composer-template","agent-definition"].includes(key) ? t("kind."+key) : key}: {count}</Badge>)}</div>
    : <p className="text-xs text-muted-foreground">{t("noneObserved")}</p>
}
function Evidence({summary,t}:{summary:Summary;t:T}) {
  return <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("coverage")}</CardTitle></CardHeader>
    <CardContent className="space-y-2 p-3 pt-0">{SOURCES.map(source =>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm" key={source}>
        <span>{t("source."+source)}</span><Badge variant="outline">{t("state."+summary.sources[source])}</Badge></div>)}
      <Separator /><div className="flex flex-wrap justify-between gap-2"><span className="text-sm">{t("runtimeEnforcement")}</span>
        <Badge variant="secondary">{t("notVerified")}</Badge></div>
      <p className="text-xs text-muted-foreground">{t("coverageHint")}</p></CardContent></Card>
}
function Overview({summary,t}:{summary:Summary;t:T}) {
  return <div className="space-y-3">
    <div className="grid grid-cols-2 gap-2">
      <Metric title={t("metric.findings")} value={summary.findings.length}/>
      <Metric title={t("metric.mcp")} value={summary.posture?.mcpEnabled ?? t("unknown")}/>
      <Metric title={t("metric.surfaces")} value={summary.surfaces?.total ?? t("unknown")}/>
      <Metric title={t("metric.external")} value={summary.external?.enabled ?? t("unknown")}/>
    </div><Evidence summary={summary} t={t}/>
  </div>
}
function Assets({state,t,instance}:{state:State;t:T;instance:SentryRuntime}) {
  const s=state.snapshot!.summary
  const p=s.posture
  const [query,setQuery]=useState("")
  const matches=(x:string)=>x.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  return <div className="space-y-3">
    <Input aria-label={t("assetSearch")} placeholder={t("assetSearch")} value={query} onChange={e=>setQuery(e.target.value)}/>
    <p className="text-xs text-muted-foreground">{t("factsScope")}</p>
    <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("configuration")}</CardTitle></CardHeader>
    <CardContent className="space-y-2 p-3 pt-0">{p ? <>
      <div className="flex justify-between text-sm"><span>{t("instructions")}</span><Badge variant="outline">{t(p.instructionsEnabled?"enabled":"disabled")}</Badge></div>
      <div className="flex justify-between text-sm"><span>{t("hooks")}</span><Badge variant="outline">{p.hooks ?? t("unknown")}</Badge></div>
      {p.hooksAvailable && <Counts rows={p.hookScopes??[]} t={t}/>}
      <div className="flex flex-wrap gap-2 text-xs"><Badge variant="outline">{t("instructionMode")}: {p.instructionMode??t("unknown")}</Badge>{p.includesGlobal!==undefined&&<Badge variant="outline">{t("includesGlobal")}: {t(p.includesGlobal?"enabled":"disabled")}</Badge>}{p.loadsProjectAgents!==undefined&&<Badge variant="outline">{t("loadsProjectAgents")}: {t(p.loadsProjectAgents?"enabled":"disabled")}</Badge>}</div>
      <div className="text-sm">{t("permissionRules")}</div><Counts rows={p.permissions} t={t}/>
      <div className="text-sm">{t("ruleOrigins")}</div><Counts rows={p.permissionOrigins??[]} t={t}/>
      <Separator/><Button size="sm" variant="outline" onClick={()=>void instance.openSettings("mcp")}>{t("manageMcp")}</Button><p className="text-sm">{t("mcpCounts",{enabled:p.mcpEnabled, disabled:p.mcpDisabled})}</p>
      <p className="text-sm">{t("skillsCounts",{enabled:p.skillsEnabled,total:p.skillsTotal,builtIn:p.skillsBuiltIn})}</p>
      {state.snapshot!.mcp.filter(x=>matches(x.name)).map(x=><div key={x.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs"><span className="flex-1 break-all">{x.name}</span><Badge variant="outline">{x.transport}</Badge><Badge variant="outline">{t(x.enabled?"enabled":"disabled")}</Badge><Badge variant="secondary">{t(x.pluginOwned?"pluginOwned":"userOrHost")}</Badge></div>)}
    </> : <p>{t("state.unavailable")}</p>}</CardContent></Card>
    <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("source.surfaces")}</CardTitle></CardHeader>
      <CardContent className="space-y-2 p-3 pt-0">{s.surfaces ? <>
        <p className="text-sm">{t("surfaceCounts",{total:s.surfaces.total,modified:s.surfaces.modified,unavailable:s.surfaces.unavailable,failed:s.surfaces.failed})}</p>
        <Button size="sm" variant="outline" onClick={()=>void instance.openSettings("prompts")}>{t("managePrompts")}</Button><Counts rows={s.surfaces.kinds} t={t}/>
        {state.snapshot!.configSurfaces.filter(x=>matches(x.name)).map(x=><div key={x.key} className="flex flex-wrap gap-1 rounded-md border p-2"><span className="w-full break-all text-xs">{x.name}</span><Badge variant="outline">{t("kind."+x.kind)}</Badge>{x.builtIn&&<Badge variant="outline">{t("builtIn")}</Badge>}{x.modified&&<Badge variant="secondary">{t("modified")}</Badge>}{x.unavailable&&<Badge variant="outline">{t("state.unavailable")}</Badge>}</div>)}
      </> : <p>{t("state."+s.sources.surfaces)}</p>}</CardContent></Card>
    <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("externalGlobal")}</CardTitle></CardHeader>
      <CardContent className="space-y-2 p-3 pt-0">{s.external ? <>
        <Button size="sm" variant="outline" onClick={()=>void instance.openSettings("agent")}>{t("manageAgents")}</Button><Counts rows={s.external.protocols} t={t}/>
        {state.snapshot!.agents.filter(a=>matches(a.name)).map(a=><div key={a.id} className="flex flex-col gap-1 rounded-md border p-2">
          <div className="flex flex-wrap items-center justify-between gap-1"><span className="break-all text-sm font-medium">{a.name}</span><Badge variant="outline">{a.protocol}</Badge></div>
          <div className="flex flex-wrap gap-1"><Badge variant="secondary">{t(a.enabled?"enabled":"disabled")}</Badge>
          <Badge variant="outline">{t("readiness")}: {a.readiness}</Badge><Badge variant="outline">{t("connection")}: {a.connection}</Badge>
          <Badge variant="outline">{t("isolation")}: {a.isolation}</Badge></div>
        </div>)}
        {!s.external.total && <p className="text-sm">{t("noneObserved")}</p>}
      </> : <p>{t("state."+s.sources.external)}</p>}</CardContent></Card>
    <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("source.runtimes")}</CardTitle></CardHeader>
      <CardContent className="p-3 pt-0"><p className="text-sm">{s.runtimes ? t("runtimeCounts",{total:s.runtimes.total,installed:s.runtimes.installed,missing:s.runtimes.unavailable}) : t("state."+s.sources.runtimes)}</p>
        {s.runtimes && s.runtimes.packageRunner!==undefined && <p className="text-xs">{t("runtimeExtra",{packageRunner:s.runtimes.packageRunner,notLocal:s.runtimes.notLocal??0})}</p>}<p className="text-xs text-muted-foreground">{t("runtimesHint")}</p></CardContent></Card>
  </div>
}
function Findings({state,t,instance}:{state:State;t:T;instance:SentryRuntime}) {
  const summary=state.snapshot!.summary
  const [filter,setFilter]=useState("all")
  const [triage,setTriage]=useState("all")
  const filtered=summary.findings.filter(f=>{
    const r=reviewOf(f,state.reviews,summary.sampledAt)
    return (filter==="all"||f.severity===filter)&&(triage==="all"||
      (triage==="pending"&&(!state.reviewsAvailable||r.stale||!r.action||r.action==="reopened"))||
      (triage===r.action&&state.reviewsAvailable&&!r.stale))
  })
  function target(source:string){return source==="external"||source==="runtimes"?"agent":source==="surfaces"?"prompts":"settings"}
  return <div className="space-y-2">
    <Alert><AlertDescription>{t("reviewBoundary")}</AlertDescription></Alert>
    {!state.reviewsAvailable && <Alert><AlertDescription>{t("reviewUnknown")}</AlertDescription></Alert>}
    <div className="grid grid-cols-2 gap-2">
      <Select value={filter} onValueChange={setFilter}><SelectTrigger aria-label={t("findingFilter")}><SelectValue/></SelectTrigger>
        <SelectContent><SelectItem value="all">{t("all")}</SelectItem><SelectItem value="review">{t("severity.review")}</SelectItem>
        <SelectItem value="unknown">{t("severity.unknown")}</SelectItem></SelectContent></Select>
      <Select value={triage} onValueChange={setTriage}><SelectTrigger aria-label={t("reviewFilter")}><SelectValue/></SelectTrigger>
        <SelectContent><SelectItem value="all">{t("allReviews")}</SelectItem><SelectItem value="pending">{t("review.pending")}</SelectItem>
        <SelectItem value="acknowledged">{t("review.acknowledged")}</SelectItem><SelectItem value="follow-up">{t("review.follow-up")}</SelectItem></SelectContent></Select>
    </div>
    {filtered.map(f=>{
      const r=reviewOf(f,state.reviews,summary.sampledAt)
      return <Card key={f.code} data-testid={"finding-"+f.code}><CardHeader className="p-3 pb-1"><div className="flex flex-wrap items-center gap-2"><Badge variant="secondary">{t("severity."+f.severity)}</Badge><Badge variant="outline">{t("source."+f.source)}</Badge>
        <Badge variant="outline">{state.reviewsAvailable?t("review."+(r.action??"pending")):t("unknown")}</Badge>
        {r.stale&&state.reviewsAvailable&&<Badge variant="secondary">{t("review.stale")}</Badge>}</div>
        <CardTitle className="text-sm">{t("finding."+f.code)} {f.count===undefined?"":" ("+f.count+")"}</CardTitle></CardHeader>
        <CardContent className="space-y-2 p-3 pt-1"><p className="text-xs text-muted-foreground">{t("next."+f.code)}</p>
        {r.event&&state.reviewsAvailable&&<p className="text-xs text-muted-foreground">{t("review.last")}: {new Date(r.event.at).toLocaleString()} · {t("sampled")}: {new Date(r.event.sampledAt).toLocaleString()}</p>}
        <div className="flex flex-wrap gap-1"><Button size="sm" variant="outline" onClick={()=>void instance.openSettings(target(f.source))}>{t("openRelevantSettings")}</Button>
          {(["acknowledged","follow-up","reopened"] as ReviewAction[]).map(action=><Button key={action} size="sm" variant="outline" disabled={state.writing||state.busy||(!r.stale&&r.action===action&&state.reviewsAvailable)} onClick={()=>void instance.mark(f.code,action)}>{t("action."+action)}</Button>)}</div>
        </CardContent></Card>
    })}
    {!filtered.length && <Alert><AlertDescription>{t("noFinding")}</AlertDescription></Alert>}
  </div>
}
function DiffView({before,after,t,instance,disabled}:{before:Summary;after:Summary;t:T;instance:SentryRuntime;disabled:boolean}) {
  const delta=diffSummary(before,after)
  const changes=compare(before,after)
  return <Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("diff.title")}</CardTitle>
    <p className="text-xs text-muted-foreground">{new Date(before.sampledAt).toLocaleString()} → {new Date(after.sampledAt).toLocaleString()}</p></CardHeader>
    <CardContent className="space-y-2 p-3 pt-0">
      {delta.sources.map(x=><div key={x.source} className="grid grid-cols-3 gap-1 text-xs"><span>{t("source."+x.source)}</span><Badge variant="outline">{t("state."+x.before)}</Badge><Badge variant="outline">{t("state."+x.after)}</Badge></div>)}
      {delta.metrics.map(x=><div key={x.key} className="grid grid-cols-3 gap-1 rounded-md border p-2 text-xs"><span>{t("diff."+x.key)}</span><span className="text-right tabular-nums">{x.before} → {x.after}</span><Badge variant="outline" className="justify-self-end">{x.after>x.before?"+":""}{x.after-x.before}</Badge></div>)}
      {changes.map(c=><div key={c.code} className="flex flex-wrap items-center gap-2 text-xs"><Badge variant="outline">{t("change."+c.kind)}</Badge>{t("finding."+c.code)}</div>)}
      {!delta.metrics.length&&!delta.sources.length&&!changes.length&&<p className="text-xs text-muted-foreground">{t("noChange")}</p>}
      <p className="text-xs text-muted-foreground">{t("diff.hint")}</p>
      <Button size="sm" variant="outline" disabled={disabled} onClick={()=>void instance.copy(after.sampledAt,before.sampledAt)}>{t("diff.copy")}</Button>
    </CardContent></Card>
}
function History({state,instance,t}:{state:State;instance:SentryRuntime;t:T}) {
  const [confirm,setConfirm]=useState<"snapshots"|"reviews"|null>(null)
  const [older,setOlder]=useState("")
  const [newer,setNewer]=useState("latest")
  const snapshots=[...(state.snapshot?[state.snapshot.summary]:[]),...state.history.filter(s=>s.sampledAt!==state.snapshot?.summary.sampledAt)]
  const after=newer==="latest"?snapshots[0]:snapshots.find(s=>String(s.sampledAt)===newer)
  const before=older?snapshots.find(s=>String(s.sampledAt)===older):snapshots.find(s=>after&&s.sampledAt<after.sampledAt)
  return <div className="space-y-3">
    <Alert><AlertDescription>{t("historyHint")}</AlertDescription></Alert>
    <div className="flex gap-2 flex-wrap">
      {confirm ? <><Button size="sm" variant="destructive" disabled={state.busy||state.writing} onClick={()=>{confirm==="snapshots"?void instance.clear():void instance.clearReviews();setConfirm(null)}}>{t(confirm==="snapshots"?"confirmClear":"confirmReviewClear")}</Button>
      <Button size="sm" variant="outline" onClick={()=>setConfirm(null)}>{t("cancel")}</Button></>:
      <>{!!state.history.length&&<Button size="sm" variant="outline" disabled={state.busy||state.writing} onClick={()=>setConfirm("snapshots")}>{t("clear")}</Button>}
      {!!state.reviews.length&&<Button size="sm" variant="outline" disabled={state.busy||state.writing} onClick={()=>setConfirm("reviews")}>{t("clearReviews")}</Button>}</>}
    </div>
    {snapshots.length>1&&<div className="space-y-2">
      <Label>{t("diff.older")}</Label>
      <Select value={older||String(before?.sampledAt??"")} onValueChange={setOlder}><SelectTrigger aria-label={t("diff.older")}><SelectValue/></SelectTrigger><SelectContent>{snapshots.map(s=><SelectItem key={s.sampledAt} value={String(s.sampledAt)}>{new Date(s.sampledAt).toLocaleString()}</SelectItem>)}</SelectContent></Select>
      <Label>{t("diff.newer")}</Label>
      <Select value={newer} onValueChange={setNewer}><SelectTrigger aria-label={t("diff.newer")}><SelectValue/></SelectTrigger><SelectContent><SelectItem value="latest">{t("diff.latest")}</SelectItem>{snapshots.map(s=><SelectItem key={s.sampledAt} value={String(s.sampledAt)}>{new Date(s.sampledAt).toLocaleString()}</SelectItem>)}</SelectContent></Select>
      {before&&after&&before.sampledAt<after.sampledAt?<DiffView before={before} after={after} t={t} instance={instance} disabled={!!state.writing||state.busy}/>:<p className="text-xs">{t("diff.invalid")}</p>}
    </div>}
    {!!state.reviews.length&&<Card><CardHeader className="p-3"><CardTitle className="text-sm">{t("reviewTimeline")}</CardTitle></CardHeader>
      <CardContent className="space-y-2 p-3 pt-0">{state.reviews.map(e=><div key={e.id} className="border-b pb-2 text-xs">
        <Badge variant="outline">{t("review."+e.action)}</Badge> {t("finding."+e.code)} <p className="text-muted-foreground">{new Date(e.at).toLocaleString()} · {t("sampled")} {new Date(e.sampledAt).toLocaleString()}</p></div>)}</CardContent></Card>}
    {state.history.map(s=><Card key={s.sampledAt}><CardHeader className="p-3"><CardTitle className="text-sm">{new Date(s.sampledAt).toLocaleString()}</CardTitle></CardHeader>
      <CardContent className="space-y-2 p-3 pt-0"><div className="flex flex-wrap gap-2">
        <Badge variant="outline">{t("metric.findings")}: {s.findings.length}</Badge>
        {SOURCES.map(x=><Badge key={x} variant="outline">{t("source."+x)}: {t("state."+s.sources[x])}</Badge>)}</div>
        {s.findings.map(f=><p className="text-xs" key={f.code}>{t("finding."+f.code)}{f.count===undefined?"":" ("+f.count+")"}</p>)}
        <Button size="sm" variant="outline" disabled={state.busy||state.writing} onClick={()=>void instance.copy(s.sampledAt)}>{t(state.copied&&state.copiedAt===s.sampledAt?"copied":"copyHistorical")}</Button></CardContent></Card>)}
    {!state.history.length&&<p className="text-sm text-muted-foreground">{t("historyEmpty")}</p>}
  </div>
}
function ActiveView({instance,t}:{instance:SentryRuntime;t:T}) {
  const state=useSyncExternalStore(instance.subscribe,instance.get,instance.get)
  const [external,setExternal]=useState(false)
  // No automatic security data collection. Load just workspace labels on first explicit view mount.
  useEffect(()=>{void instance.initialize()},[instance])
  const valid=state.selected===null||state.workspaces.some(w=>w.id===state.selected)
  return <div className="flex h-full min-h-0 flex-col" data-testid="sentry-view">
    <div className="space-y-2 border-b p-3">
      <h2 className="text-base font-semibold">{t("manifest.name")}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={state.selected===null?ACCOUNT:"project:"+state.selected} onValueChange={v=>void instance.select(v===ACCOUNT?null:v.slice("project:".length))} disabled={state.writing}>
          <SelectTrigger aria-label={t("workspace")} className="min-w-40 flex-1"><SelectValue/></SelectTrigger>
          <SelectContent><SelectItem value={ACCOUNT}>{t("account")}</SelectItem>{state.workspaces.map(w=><SelectItem key={w.id} value={"project:"+w.id}>{w.name}</SelectItem>)}</SelectContent>
        </Select><Button size="sm" variant="outline" disabled={state.busy||state.writing} onClick={()=>void instance.initialize()}>{t("reloadScopes")}</Button>
      </div>
      <div className="flex items-center gap-2"><Checkbox id="sentry-external" checked={external} disabled={state.busy||state.writing} onCheckedChange={v=>setExternal(v===true)}/><Label htmlFor="sentry-external">{t("includeExternal")}</Label></div>
      <div className="flex flex-wrap gap-2"><Button size="sm" disabled={!valid||state.busy||state.writing} onClick={()=>void instance.refresh(external)}>{t("refresh")}</Button>
      {state.busy && <Button size="sm" variant="outline" onClick={()=>instance.cancel()}>{t("cancel")}</Button>}
      <Button size="sm" variant="outline" disabled={!state.snapshot||state.busy||state.writing} onClick={()=>void instance.save()}>{t("save")}</Button>
      <Button size="sm" variant="outline" disabled={!state.snapshot||state.busy} onClick={()=>void instance.copy()}>{t(state.copied&&state.copiedAt===state.snapshot?.summary.sampledAt?"copied":"copy")}</Button></div>
      {state.workspaceError && <p role="status" className="text-xs">{t("workspaceError")}</p>}
      {state.failure && <p role="alert" className="text-xs">{t("error."+state.failure)}</p>}
      {state.busy && <p role="status" className="text-xs">{t("busy")}</p>}
      {state.writing && <p role="status" className="text-xs">{t("writing")}</p>}
      {state.snapshot && <p className="text-xs text-muted-foreground">{t("sampled")}: {new Date(state.snapshot.summary.sampledAt).toLocaleString()}</p>}
    </div>
    <ScrollArea className="min-h-0 flex-1"><div className="space-y-3 p-3">
      <Alert><AlertDescription>{t("boundary")}</AlertDescription></Alert>
      <Tabs defaultValue="overview">
        <TabsList className="flex h-auto flex-wrap justify-start"><TabsTrigger value="overview">{t("overview")}</TabsTrigger>
          <TabsTrigger value="assets">{t("assets")}</TabsTrigger><TabsTrigger value="findings">{t("findings")}</TabsTrigger><TabsTrigger value="history">{t("history")}</TabsTrigger></TabsList>
        <TabsContent value="overview">{state.snapshot?<Overview summary={state.snapshot.summary} t={t}/>:<p className="text-sm">{t("empty")}</p>}</TabsContent>
        <TabsContent value="assets">{state.snapshot?<Assets state={state} t={t} instance={instance}/>:<p className="text-sm">{t("empty")}</p>}</TabsContent>
        <TabsContent value="findings">{state.snapshot?<Findings state={state} t={t} instance={instance}/>:<p className="text-sm">{t("empty")}</p>}</TabsContent>
        <TabsContent value="history"><History key={state.selected??ACCOUNT} state={state} instance={instance} t={t}/></TabsContent>
      </Tabs>
    </div></ScrollArea>
  </div>
}
export function SentryView(_props: PluginViewProps) {
  const t=usePluginTranslations(PLUGIN_ID)
  const instance=useSyncExternalStore(subscribe,getRuntime,getRuntime)
  return instance?<ActiveView key={PLUGIN_ID} instance={instance} t={t}/>:<p className="p-3">{t("inactive")}</p>
}
