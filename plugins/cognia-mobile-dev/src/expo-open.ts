import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
import { admitted } from "./admission"

type Host = Pick<PluginContext, "shell" | "network">
export type ExpoMode = "expo" | "custom"
type Server = { runId: string; root: string; port: number; device: Binding }
const safeId = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/
const safeScheme = /^[a-z][a-z0-9+.-]*$/i
const goIds = { ios: "host.exp.Exponent", android: "host.exp.exponent" } as const
function url(raw: unknown) {
  if (typeof raw !== "string" || /[\x00-\x20\x7f]/.test(raw)) throw Error("Invalid Expo URL")
  try {
    return new URL(raw)
  } catch {
    throw Error("Invalid Expo URL")
  }
}
function local(u: URL, port: number, protocol: string) {
  if (
    u.protocol !== protocol ||
    !["localhost", "127.0.0.1"].includes(u.hostname) ||
    u.port !== String(port) ||
    u.username ||
    u.password ||
    u.hash ||
    !["", "/"].includes(u.pathname) ||
    u.search
  )
    throw Error("Expo URL is not the selected loopback Metro origin")
}
export function validateExpoOpen(
  data: unknown,
  mode: ExpoMode,
  port: number,
  device: Binding,
  expectedApp?: string,
) {
  const j = data as {
    runtime?: unknown
    url?: unknown
    appId?: unknown
    scheme?: unknown
    availableRuntimes?: unknown
  }
  if (
    !j ||
    j.runtime !== mode ||
    !Array.isArray(j.availableRuntimes) ||
    !j.availableRuntimes.includes(mode)
  )
    throw Error("Expo server did not resolve the explicitly selected client runtime")
  const u = url(j.url)
  if (mode === "expo") {
    local(u, port, "exp:")
    return { url: String(j.url), appId: goIds[device.platform], scheme: "exp" }
  }
  if (
    !expectedApp ||
    !safeId.test(expectedApp) ||
    j.appId !== expectedApp ||
    typeof j.scheme !== "string" ||
    !safeScheme.test(j.scheme) ||
    u.protocol.toLowerCase() !== j.scheme.toLowerCase() + ":" ||
    u.username ||
    u.password ||
    u.hash
  )
    throw Error(
      "Expo development client does not match the user-confirmed native app ID and scheme",
    )
  const key = u.hostname === "expo-development-client" ? "url" : "__expo_url"
  if (
    !["", "expo-development-client"].includes(u.hostname) ||
    !["", "/"].includes(u.pathname) ||
    [...u.searchParams.keys()].length !== 1 ||
    !u.searchParams.has(key)
  )
    throw Error("Unsupported Expo development-client link shape")
  local(url(u.searchParams.get(key)), port, "http:")
  return { url: String(j.url), appId: expectedApp, scheme: j.scheme }
}
function shQuote(s: string) {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}
export async function openExpo(
  h: Host,
  s: Server,
  mode: ExpoMode,
  expectedApp: string | undefined,
  assertCurrent: () => Promise<void>,
  mapAndroid: () => Promise<unknown>,
  signal?: AbortSignal,
) {
  if (mode !== "expo" && mode !== "custom")
    throw Error("Choose Expo Go or development client explicitly")
  const live = () => {
    if (signal?.aborted)
      throw Error("Cancelled before next Expo operation; already dispatched effects may remain")
  }
  const check = async () => {
    live()
    await assertCurrent()
    live()
  }
  const exec = async (program: string, args: string[]) => {
    live()
    const r = await admitted(
      () => h.shell.execute(program, { args, timeout: 20000 }),
      "shell:execute",
      signal,
    )
    if (!r.success || r.code !== 0) throw Error(program + " failed (" + r.code + "): " + r.stderr)
    return r.stdout.trim()
  }
  await check()
  const link = await h.network.get<unknown>("http://127.0.0.1:" + s.port + "/_expo/open", {
    query: { platform: s.device.platform, runtime: mode },
    timeout: 8000,
    signal,
  })
  if (!link.ok)
    throw Error(
      "Expo open discovery HTTP " + link.status + "; SDK 58+ endpoint required; no link opened",
    )
  const target = validateExpoOpen(link.data, mode, s.port, s.device, expectedApp)
  const d = s.device
  if (d.platform === "android") {
    const installed = await exec("adb", ["-s", d.id, "shell", "pm", "path", target.appId])
    if (!installed.split(/\r?\n/).some((x) => x.startsWith("package:")))
      throw Error("Selected Expo client is not installed on the bound emulator")
    await check()
    await mapAndroid()
    await check()
    // The URI is not a shell template. adb shell does interpret its concatenated
    // command on the guest; quote the single validated URI before transporting it.
    const reply = await exec("adb", [
      "-s",
      d.id,
      "shell",
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      shQuote(target.url),
      "-p",
      target.appId,
    ])
    if (!/^Status:\s*ok\s*$/im.test(reply))
      throw Error("Client launch dispatched but Activity Manager did not confirm; no retry")
  } else {
    const container = await exec("xcrun", [
      "simctl",
      "get_app_container",
      d.id,
      target.appId,
      "app",
    ])
    if (
      !container.startsWith("/") ||
      !container.endsWith(".app") ||
      /[\0-\x1f\x7f]/.test(container)
    )
      throw Error("Cannot verify selected Expo client installation")
    if (mode === "custom") {
      const types = JSON.parse(
        await exec("plutil", [
          "-extract",
          "CFBundleURLTypes",
          "json",
          "-o",
          "-",
          container + "/Info.plist",
        ]),
      )
      if (
        !Array.isArray(types) ||
        !types.some(
          (t) =>
            Array.isArray(t.CFBundleURLSchemes) && t.CFBundleURLSchemes.includes(target.scheme),
        )
      )
        throw Error("Installed development client does not declare the selected scheme")
    }
    await check()
    await exec("xcrun", ["simctl", "openurl", d.id, target.url])
  }
  // macOS simctl routes schemes via the simulator OS; foreground evidence is
  // independent, and even a matching client is not evidence of JS project load.
  live()
  let foreground: string | null = null
  try {
    const result = await h.network.get<{ bundleId?: string; packageName?: string }>(
      "http://127.0.0.1:" + d.port + "/helper/" + d.id + "/foreground",
      { timeout: 6000, signal },
    )
    if (result.ok)
      foreground = (d.platform === "ios" ? result.data?.bundleId : result.data?.packageName) ?? null
  } catch {
    /* Launch already dispatched; missing readback is unknown. */
  }
  return {
    runId: s.runId,
    worktree: s.root,
    device: d.id,
    runtime: mode,
    expectedClient: target.appId,
    dispatched: true,
    foreground,
    clientVerified: foreground === target.appId,
    projectLoaded: "unverified" as const,
    message:
      "Requested Expo project URL on the selected device; verify a project-specific screen/element after client launch",
  }
}
