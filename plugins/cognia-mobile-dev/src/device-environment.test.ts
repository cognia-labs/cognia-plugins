import { applyDeviceEnvironment, environmentCapabilities, listDeviceSnapshots, parseEnvironmentOperation } from "./device-environment"
import type { Binding } from "./runtime"
type Host = Parameters<typeof applyDeviceEnvironment>[0]
const avd: Binding = { platform:"android",id:"emulator-5556",port:3201,name:"test emulator" }
const sim: Binding = { platform:"ios",id:"11111111-2222-3333-4444-555555555555",port:3200,name:"test simulator" }
const url = "http://127.0.0.1:3201/helper/emulator-5556/action"
const ack = (result: unknown) => ({ ok:true,status:200,data:{ok:true,result} })
function mockHost() {
  const post = jest.fn(async (_url:string,_body:Record<string,unknown>,_opts:unknown) => ack({}))
  const execute = jest.fn(async (_program:string,_opts:unknown) => ({success:true,code:0,stdout:"",stderr:""}))
  return {host:{network:{post},shell:{execute}} as unknown as Host,post,execute}
}
test("capabilities do not probe, simulate, or claim live acceptance",()=>{
  expect(environmentCapabilities(avd).readOnly).toEqual(["list-snapshots"])
  expect(environmentCapabilities(sim).operations).toEqual(["orientation","location","clear-location"])
})
test.each([
  {kind:"location",latitude:190,longitude:2}, {kind:"location",latitude:"0",longitude:2},
  {kind:"location",latitude:0,longitude:Infinity}, {kind:"battery",level:1.5},
  {kind:"battery",plugged:"mains"}, {kind:"battery",level:0,reset:true},
  {kind:"network"}, {kind:"network",speed:"full; echo"}, {kind:"orientation",orientation:"--url"},
  {kind:"save-snapshot",label:"../file"}, {kind:"save-snapshot",name:"default_boot"},
  {kind:"restore-snapshot"}, {kind:"clear-location",device:"booted"}, {kind:"shell",command:"test"},
])("rejects unsupported/malformed inputs before either transport: %o",async op=>{
  const {host,post,execute}=mockHost()
  await expect(applyDeviceEnvironment(host,avd,op)).rejects.toThrow()
  expect(post).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled()
})
test("both coordinates including zero are numeric; unknown target or unsupported platform never falls through",async()=>{
  const {host,post,execute}=mockHost()
  expect(parseEnvironmentOperation({kind:"location",latitude:0,longitude:-180})).toEqual({kind:"location",latitude:0,longitude:-180})
  for (const [b,op] of [
    [{...sim,id:"booted"},{kind:"clear-location"}], [{...avd,id:"RF123"},{kind:"battery",level:25}],
    [{...avd,port:8081},{kind:"network",speed:"lte"}], [sim,{kind:"network",speed:"lte"}], [avd,{kind:"clear-location"}]
  ] as [Binding,unknown][]) await expect(applyDeviceEnvironment(host,b,op)).rejects.toThrow()
  expect(post).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled()
})
test("iOS uses bound UDID only; separate coordinate and clearing contracts",async()=>{
  const {host,post,execute}=mockHost()
  await expect(applyDeviceEnvironment(host,sim,{kind:"orientation",orientation:"landscape_left"})).resolves.toMatchObject({status:"acknowledged",appVerified:false,backend:"serve-sim"})
  expect(execute).toHaveBeenCalledWith("serve-sim",{args:["rotate","landscape_left","-d",sim.id,"--url","http://127.0.0.1:3200"],timeout:45000,env:{SERVE_SIM_CONTROL:"0"}})
  await applyDeviceEnvironment(host,sim,{kind:"location",latitude:-1.5,longitude:0})
  expect(execute).toHaveBeenCalledWith("xcrun",{args:["simctl","location",sim.id,"set","-1.5,0"],timeout:45000})
  await applyDeviceEnvironment(host,sim,{kind:"clear-location"})
  expect(execute).toHaveBeenCalledWith("xcrun",{args:["simctl","location",sim.id,"clear"],timeout:45000})
  expect(post).not.toHaveBeenCalled()
})
test.each([
  [{kind:"orientation",orientation:"portrait"},{action:"rotate",orientation:"portrait"},{applied:true,rotation:0}],
  [{kind:"location",latitude:90,longitude:-180},{action:"geo",lat:90,lon:-180},{lat:90,lon:-180}],
  [{kind:"network",speed:"full",delay:"none"},{action:"network",speed:"full",delay:"none"},{speed:"full",delay:"none"}],
  [{kind:"battery",level:0,plugged:"none"},{action:"battery",level:0,plugged:"none"},{level:0,plugged:"none",status:"discharging"}],
  [{kind:"reset-battery"},{action:"battery",reset:true},{level:85,plugged:"usb",status:"charging"}]
])("Android sends one exact device RPC %o; receipt never claims app behavior",async(op,body,result)=>{
  const {host,post,execute}=mockHost(); post.mockResolvedValue(ack(result))
  await expect(applyDeviceEnvironment(host,avd,op)).resolves.toMatchObject({backend:"serve-avd",device:avd.id,status:"acknowledged",appVerified:false})
  expect(post).toHaveBeenCalledTimes(1);expect(post).toHaveBeenCalledWith(url,body,expect.objectContaining({timeout:45000}));expect(execute).not.toHaveBeenCalled()
})
test("backend refusal, half-delivery, missing ACK, wrong guest state and lost transport never replay a mutation",async()=>{
  const {host,post,execute}=mockHost()
  post.mockResolvedValueOnce(ack({level:50,plugged:"none"})).mockResolvedValueOnce(ack({})).mockResolvedValueOnce({ok:false,status:400,data:{ok:false,result:{}}}).mockRejectedValueOnce(Error("disconnected"))
  for (let i=1;i<=4;i++) {
    await expect(applyDeviceEnvironment(host,avd,{kind:"battery",level:42})).rejects.toThrow(/before retrying/)
    expect(post).toHaveBeenCalledTimes(i)
  }
  expect(execute).not.toHaveBeenCalled()
})
test("no mutation after cancellation; a nonzero shell exit is not success",async()=>{
  const {host,post,execute}=mockHost()
  const controller=new AbortController(); controller.abort()
  await expect(applyDeviceEnvironment(host,sim,{kind:"clear-location"},controller.signal)).rejects.toThrow(/before dispatch/)
  await expect(listDeviceSnapshots(host,avd,controller.signal)).rejects.toThrow(/before dispatch/)
  expect(post).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled()
  execute.mockResolvedValueOnce({success:true,code:1,stdout:"",stderr:""})
  await expect(applyDeviceEnvironment(host,sim,{kind:"clear-location"})).rejects.toThrow(/before retrying/)
  expect(execute).toHaveBeenCalledTimes(1)
})
test("listing returns only structured snapshot metadata, not raw emulator text; an unknown empty listing is not proof",async()=>{
  const {host,post}=mockHost()
  post.mockResolvedValueOnce(ack({snapshots:[{id:"--",tag:"test",size:"32M",extra:"secret"}],raw:"private"}))
  expect(await listDeviceSnapshots(host,avd)).toEqual({device:avd.id,snapshots:[{id:"--",tag:"test",size:"32M"}],emptyListVerified:false})
  expect(post).toHaveBeenCalledWith(url,{action:"snapshot",op:"list"},expect.anything())
  post.mockResolvedValueOnce(ack({snapshots:[],raw:"unexpected format"}))
  expect(await listDeviceSnapshots(host,avd)).toMatchObject({snapshots:[],emptyListVerified:false})
  post.mockResolvedValueOnce(ack({snapshots:[],raw:"ID TAG VM SIZE\nOK"}))
  expect(await listDeviceSnapshots(host,avd)).toMatchObject({snapshots:[],emptyListVerified:true})
  await expect(listDeviceSnapshots(host,sim)).rejects.toThrow(/Android emulator/)
  expect(post).toHaveBeenCalledTimes(3)
})
test("saving always creates a fresh full-guest tag; wrong tag on receipt is not success",async()=>{
  const {host,post}=mockHost()
  post.mockImplementation(async (_url,body)=>ack({op:"save",name:body.name}))
  const op={kind:"save-snapshot",label:"login"}
  const a=await applyDeviceEnvironment(host,avd,op);const b=await applyDeviceEnvironment(host,avd,op)
  expect(a.snapshotName).toMatch(/^cognia-login-[a-f0-9-]{36}$/);expect(a.snapshotName).not.toBe(b.snapshotName)
  expect(post).toHaveBeenCalledWith(url,{action:"snapshot",op:"save",name:a.snapshotName},expect.objectContaining({timeout:190000}))
  post.mockResolvedValueOnce(ack({op:"save",name:"other"}))
  await expect(applyDeviceEnvironment(host,avd,op)).rejects.toThrow(/Snapshot cognia-login-.*not confirmed/)
  expect(post).toHaveBeenCalledTimes(3)
})
