import { diffSummary, eventsFor, replaceScope, reviewOf, reviewReport, storeOf, type ReviewEvent } from "./review"
import type { Summary } from "./model"
const make=(at:number,count:number):Summary=>({version:1,sampledAt:at,sources:{facts:"available",surfaces:"available",external:"available",runtimes:"not-requested"},findings:[{code:"external-attention",source:"external",severity:"review",count}],external:{total:count,enabled:count,attention:count,protocols:[]}})
const e:ReviewEvent={id:"event-safe",at:2,code:"external-attention",source:"external",sampledAt:1,action:"acknowledged",count:1}
test("review is stale for a different snapshot even when the reported count remains equal",()=>{
  const f=make(1,1).findings[0]
  expect(reviewOf(f,[e],1)).toMatchObject({action:"acknowledged",stale:false})
  expect(reviewOf(f,[e],3)).toMatchObject({action:"acknowledged",stale:true})
  expect(reviewOf({...f,count:2},[e],1).stale).toBe(true)
})
test("cross-source or unavailable source cannot silently produce numeric change",()=>{
  const before=make(1,3),after=make(2,0)
  after.sources.external="unavailable"
  expect(diffSummary(before,after)).toMatchObject({metrics:[],sources:[{source:"external",before:"available",after:"unavailable"}]})
})
test("available inventory count diff records before and after",()=>{
  const d=diffSummary(make(1,1),make(2,3))
  expect(d.metrics).toContainEqual({source:"external",key:"externalAttention",before:1,after:3})
})
test("review store only clears the explicitly selected scope and rejects malformed versions",()=>{
  let store=replaceScope(storeOf(undefined),"A",[e])
  store=replaceScope(store,"B",[{...e,id:"B"}])
  store=replaceScope(store,"A",[])
  expect(eventsFor(store,"A")).toEqual([])
  expect(eventsFor(store,"B")).toHaveLength(1)
  expect(()=>storeOf({version:2,scopes:[]})).toThrow()
  expect(()=>storeOf({version:1,scopes:[{scope:"A",events:[{...e,code:"unknown"}]}]})).toThrow()
})
test("export keeps metadata only, explicit scope kind and historical evidence comparison",()=>{
  const data=JSON.parse(reviewReport(make(2,3),"PRIVATE_PROJECT_ID",[e],make(1,1)))
  expect(data).toMatchObject({runtimeEnforcement:"not-verified",scopeKind:"workspace",reviewHistory:"available",
    reviews:[{annotation:"acknowledged",stale:true,reviewedObservationAt:1}],comparison:{beforeAt:1,afterAt:2}})
  expect(JSON.stringify(data)).not.toContain("PRIVATE_PROJECT_ID")
  expect(JSON.parse(reviewReport(make(2,3),null,[],undefined,false))).toMatchObject({reviewHistory:"unknown",reviews:[{annotation:"unknown"}]})
})
