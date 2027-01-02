import type { PluginContext } from "@cognia/plugin-sdk"
import { SentryRuntime, type SentryHost } from "./runtime"
import { compare, report, type Summary } from "./model"

const facts = {
  instructions:{enabled:false,mode:"layered",fileNames:["SECRET_FILE"],includeGlobal:true,maxFileBytes:12,loadProjectAgents:true},
  hooksAvailable:false,hooks:[{type:"command",label:"SECRET_HOOK",event:"PreToolUse",scope:"project"}],
  permissionRules:[{origin:"cognia-tools",tool:"tool",pattern:"SECRET_PATTERN",verdict:"ask"}],
  mcpServers:[{name:"SECRET_SERVER",id:"SECRET_MCPID",transport:"stdio",enabled:true,pluginOwned:false}],
  skills:{total:3,builtIn:1,enabled:2},
}
const surface = {name:"SECRET_SURFACE",key:"SECRET_KEY",path:"/SECRET_PATH",kind:"skill",modified:true}
const agent = {id:"SECRET_AGENT_ID",name:"SECRET_AGENT_NAME",enabled:true,protocol:"acp",connectionStatus:"disconnected",
  readiness:{state:"blocked"},stateIsolation:"shared",process:{args:["SECRET_ARGS"]},network:{endpoint:"SECRET_URL"},credentialSlots:["SECRET_SLOT"]}
