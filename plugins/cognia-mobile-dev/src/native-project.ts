export function validateVariant(value: string) {
  const v = value.trim()
  if (!/^[a-z][A-Za-z0-9]*$/.test(v) || /(?:AndroidTest|UnitTest|TestFixtures)$/.test(v))
    throw Error("Select an exact Gradle application variant (e.g. freeDebug)")
  return v
}
export function variantTask(variant: string, kind: "assemble" | "bundle") {
  const v = validateVariant(variant)
  return kind + v[0].toUpperCase() + v.slice(1)
}
export type GradleCandidate = { module: string; variant: string; action: "assemble" | "bundle" }
/** Gradle's text task listing is evidence of a candidate, not proof it is an app. */
export function gradleCandidates(output: string): GradleCandidate[] {
  const results: GradleCandidate[] = []
  for (const line of output.split(/\r?\n/)) {
    const first = line.trim().split(/\s+/)[0]
    const m = /^(:?(?:[A-Za-z_][\w]*:)+)(assemble|bundle)([A-Z][A-Za-z0-9]*)$/.exec(first)
    if (!m) continue
    const variant = m[3][0].toLowerCase() + m[3].slice(1)
    try {
      validateVariant(variant)
    } catch {
      continue
    }
    const module = (m[1].startsWith(":") ? m[1] : ":" + m[1]).slice(0, -1)
    if (!results.some((v) => v.module === module && v.variant === variant && v.action === m[2]))
      results.push({ module, variant, action: m[2] as GradleCandidate["action"] })
  }
  return results
}
export function xcodeSchemes(raw: string): string[] {
  const data = JSON.parse(raw),
    schemes = data.project?.schemes ?? data.workspace?.schemes
  if (!Array.isArray(schemes) || !schemes.every((s) => typeof s === "string" && s.length > 0))
    throw Error("Unexpected xcodebuild -list JSON")
  return [...new Set(schemes)]
}
type Metadata = {
  variantName: string
  applicationId: string
  elements: Array<{
    outputFile: string
    filters: Array<{ filterType: string; value: string }>
    type?: string
  }>
}
export function parseApkMetadata(raw: string, variant: string, appId: string): Metadata {
  const j = JSON.parse(raw)
  if (
    j?.variantName !== variant ||
    j.applicationId !== appId ||
    !Array.isArray(j.elements) ||
    !j.elements.length
  )
    throw Error("Build metadata does not match exact variant and application ID")
  for (const e of j.elements) {
    if (
      typeof e?.outputFile !== "string" ||
      !/^[A-Za-z0-9_][A-Za-z0-9_. +()-]*\.apk$/.test(e.outputFile) ||
      e.outputFile.includes("..") ||
      (e.filters !== undefined && !Array.isArray(e.filters))
    )
      throw Error("Invalid APK build output")
    if (typeof e.type === "string" && !["SINGLE", "ONE_OF_MANY", "UNIVERSAL"].includes(e.type))
      throw Error("Not a standalone AGP APK output; use bundletool for config splits")
    e.filters ??= []
    if (
      e.filters.some(
        (f: unknown) =>
          !f || typeof (f as any).filterType !== "string" || typeof (f as any).value !== "string",
      )
    )
      throw Error("Unknown APK filter structure")
  }
  if (new Set(j.elements.map((e: any) => e.outputFile)).size !== j.elements.length)
    throw Error("Duplicate APK paths in output manifest")
  return j
}
const densities: Record<string, number> = {
  ldpi: 120,
  mdpi: 160,
  tvdpi: 213,
  hdpi: 240,
  xhdpi: 320,
  xxhdpi: 480,
  xxxhdpi: 640,
}
export function chooseApk(meta: Metadata, abiOrder: string[], density?: number) {
  const universal = meta.elements.filter((e) => e.filters.length === 0)
  if (universal.length === 1)
    return { filename: universal[0].outputFile, selection: "unfiltered standalone APK" }
  if (universal.length > 1) throw Error("Ambiguous unfiltered APK artifacts")
  if (!abiOrder.length) throw Error("No verified ABI list for filtered APKs")
  const candidates: Array<{
    filename: string
    rank: number
    descriptor: string
    density: boolean
  }> = []
  for (const e of meta.elements) {
    if (!e.filters.length || new Set(e.filters.map((f) => f.filterType)).size !== e.filters.length)
      throw Error("Unsupported duplicate APK filters")
    if (e.filters.some((f) => f.filterType !== "ABI" && f.filterType !== "DENSITY"))
      throw Error("Unsupported APK filter; use the bundletool AAB route")
    const abi = e.filters.find((f) => f.filterType === "ABI")?.value,
      d = e.filters.find((f) => f.filterType === "DENSITY")?.value
    if (d && (!density || densities[d] === undefined || densities[d] !== density)) continue
    const idx = abi ? abiOrder.indexOf(abi) : abiOrder.length
    if (idx < 0) continue
    candidates.push({
      filename: e.outputFile,
      rank: idx,
      descriptor: e.filters.map((f) => f.filterType + "=" + f.value).join(", "),
      density: !!d,
    })
  }
  candidates.sort((a, b) => a.rank - b.rank || Number(b.density) - Number(a.density))
  if (!candidates.length)
    throw Error(
      "No compatible standalone APK for reported ABI/exact density; use universal APK or bundletool",
    )
  const best = candidates[0]
  if (candidates.slice(1).some((c) => c.rank === best.rank && c.density === best.density))
    throw Error("Multiple equally compatible APKs; refuse automatic selection")
  return { filename: best.filename, selection: best.descriptor }
}
export function effectiveDensity(raw: string) {
  const override = /^Override density:\s*(\d+)\s*$/m.exec(raw),
    physical = /^Physical density:\s*(\d+)\s*$/m.exec(raw)
  const n = Number(override?.[1] ?? physical?.[1])
  if (!Number.isSafeInteger(n) || n <= 0) throw Error("Cannot read emulator display density")
  return n
}
export function swiftEvidence(pbx: unknown) {
  const items = (pbx as { objects?: Record<string, { isa?: string; packageReferences?: unknown }> })
    ?.objects
  if (!items || typeof items !== "object") throw Error("Unsupported project.pbxproj plist")
  return Object.values(items).some(
    (obj) =>
      ["XCRemoteSwiftPackageReference", "XCLocalSwiftPackageReference"].includes(obj?.isa ?? "") ||
      (obj?.isa === "PBXProject" &&
        Array.isArray(obj.packageReferences) &&
        obj.packageReferences.length > 0),
  )
}
export function packageManager(p: unknown, files: string[]) {
  const lock = (
    [
      "pnpm-lock.yaml",
      "yarn.lock",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "bun.lock",
      "bun.lockb",
    ] as const
  ).filter((f) => files.includes(f))
  const declared = typeof (p as any)?.packageManager === "string" ? (p as any).packageManager : ""
  const kind = declared.split("@")[0]
  const byLock = lock.map((f) =>
    f.startsWith("pnpm")
      ? "pnpm"
      : f.startsWith("yarn")
        ? "yarn"
        : f.startsWith("bun")
          ? "bun"
          : "npm",
  )
  const conflict = new Set(byLock).size > 1 || (kind && byLock.length > 0 && !byLock.includes(kind))
  if (conflict)
    return {
      manager: null,
      evidence: [declared, ...lock].filter(Boolean),
      command: null,
      reason: "Conflicting lockfiles/packageManager; choose the project's intended manager",
    }
  const manager = kind || byLock[0]
  const cmds: Record<string, string> = {
    pnpm: "pnpm install --frozen-lockfile",
    yarn: "See Yarn version: --immutable for modern Yarn, --frozen-lockfile for classic",
    npm: "npm ci",
    bun: "bun install --frozen-lockfile",
  }
  return {
    manager: manager || null,
    evidence: [declared, ...lock].filter(Boolean),
    command: lock.length ? (cmds[manager] ?? null) : null,
    reason: lock.length
      ? "Use the existing lockfile and matching toolchain; not automatically executed"
      : "No lockfile in this directory; inspect the workspace root before installing",
  }
}
