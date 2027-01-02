import type { PluginContext } from "@cognia/plugin-sdk"
import type { Platform } from "./runtime"

/** A setup preference, not a device/project lease. Never use it to authorize work. */
export const setupFeatures = ["device", "preview", "native", "javascript", "flutter"] as const
export type SetupFeature = (typeof setupFeatures)[number]
export type SetupPreference = { platform: Platform; feature: SetupFeature }
export const defaultSetup: SetupPreference = { platform: "ios", feature: "device" }
export const setupCommand = "mobile-check-setup"

export function parseSetup(config: Record<string, unknown> = {}): SetupPreference {
  const platform = config.setupPlatform ?? defaultSetup.platform
  const feature = config.setupFeature ?? defaultSetup.feature
  if (platform !== "ios" && platform !== "android") throw Error("Unknown setup platform")
  if (!setupFeatures.includes(feature as SetupFeature)) throw Error("Unknown setup feature")
  return { platform, feature: feature as SetupFeature }
}

type Tool = {
  name: string
  category: string
  requiredFor: readonly SetupFeature[]
  documentation: string
}
const all = setupFeatures
const apple = "https://developer.apple.com/xcode/"
const android = "https://developer.android.com/studio"
const node = "https://nodejs.org/en/download"
const flutter = "https://docs.flutter.dev/install"
const shared: Tool[] = [
  { name: "node", category: "javascript", requiredFor: ["javascript"], documentation: node },
  { name: "lsof", category: "listener-ownership", requiredFor: ["javascript"], documentation: "https://github.com/lsof-org/lsof" },
  { name: "flutter", category: "flutter", requiredFor: ["flutter"], documentation: flutter },
]
const catalog: Record<Platform, Tool[]> = {
  ios: [
    { name: "xcrun", category: "device", requiredFor: all, documentation: apple },
    {
      name: "xcodebuild",
      category: "native",
      requiredFor: ["native", "flutter"],
      documentation: apple,
    },
    { name: "plutil", category: "native", requiredFor: ["native"], documentation: apple },
    {
      name: "serve-sim",
      category: "preview",
      requiredFor: ["preview"],
      documentation: "https://github.com/EvanBacon/serve-sim",
    },
    {
      name: "pod",
      category: "pods",
      requiredFor: [],
      documentation: "https://guides.cocoapods.org/using/getting-started.html",
    },
    ...shared,
  ],
  android: [
    {
      name: "adb",
      category: "device",
      requiredFor: all,
      documentation: "https://developer.android.com/tools/releases/platform-tools",
    },
    {
      name: "emulator",
      category: "avd",
      requiredFor: [],
      documentation: "https://developer.android.com/studio/run/managing-avds",
    },
    {
      name: "java",
      category: "native",
      requiredFor: ["native", "flutter"],
      documentation: "https://developer.android.com/build/jdks",
    },
    {
      name: "apkanalyzer",
      category: "apk",
      requiredFor: ["native"],
      documentation: "https://developer.android.com/tools/apkanalyzer",
    },
    {
      name: "bundletool",
      category: "aab",
      requiredFor: [],
      documentation: "https://developer.android.com/tools/bundletool",
    },
    {
      name: "serve-avd",
      category: "preview",
      requiredFor: ["preview"],
      documentation: "https://github.com/hsandhu/serve-avd",
    },
    ...shared.map((tool) => tool.name === "lsof" ? { ...tool, requiredFor: ["preview", "javascript"] as const } : tool),
  ],
}

export type ToolStatus = "found" | "missing" | "unverified"
export type ToolchainReport = {
  platform: Platform
  feature: SetupFeature
  tools: Array<
    Tool & {
      required: boolean
      path: string | null
      status: ToolStatus
      verified: "PATH evidence only"
    }
  >
  sdk: { kind: "simctl" | "adb"; status: ToolStatus; note: string; documentation: string } | null
  missing: string[]
  unverified: string[]
  selectedPathReady: boolean
  selectedChecksReady: boolean
  note: string
}

export function toolHelp(platform: Platform, name: string): string {
  if (platform !== "ios" && platform !== "android") throw Error("Unknown setup platform")
  const tool = catalog[platform].find((p) => p.name === name)
  if (tool) return tool.documentation
  if (platform === "ios" && name === "simctl") return apple
  if (platform === "android" && name === "android-sdk") return android
  throw Error("Unknown toolchain documentation target")
}

type Host = Pick<PluginContext, "shell">
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw Error("Toolchain check cancelled")
}