function make() {
  const store = new Map<string,unknown>()
  const ctx = {
    agentConfig:{
      readFacts:jest.fn(async (_opts:unknown)=>facts),
      listSurfaces:jest.fn(async (opts:{workspaceId:string|null})=>({workspaceId:opts.workspaceId,surfaces:[surface],failed:[]})),
      readSurface:jest.fn(),
    },
    externalAgents:{
      list:jest.fn(async()=>[agent]),
      listRuntimes:jest.fn(async (_options:unknown)=>({available:false,runtimes:[]})),
      getReadiness:jest.fn(),
    },
    project:{
      listProjects:jest.fn(async()=>[{id:"A",name:"Work A"},{id:"B",name:"Work B"}]),
      getCurrentProjectId:()=> "A",
    },
    storage:{
      get:jest.fn(async (key:string)=>store.get(key)),
      set:jest.fn(async (key:string,value:unknown)=>void store.set(key,value)),
    },
    clipboard:{writeText:jest.fn(async (_text:string)=>{})},
    configuration:{getOrDefault:(_k:string,_d:number)=>5},
  }
  let time = 0
  return {ctx,store, runtime:new SentryRuntime(ctx as unknown as SentryHost,()=>++time)}
}
test("explicit check uses selected scope and does not read text or external inventory by default",async()=>{
  const {runtime,ctx}=make()
  await runtime.initialize()
  expect(runtime.get().selected).toBe("A")
  expect(ctx.agentConfig.readFacts).not.toHaveBeenCalled()
  await runtime.refresh(false)
  expect(ctx.agentConfig.readFacts).toHaveBeenCalledWith({workspaceId:"A"})
  expect(ctx.agentConfig.listSurfaces).toHaveBeenCalledWith({workspaceId:"A"})
  expect(ctx.agentConfig.readSurface).not.toHaveBeenCalled()
  expect(ctx.externalAgents.list).not.toHaveBeenCalled()
  expect(runtime.get().snapshot?.summary).toMatchObject({sources:{external:"not-requested",runtimes:"not-requested"},posture:{hooks:null,mcpEnabled:1}})
  expect(ctx.storage.set).not.toHaveBeenCalled()
  expect(ctx.clipboard.writeText).not.toHaveBeenCalled()
})
test("account level external inventory is explicit, cached and safe",async()=>{
  const {runtime,ctx,store}=make()
  await runtime.initialize();await runtime.refresh(true)
  expect(ctx.externalAgents.listRuntimes).toHaveBeenCalledWith({refresh:false})
  expect(ctx.externalAgents.getReadiness).not.toHaveBeenCalled()
  expect(runtime.get().snapshot?.summary).toMatchObject({external:{attention:1},sources:{runtimes:"unavailable"}})
  expect(runtime.get().snapshot?.agents[0]?.name).toBe("SECRET_AGENT_NAME")
  await runtime.save();await runtime.copy()
  expect(JSON.stringify([...store.values()])).not.toContain("SECRET_")
  const copied = ctx.clipboard.writeText.mock.calls[0][0]
  expect(copied).not.toContain("SECRET_")
  expect(JSON.parse(copied)).toMatchObject({evidence:"configuration-and-readiness-observation-only",runtimeEnforcement:"not-verified"})
})
test("workspace switch never attributes a late response to new scope", async()=>{
  const {runtime,ctx}=make(); await runtime.initialize()
  let resolve!: (x:typeof facts)=>void
  ctx.agentConfig.readFacts.mockImplementationOnce(()=>new Promise(r=>resolve=r))
  const slow=runtime.refresh(false);await runtime.select("B");resolve(facts);await slow
  expect(runtime.get()).toMatchObject({selected:"B",busy:false})
  expect(runtime.get().snapshot).toBeUndefined()
  await runtime.refresh(false)
  expect(runtime.get().snapshot?.scope).toBe("B")
})
test("scope mismatch is rejected not mapped to selected project",async()=>{
  const {runtime,ctx}=make(); await runtime.initialize()
  ctx.agentConfig.listSurfaces.mockResolvedValueOnce({workspaceId:"B",surfaces:[surface],failed:[]})
  await runtime.refresh(false)
  expect(runtime.get().failure).toBe("scope")
  expect(runtime.get().snapshot).toBeUndefined()
})
test("cancellation invalidates a late check",async()=>{
  const {runtime,ctx}=make();await runtime.initialize()
  let finish!: (x:typeof facts)=>void
  ctx.agentConfig.readFacts.mockImplementationOnce(()=>new Promise(r=>finish=r))
  const promise=runtime.refresh(false);runtime.cancel();finish(facts);await promise
  expect(runtime.get().snapshot).toBeUndefined()
  expect(runtime.get().busy).toBe(false)
})
test("unavailable sources produce unknown evidence, not a successful all-clear",async()=>{
  const {runtime,ctx}=make(); await runtime.initialize()
  ctx.agentConfig.readFacts.mockRejectedValueOnce(new Error("SECRET_MESSAGE"))
  ctx.agentConfig.listSurfaces.mockRejectedValueOnce(new Error("SECRET_MESSAGE"))
  await runtime.refresh(false)
  const s=runtime.get().snapshot!.summary
  expect(s.posture).toBeUndefined()
  expect(s.surfaces).toBeUndefined()
  expect(s.findings.map(x=>x.code)).toEqual(["facts-unavailable","surfaces-incomplete"])
  expect(report(s)).not.toContain("SECRET_MESSAGE")
})
test("partial listing reports coverage and inability to verify findings",async()=>{
  const {runtime,ctx}=make(); await runtime.initialize()
  ctx.agentConfig.listSurfaces.mockResolvedValueOnce({workspaceId:"A",surfaces:[surface],failed:["prompt"] as never[]})
  await runtime.refresh(false)
  expect(runtime.get().snapshot?.summary.sources.surfaces).toBe("partial")
  expect(runtime.get().snapshot?.summary.findings.some(f=>f.code==="surfaces-incomplete")).toBe(true)
})
test("manual history stays scope-specific and deduplicates the saved snapshot",async()=>{
  const {runtime}=make();await runtime.initialize()
  await runtime.refresh(true);await runtime.save();await runtime.save()
  expect(runtime.get().history).toHaveLength(1)
  await runtime.select("B"); expect(runtime.get().history).toHaveLength(0)
  await runtime.refresh(false);await runtime.save()
  await runtime.clear()
  expect(runtime.get().history).toHaveLength(0)
  await runtime.select("A")
  expect(runtime.get().history).toHaveLength(1)
})
test("optional metadata not requested in subsequent check cannot resolve a finding",async()=>{
  const {runtime}=make();await runtime.initialize()
  await runtime.refresh(true);await runtime.save();await runtime.refresh(false)
  expect(runtime.get().changes).toContainEqual({code:"external-attention",kind:"unverified"})
  expect(runtime.get().changes).not.toContainEqual({code:"external-attention",kind:"not-seen"})
})
test("history saturation applies selected retention to reports, not agent context",async()=>{
  const {runtime}=make();await runtime.initialize()
  for(let i=0;i<7;i++){await runtime.refresh(false);await runtime.save()}
  expect(runtime.get().history).toHaveLength(5)
})
test("explicit history write/read failures and clipboard failure are distinct",async()=>{
  const {runtime,ctx}=make();await runtime.initialize();await runtime.refresh(false)
  ctx.storage.set.mockRejectedValueOnce(new Error("SECRET"));
  await runtime.save();expect(runtime.get().failure).toBe("save");expect(runtime.get().history).toHaveLength(0)
  ctx.clipboard.writeText.mockRejectedValueOnce(new Error("SECRET"))
  await runtime.copy();expect(runtime.get().failure).toBe("copy");expect(runtime.get().copied).toBe(false)
  ctx.storage.get.mockRejectedValueOnce(new Error("SECRET"))
  await runtime.refresh(false);expect(runtime.get().failure).toBe("history")
  expect(runtime.get().snapshot).toBeDefined()
})
test("disposal prevents a late result publishing",async()=>{
  const {runtime,ctx}=make();await runtime.initialize()
  let finish!:(x:typeof facts)=>void
  ctx.agentConfig.readFacts.mockImplementationOnce(()=>new Promise(r=>finish=r))
  const slow=runtime.refresh(false);runtime.dispose();finish(facts);await slow
  expect(runtime.get().snapshot).toBeUndefined()
})
test("marking a finding records scoped user annotation, never grants access or removes finding",async()=>{
  const {runtime,store}=make()
  await runtime.initialize();await runtime.refresh(true)
  await runtime.mark("external-attention","acknowledged")
  await runtime.mark("external-attention","acknowledged")
  expect(runtime.get().reviews).toHaveLength(1)
  expect(runtime.get().snapshot?.summary.findings.some(f=>f.code==="external-attention")).toBe(true)
  await runtime.mark("external-attention","follow-up");await runtime.mark("external-attention","reopened")
  expect(runtime.get().reviews.map(r=>r.action)).toEqual(["reopened","follow-up","acknowledged"])
  expect(JSON.stringify([...store.values()])).not.toContain("SECRET_")
  await runtime.select("B");expect(runtime.get().reviews).toEqual([])
  await runtime.refresh(true);await runtime.mark("external-attention","follow-up");await runtime.clearReviews()
  await runtime.select("A");expect(runtime.get().reviews).toHaveLength(3)
})
test("a finding that was not observed cannot be reviewed",async()=>{
  const {runtime,ctx}=make();await runtime.initialize();await runtime.refresh(false)
  await runtime.mark("external-attention","acknowledged")
  expect(ctx.storage.set).not.toHaveBeenCalled()
})
test("failed review write is reported, not fabricated; malformed store cannot be overwritten",async()=>{
  const {runtime,ctx,store}=make();await runtime.initialize();await runtime.refresh(true)
  ctx.storage.set.mockRejectedValueOnce(new Error("not saved"))
  await runtime.mark("external-attention","follow-up")
  expect(runtime.get().failure).toBe("review-save")
  expect(runtime.get().reviews).toEqual([])
  store.set("sentry.finding-review.v1",{version:2,scopes:[]})
  await runtime.refresh(true)
  expect(runtime.get().reviewsAvailable).toBe(false)
  expect(runtime.get().failure).toBe("review-read")
  await runtime.mark("external-attention","follow-up")
  expect(store.get("sentry.finding-review.v1")).toEqual({version:2,scopes:[]})
})
test("selected historical export includes selected comparison not an unrelated scope",async()=>{
  const {runtime,ctx}=make();await runtime.initialize()
  await runtime.refresh(false);await runtime.save();const first=runtime.get().history[0].sampledAt
  await runtime.refresh(false);await runtime.save()
  await runtime.refresh(true);const last=runtime.get().snapshot!.summary.sampledAt
  await runtime.copy(last,first)
  expect(JSON.parse(ctx.clipboard.writeText.mock.calls.at(-1)![0])).toMatchObject({comparison:{beforeAt:first,afterAt:last},scopeKind:"workspace"})
  await runtime.select("B")
  const calls=ctx.clipboard.writeText.mock.calls.length
  await runtime.copy(last,first)
  expect(ctx.clipboard.writeText.mock.calls.length).toBe(calls)
})
