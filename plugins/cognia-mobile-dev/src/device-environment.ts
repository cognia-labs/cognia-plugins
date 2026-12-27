import type { PluginContext } from "@cognia/plugin-sdk"
import { origin, type Binding } from "./runtime"

type Host = Pick<PluginContext, "shell" | "network">
const orientations = ["portrait", "portrait_upside_down", "landscape_left", "landscape_right"] as const
const speeds = ["gsm", "edge", "lte", "full"] as const
const delays = ["gprs", "edge", "umts", "none"] as const
const power = ["ac", "usb", "wireless", "none"] as const
type Member<T extends readonly string[]> = T[number]
export type EnvironmentOperation =
  | {kind: "orientation"; orientation: Member<typeof orientations>}
  | {kind: "location"; latitude: number; longitude: number}
  | {kind: "clear-location" | "reset-battery"}
  | {kind: "network"; speed?: Member<typeof speeds>; delay?: Member<typeof delays>}
  | {kind: "battery"; level?: number; plugged?: Member<typeof power>}
  | {kind: "save-snapshot"; label?: string}

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

function fields(v: Record<string, unknown>, names: string[]) {
  if (Object.keys(v).some(k => k !== "kind" && !names.includes(k))) throw Error("Unexpected environment parameter")
}
function choice<T extends readonly string[]>(v: unknown, choices: T): Member<T> {
  if (typeof v !== "string" || !choices.includes(v)) throw Error("Expected one of: " + choices.join(", "))
  return v as Member<T>
}
function numberIn(v: unknown, min: number, max: number) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    throw Error(`Expected a number between ${min} and ${max}`)
  return v
}
export function parseEnvironmentOperation(input: unknown): EnvironmentOperation {
  if (!object(input)) throw Error("Choose a device environment operation")
  const kind = input.kind
  switch (kind) {
    case "orientation":
      fields(input, ["orientation"])
      return {kind, orientation:choice(input.orientation,orientations)}
    case "location":
      fields(input, ["latitude","longitude"])
      return {kind, latitude:numberIn(input.latitude,-90,90), longitude:numberIn(input.longitude,-180,180)}
    case "clear-location": case "reset-battery":
      fields(input, [])
      return {kind}
    case "network": {
      fields(input, ["speed","delay"])
      if (input.speed === undefined && input.delay === undefined) throw Error("Choose a speed or latency profile")
      return {kind, ...(input.speed === undefined ? {} : {speed:choice(input.speed,speeds)}), ...(input.delay === undefined ? {} : {delay:choice(input.delay,delays)})}
    }
    case "battery": {
      fields(input, ["level","plugged"])
      if (input.level === undefined && input.plugged === undefined) throw Error("Choose a battery level or power source")
      const level = input.level === undefined ? undefined : numberIn(input.level,0,100)
      if (level !== undefined && !Number.isInteger(level)) throw Error("Expected a whole battery percentage")
      return {kind, ...(level === undefined ? {} : {level}), ...(input.plugged === undefined ? {} : {plugged:choice(input.plugged,power)})}
    }
    case "save-snapshot":
      fields(input, ["label"])
      if (input.label === undefined) return {kind}
      if (typeof input.label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,17}$/.test(input.label)) throw Error("Snapshot label: 1–18 letters, digits or hyphens, starting with a letter or digit")
      return {kind,label:input.label}
    default: throw Error("Unsupported device environment operation")
  }
}

/** Describes adapter contracts, not a claim that a particular SDK/image/server accepted an operation. */
export function environmentCapabilities(b: Binding) {
  origin(b)
  const android = b.platform === "android"
  return {
    device:b.id, platform:b.platform,
    operations: android
      ? ["orientation","location","battery","reset-battery","network","save-snapshot"]
      : ["orientation","location","clear-location"],
    readOnly: android ? ["list-snapshots"] : [],
    unavailable: android
      ? ["clear-location: Android emulator console exposes a fix, not a clear-to-previous operation",
         "snapshot load/delete: no safe invalidation of existing session state or ownership of external snapshots"]
      : ["network/battery: no verified guest-wide iOS controls; cosmetic status bar overrides do not count",
         "snapshots: no supported equivalent in this adapter"],
    availability: android ? "Requires the selected emulator's local serve-avd action endpoint; individual images may refuse a control."
      : "Orientation requires serve-sim for this selected UDID; location commands use local Xcode simctl.",
  }
}

type SnapshotRow = {id:string;tag:string;size?:string;date?:string}
export type EnvironmentReceipt = {
  device: string; platform: Binding["platform"]; operation: EnvironmentOperation["kind"]
  backend: "serve-avd" | "serve-sim" | "simctl"; status: "acknowledged"; appVerified: false
  snapshotName?: string
  observedBattery?: {level:number|null;plugged:string}
}

function check(signal?: AbortSignal) {
  if (signal?.aborted) throw Error("Cancelled before dispatch")
}
const uncertain = "Result not confirmed; effects may have occurred. Inspect the selected device before retrying."
// Only constructed action bodies, explicit emulator serial and a fixed loopback origin.
// Upstream transport contract: github.com/hsandhu/serve-avd/blob/main/src/actions.ts
async function rpc(h: Host, b: Binding, body: Record<string,unknown>, timeout: number, signal?: AbortSignal) {
  const url = origin(b) + "/helper/" + encodeURIComponent(b.id) + "/action"
  if (b.platform !== "android") throw Error("Operation requires a bound Android emulator")
  check(signal)
  let response
  try {
    response = await h.network.post<unknown>(url,body,{timeout,signal})
  } catch {
    throw Error("serve-avd request interrupted. " + uncertain)
  }
  const data = response.data
  if (!response.ok || !object(data) || data.ok !== true || !object(data.result)) {
    const reason = object(data) && ["unsupported","not_found","failed","bad_request"].includes(String(data.error)) ? ": " + String(data.error) : ""
    throw Error("serve-avd did not acknowledge the operation (HTTP " + response.status + reason + "). " + uncertain)
  }
  return data.result
}

