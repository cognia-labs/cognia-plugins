import type { PluginContext } from "@cognia/plugin-sdk"
import type { Binding } from "./runtime"
import { admitted } from "./admission"
type Host = Pick<PluginContext, "shell" | "network">
export type Selector = { kind: "label" | "id"; value: string }
type Node = Record<string, unknown>
type Match = { node: Node; ref?: string; point?: { x: number; y: number }; path?: number[] }
export function selector(kind: unknown, value: unknown): Selector {
  if (
    (kind !== "label" && kind !== "id") ||
    typeof value !== "string" ||
    !value.trim() ||
    /[\0-\x1f\x7f]/.test(value)
  )
    throw Error("Select a non-empty exact label or accessibility ID")
  return { kind, value }
}
const object = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v)
function point(v: unknown): v is { x: number; y: number } {
  return (
    object(v) &&
    [v.x, v.y].every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1)
  )
}
function base(b: Binding) {
  return "http://127.0.0.1:" + b.port + "/helper/" + encodeURIComponent(b.id)
}
function abort(signal?: AbortSignal) {
  if (signal?.aborted) throw Error("Cancelled before dispatch")
}
export function iosMatches(payload: unknown, s: Selector): Match[] {
  if (
    !object(payload) ||
    !Array.isArray(payload.nodes) ||
    !object(payload.screen) ||
    !payload.nodes.every(object)
  )
    throw Error("Unsupported serve-sim snapshot; no assertion was made")
  return payload.nodes
    .filter(object)
    .filter((n) => n.offscreen !== true && n[s.kind] === s.value)
    .map((node) => ({
      node,
      ref: typeof node.ref === "string" && /^@e\d+$/.test(node.ref) ? node.ref : undefined,
    }))
}
/** Use the raw hierarchy as evidence, not upstream wait's no-match-on-error.
 * See serve-avd src/ax.ts and device-session.ts for exact fields and rotated dimensions. */