/**
 * Read-only executable discovery. SDK checks are explicit and never boot a
 * device or run a project. A stub on PATH is not evidence of an installed SDK.
 * Permission failure and unexpected output are unknown, not "missing".
 */
export async function probeToolchain(
  host: Host,
  platform: Platform,
  feature: SetupFeature = "device",
  verifySdk = false,
  signal?: AbortSignal,
): Promise<ToolchainReport> {
  parseSetup({ setupPlatform: platform, setupFeature: feature })
  const rows = catalog[platform]
  cancelled(signal)
  let paths: string[] = []
  let missingKnown = false
  try {
    const probe = await host.shell.execute("which", {
      args: rows.map((x) => x.name),
      timeout: 10000,
    })
    cancelled(signal)
    // which prints one absolute pathname per found name; never use its
    // output as a command or interpret arbitrary text as a pathname.
    if ([0, 1].includes(probe.code)) {
      paths = probe.stdout.split(/\r?\n/).filter((x) => x.startsWith("/") && !x.includes("\0"))
      missingKnown = probe.code === 1 && !probe.stderr.trim()
    }
  } catch {
    cancelled(signal)
  }
  const tools = rows.map((row) => {
    const path = paths.find((x) => x.split("/").at(-1) === row.name) ?? null
    return {
      ...row,
      required: row.requiredFor.includes(feature),
      path,
      status: (path ? "found" : missingKnown ? "missing" : "unverified") as ToolStatus,
      verified: "PATH evidence only" as const,
    }
  })
  let sdk: ToolchainReport["sdk"] = null
  if (verifySdk) {
    const core = tools.find((t) => t.name === (platform === "ios" ? "xcrun" : "adb"))
    if (platform === "ios") {
      sdk = {
        kind: "simctl",
        status: core?.status === "missing" ? "missing" : "unverified",
        note: "Xcode developer selection and simctl not verified",
        documentation: apple,
      }
      // xcode-select -p is a read-only selection probe. Avoid running the
      // xcrun stub if no compatible developer directory is selected.
      if (core?.status === "found") {
        try {
          cancelled(signal)
          const selected = await host.shell.execute("xcode-select", {
            args: ["-p"],
            timeout: 10000,
          })
          cancelled(signal)
          const root = selected.stdout.trim()
          if (selected.success && root.startsWith("/") && !root.endsWith("/CommandLineTools")) {
            const resolved = await host.shell.execute("xcrun", {
              args: ["--find", "simctl"],
              timeout: 10000,
            })
            cancelled(signal)
            sdk = {
              ...sdk,
              status:
                resolved.success && resolved.stdout.trim().startsWith("/") ? "found" : "unverified",
              note:
                resolved.success && resolved.stdout.trim().startsWith("/")
                  ? "Selected Xcode resolves simctl; no Simulator runtime/device was checked"
                  : "Selected Xcode does not resolve simctl",
            }
          } else {
            sdk = {
              ...sdk,
              note: "Full Xcode developer directory not verified; command line tools alone do not provide Simulator",
            }
          }
        } catch {
          cancelled(signal)
        }
      }
    } else {
      sdk = {
        kind: "adb",
        status: core?.status === "missing" ? "missing" : "unverified",
        note: "adb version not verified",
        documentation: toolHelp("android", "adb"),
      }
      if (core?.status === "found") {
        try {
          cancelled(signal)
          const version = await host.shell.execute("adb", { args: ["version"], timeout: 10000 })
          cancelled(signal)
          if (version.success && version.stdout.includes("Android Debug Bridge version"))
            sdk = {
              ...sdk,
              status: "found",
              note: "adb version responded; no SDK image, AVD or emulator connection was checked",
            }
        } catch {
          cancelled(signal)
        }
      }
    }
  }
  const missing = tools.filter((t) => t.required && t.status === "missing").map((t) => t.name)
  const unverified = tools.filter((t) => t.required && t.status === "unverified").map((t) => t.name)
  const selectedPathReady = missing.length === 0 && unverified.length === 0
  if (sdk?.status === "missing" && !missing.includes(sdk.kind)) missing.push(sdk.kind)
  if (sdk?.status === "unverified" && !unverified.includes(sdk.kind) && !missing.includes(sdk.kind))
    unverified.push(sdk.kind)
  return {
    platform,
    feature,
    tools,
    sdk,
    missing,
    unverified,
    selectedPathReady,
    selectedChecksReady:
      verifySdk && missing.length === 0 && unverified.length === 0 && sdk?.status === "found",
    note: "Presence and selected SDK checks only; SDK versions, licenses, runtimes, project dependencies and device readiness require independent evidence. No installation, update or device boot was performed.",
  }
}