/** Read-only despite upstream's JSON RPC using POST for every command. Do not return raw emulator output. */
export async function listDeviceSnapshots(h: Host, b: Binding, signal?: AbortSignal) {
  const result = await rpc(h,b,{action:"snapshot",op:"list"},35000,signal)
  const rows = result.snapshots
  if (!Array.isArray(rows)) throw Error("Malformed snapshot listing")
  const snapshots: SnapshotRow[] = rows.map(row => {
    if (!object(row) || typeof row.id !== "string" || typeof row.tag !== "string" || !row.tag) throw Error("Malformed snapshot row")
    return {id:row.id,tag:row.tag,...(typeof row.size === "string" ? {size:row.size} : {}), ...(typeof row.date === "string" ? {date:row.date}:{})}
  })
  // The upstream parser also returns [] on unrecognised console output. Never promise that means no snapshots exist.
  return {device:b.id,snapshots,emptyListVerified:snapshots.length === 0 && typeof result.raw === "string" &&
    (/^\s*ID\s+TAG\b/im.test(result.raw) || /\bno snapshots (?:available|found)\b/i.test(result.raw))}
}

/** Caller owns MobileRuntime.use and safeMutation for the complete call. Never retry an uncertain dispatch. */
export async function applyDeviceEnvironment(h: Host,b: Binding,input: unknown,signal?: AbortSignal): Promise<EnvironmentReceipt> {
  const caps = environmentCapabilities(b)
  const op = parseEnvironmentOperation(input)
  if (!caps.operations.includes(op.kind)) throw Error(op.kind + " not supported by the selected " + b.platform + " adapter")
  check(signal)
  const receipt = {device:b.id,platform:b.platform,operation:op.kind,status:"acknowledged",appVerified:false} as const
  if (b.platform === "ios") {
    const rotate = op.kind === "orientation"
    const program = rotate ? "serve-sim" : "xcrun"
    const args = op.kind === "orientation" ? ["rotate",op.orientation,"-d",b.id,"--url",origin(b)] :
      op.kind === "location" ? ["simctl","location",b.id,"set",op.latitude + "," + op.longitude] :
      ["simctl","location",b.id,"clear"]
    let result
    try {
      result = await h.shell.execute(program,{args,timeout:45000,...(rotate ? {env:{SERVE_SIM_CONTROL:"0"}}:{})})
    } catch {
      throw Error(program + " interrupted. " + uncertain)
    }
    if (!result.success || result.code !== 0) throw Error(program + " failed (" + result.code + "). " + uncertain)
    return {...receipt,backend:rotate ? "serve-sim" : "simctl"}
  }
  let params: Record<string,unknown>
  switch (op.kind) {
    case "orientation": params = {action:"rotate",orientation:op.orientation}; break
    case "location": params = {action:"geo",lat:op.latitude,lon:op.longitude}; break
    case "network": case "battery": {
      const {kind,...settings} = op
      params = {action:kind,...settings}; break
    }
    case "reset-battery": params = {action:"battery",reset:true}; break
    case "save-snapshot": {
      // No caller-supplied tag, default_boot overwrite, or read-before-overwrite race.
      const name = "cognia-" + (op.label ? op.label + "-" : "") + crypto.randomUUID()
      const result = await rpc(h,b,{action:"snapshot",op:"save",name},190000,signal)
        .catch(err => { throw Error("Snapshot " + name + ": " + (err instanceof Error ? err.message : uncertain)) })
      if (result.op !== "save" || result.name !== name) throw Error("Snapshot " + name + ": " + uncertain)
      return {...receipt,backend:"serve-avd",snapshotName:name}
    }
    default: throw Error("Unsupported operation")
  }
  const result = await rpc(h,b,params,45000,signal)
  if (op.kind === "battery" || op.kind === "reset-battery") {
    if (!(result.level === null || (typeof result.level === "number" && Number.isInteger(result.level) && result.level >= 0 && result.level <= 100)) ||
        typeof result.plugged !== "string" || !power.some(k=>k === result.plugged) ||
        (op.kind === "battery" && ((op.level !== undefined && op.level !== result.level) || (op.plugged !== undefined && op.plugged !== result.plugged)))) {
      throw Error("Requested battery state not confirmed by guest read-back. " + uncertain)
    }
    return {...receipt,backend:"serve-avd",observedBattery:{level:result.level,plugged:result.plugged}}
  }
  const matching = op.kind === "orientation" ? result.applied === true :
    op.kind === "location" ? result.lat === op.latitude && result.lon === op.longitude :
    op.kind === "network" && (op.speed === undefined || result.speed === op.speed) && (op.delay === undefined || result.delay === op.delay)
  if (!matching) throw Error("Missing or mismatched environment acknowledgement. " + uncertain)
  return {...receipt,backend:"serve-avd"}
}