export function androidMatches(payload: unknown, config: unknown, s: Selector): Match[] {
  if (
    !object(payload) ||
    !object(payload.root) ||
    typeof payload.root.class !== "string" ||
    !object(config) ||
    typeof config.width !== "number" ||
    typeof config.height !== "number" ||
    config.width <= 1 ||
    config.height <= 1 ||
    !Number.isFinite(config.width) ||
    !Number.isFinite(config.height) ||
    typeof payload.rotation !== "number" ||
    payload.rotation !== config.rotation
  )
    throw Error("No valid current Android hierarchy/display; no assertion made")
  const width = config.width,
    height = config.height
  const result: Match[] = []
  const visit = (node: Node, path: number[]) => {
    if (typeof node.class !== "string") throw Error("Malformed Android hierarchy")
    if (
      s.kind === "id"
        ? node.resourceId === s.value
        : node.text === s.value || node.contentDesc === s.value
    ) {
      const b = node.bounds
      if (
        !object(b) ||
        ![b.left, b.top, b.right, b.bottom].every(
          (v) => typeof v === "number" && Number.isFinite(v),
        )
      )
        throw Error("Matching node has no valid bounds")
      const left = Number(b.left),
        right = Number(b.right),
        top = Number(b.top),
        bottom = Number(b.bottom)
      if (right > left && bottom > top && right > 0 && bottom > 0 && left < width && top < height) {
        const { children, ...rest } = node
        const x = (left + right) / 2,
          y = (top + bottom) / 2
        const pos =
          left >= 0 && top >= 0 && right <= width && bottom <= height
            ? { x: x / (width - 1), y: y / (height - 1) }
            : undefined
        result.push({ node: rest, path, point: point(pos) ? pos : undefined })
      }
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children) || !node.children.every(object))
        throw Error("Malformed Android children")
      node.children.forEach((n, i) => visit(n, [...path, i]))
    }
  }
  visit(payload.root, [])
  return result
}
export async function find(
  h: Host,
  b: Binding,
  s: Selector,
  signal?: AbortSignal,
  timeout = 20000,
) {
  abort(signal)
  if (b.platform === "ios") {
    const r = await h.network.get<unknown>(base(b) + "/ax/snapshot", { timeout, signal })
    abort(signal)
    if (!r.ok) throw Error("Accessibility observation failed (HTTP " + r.status + ")")
    return iosMatches(r.data, s)
  }
  if (s.kind === "id" && !/^[A-Za-z0-9_.$]+:id\/[A-Za-z0-9_.$]+$/.test(s.value))
    throw Error("Use a fully qualified Android resource ID (package:id/name)")
  const deadline = Date.now() + timeout
  const cfg = await h.network.get<unknown>(base(b) + "/config", { timeout, signal })
  abort(signal)
  if (!cfg.ok) throw Error("Android display configuration unavailable")
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw Error("Display observation timed out")
  const r = await h.network.get<unknown>(base(b) + "/ax", { timeout: remaining, signal })
  abort(signal)
  if (!r.ok) throw Error("Android hierarchy unavailable (HTTP " + r.status + ")")
  return androidMatches(r.data, cfg.data, s)
}
export async function tapMatch(
  h: Host,
  b: Binding,
  s: Selector,
  check: () => Promise<void>,
  signal?: AbortSignal,
) {
  let m = await find(h, b, s, signal)
  if (m.length !== 1)
    throw Error("Expected one visible exact match; found " + m.length + ". No tap sent.")
  const first = m[0]
  await check()
  abort(signal)
  m = await find(h, b, s, signal)
  if (m.length !== 1 || m[0].node.enabled === false || m[0].node.offscreen === true)
    throw Error("Target no longer uniquely available; no tap sent")
  const match = m[0]
  abort(signal)
  if (
    b.platform === "ios"
      ? first.ref !== match.ref
      : JSON.stringify([
          first.path,
          first.node.package,
          first.node.resourceId,
          first.node.class,
          first.node.bounds,
        ]) !==
        JSON.stringify([
          match.path,
          match.node.package,
          match.node.resourceId,
          match.node.class,
          match.node.bounds,
        ])
  )
    throw Error("Target changed between observations; no tap sent")
  if (b.platform === "ios") {
    if (!match.ref) throw Error("No live element ref")
    const r = await h.network.post<{ ok?: boolean; error?: string }>(
      base(b) + "/ax/act",
      { ref: match.ref, action: "tap", settle: false },
      { timeout: 20000, signal },
    )
    if (!r.ok || r.data?.ok !== true)
      throw Error(
        "Semantic action not confirmed: " +
          (r.data?.error ?? r.status) +
          ". Re-observe; no retry was sent.",
      )
    return { target: match.node, dispatched: true, verified: false, method: "accessibility-ref" }
  }
  if (!match.point) throw Error("No valid normalized center; no coordinate fallback")
  // AVD find and tap are separate RPCs. Another controller can still change UI
  // between them. Do not claim an atomic semantic action or business success.
  const r = await h.network.post<{ ok?: boolean }>(
    base(b) + "/action",
    { action: "tap", ...match.point },
    { timeout: 20000, signal },
  )
  if (!r.ok || r.data?.ok !== true)
    throw Error("Tap delivery not confirmed. Re-observe; no retry was sent.")
  return {
    target: match.node,
    dispatched: true,
    verified: false,
    method: "fresh-exact-match-center",
  }
}
export async function condition(
  read: (remaining: number) => Promise<Match[]>,
  want: "present" | "absent" | "unique",
  timeout: number,
  signal?: AbortSignal,
) {
  if (
    !["present", "absent", "unique"].includes(want) ||
    !Number.isFinite(timeout) ||
    timeout < 1000 ||
    timeout > 45000
  )
    throw Error("Condition timeout must be 1–45 seconds")
  const start = Date.now(),
    end = start + timeout
  let matches: Match[] | undefined,
    attempts = 0
  while (Date.now() < end) {
    abort(signal)
    matches = await read(Math.max(1, end - Date.now()))
    attempts++
    abort(signal)
    if (Date.now() > end) break
    if (
      want === "absent"
        ? matches.length === 0
        : want === "unique"
          ? matches.length === 1
          : matches.length > 0
    )
      return {
        satisfied: true,
        attempts,
        elapsedMs: Date.now() - start,
        count: matches.length,
        matches,
      }
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        reject(Error("Condition cancelled"))
      }
      const timer = setTimeout(
        () => {
          signal?.removeEventListener("abort", stop)
          resolve()
        },
        Math.min(800, Math.max(0, end - Date.now())),
      )
      if (signal?.aborted) stop()
      else signal?.addEventListener("abort", stop, { once: true })
    })
  }
  return {
    satisfied: false,
    reason: "timeout",
    attempts,
    elapsedMs: Date.now() - start,
    lastCount: matches?.length ?? null,
    matches: matches ?? [],
  }
}
export type Swipe = { x1: number; y1: number; x2: number; y2: number }
export async function swipe(h: Host, b: Binding, g: Swipe, signal?: AbortSignal) {
  if (
    !point({ x: g.x1, y: g.y1 }) ||
    !point({ x: g.x2, y: g.y2 }) ||
    (g.x1 === g.x2 && g.y1 === g.y2)
  )
    throw Error("Swipe needs two distinct normalized points")
  abort(signal)
  if (b.platform === "android") {
    const r = await h.network.post<{ ok?: boolean }>(
      base(b) + "/action",
      { action: "swipe", ...g, durationMs: 350 },
      { timeout: 20000, signal },
    )
    if (!r.ok || r.data?.ok !== true) throw Error("Swipe delivery not confirmed; re-observe")
  } else {
    const events = Array.from({ length: 9 }, (_, i) => ({
      type: i === 0 ? "begin" : i === 8 ? "end" : "move",
      x: g.x1 + ((g.x2 - g.x1) * i) / 8,
      y: g.y1 + ((g.y2 - g.y1) * i) / 8,
    }))
    const r = await admitted(
      () =>
        h.shell.execute("serve-sim", {
          args: [
            "gesture",
            JSON.stringify(events),
            "-d",
            b.id,
            "--url",
            "http://127.0.0.1:" + b.port,
          ],
          env: { SERVE_SIM_CONTROL: "0" },
          timeout: 20000,
        }),
      "shell:execute",
      signal,
    )
    if (!r.success || r.code !== 0) throw Error("Swipe delivery not confirmed; re-observe")
  }
  return { dispatched: true, verified: false, device: b.id }
}
