import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import type { PluginContext } from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"
import definition, {manifest, SentryView, activateSentry} from "./index"
import { VIEW_ID } from "./model"

jest.mock("@cognia/plugin-sdk/api/i18n",()=>({...jest.requireActual("@cognia/plugin-sdk/api/i18n"),usePluginTranslations:()=> (key:string)=>key}))
function host(){
  const dispose:Array<()=>void>=[]
  const ctx={
    lifecycle:{onDispose:(fn:()=>void)=>dispose.push(fn)},
    project:{listProjects:jest.fn(async()=>[{id:"A",name:"A"}]),getCurrentProjectId:()=> "A"},
    agentConfig:{readFacts:jest.fn(async()=>({
      instructions:{enabled:true},hooksAvailable:true,hooks:[],permissionRules:[],mcpServers:[],
      skills:{total:0,enabled:0,builtIn:0}
    })),listSurfaces:jest.fn(async()=>({workspaceId:"A",surfaces:[],failed:[]}))},
    externalAgents:{list:jest.fn(),listRuntimes:jest.fn()},
    storage:{get:jest.fn(async()=>undefined),set:jest.fn(async()=>{})},
    clipboard:{writeText:jest.fn(async()=>{})},
    configuration:{getOrDefault:(_k:string,d:unknown)=>d},
    ui:{openViewContainer:jest.fn(async()=>{}),navigate:jest.fn(async()=>{})},
  }
  return {ctx,dispose:()=>dispose.forEach(fn=>fn())}
}
test("manifest and registered contribution match native SDK and never request network/write/configure agent rights",()=>{
  expect(validatePluginManifest(manifestJson).errors).toEqual([])
  expect(definition.manifest).toBe(manifest)
  expect(manifestJson.viewsContainers[0].id).toBe(VIEW_ID)
  expect(manifestJson.views[0]).toMatchObject({type:"react",export:"SentryView",entry:manifestJson.main})
  expect(manifestJson.permissions).toEqual(["agent-config:read","agent:external:read","project:read","extension:ui","clipboard:write"])
  expect(Object.keys(manifestJson.i18n.locales.en).sort()).toEqual(Object.keys(manifestJson.i18n.locales["zh-CN"]).sort())
})
test("native command opens the view and never starts checks in the background",async()=>{
  const h=host();const a=activateSentry(h.ctx as unknown as PluginContext)
  expect(await a.hooks.onCommand("unrelated")).toBe(false)
  expect(await a.hooks.onCommand("sentry.open")).toBe(true)
  expect(h.ctx.ui.openViewContainer).toHaveBeenCalledWith(VIEW_ID)
  expect(h.ctx.agentConfig.readFacts).not.toHaveBeenCalled()
  h.dispose()
})
test("actual React entry uses explicit Check and Copy buttons", async()=>{
  const h=host();activateSentry(h.ctx as unknown as PluginContext)
  render(<SentryView pluginId="cognia-agent-sentry" viewId="overview"/>)
  await waitFor(()=>expect(h.ctx.project.listProjects).toHaveBeenCalled())
  await waitFor(()=>expect(h.ctx.storage.get).toHaveBeenCalled())
  expect(h.ctx.agentConfig.readFacts).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button",{name:"refresh"}))
  await waitFor(()=>expect(screen.getByText("metric.findings")).toBeInTheDocument())
  expect(h.ctx.agentConfig.readFacts).toHaveBeenCalledWith({workspaceId:"A"})
  expect(h.ctx.externalAgents.list).not.toHaveBeenCalled()
  expect(h.ctx.clipboard.writeText).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button",{name:"copy"}))
  await waitFor(()=>expect(h.ctx.clipboard.writeText).toHaveBeenCalled())
  fireEvent.click(screen.getByRole("button",{name:"save"}))
  await waitFor(()=>expect(h.ctx.storage.set).toHaveBeenCalled())
  act(()=>h.dispose())
})

test("real finding view records triage via native buttons without hiding the finding",async()=>{
  const h=host()
  h.ctx.agentConfig.readFacts.mockResolvedValueOnce({instructions:{enabled:false},hooksAvailable:true,hooks:[],permissionRules:[],mcpServers:[],skills:{total:0,enabled:0,builtIn:0}})
  const instance=activateSentry(h.ctx as unknown as PluginContext)
  render(<SentryView pluginId="cognia-agent-sentry" viewId="overview"/>)
  await waitFor(()=>expect(h.ctx.storage.get).toHaveBeenCalled())
  fireEvent.click(screen.getByRole("button",{name:"refresh"}))
  await waitFor(()=>expect(screen.getByText("metric.findings")).toBeInTheDocument())
  fireEvent.mouseDown(screen.getByRole("tab",{name:"findings"}),{button:0,ctrlKey:false})
  fireEvent.click(screen.getByRole("tab",{name:"findings"}))
  await waitFor(()=>expect(screen.getByTestId("finding-no-instructions")).toBeInTheDocument())
  fireEvent.click(screen.getByRole("button",{name:"action.follow-up"}))
  await waitFor(()=>expect(instance.runtime.get().reviews[0].action).toBe("follow-up"))
  expect(screen.getByTestId("finding-no-instructions")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button",{name:"openRelevantSettings"}))
  await waitFor(()=>expect(h.ctx.ui.navigate).toHaveBeenCalledWith("/settings"))
  act(()=>h.dispose())
})
