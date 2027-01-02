/**
 * Demo balance adapter (ADR-0025) — reference implementation of the
 * `balance-adapter` capability. Resolves a fictional "example-credits" provider
 * whose JSON balance endpoint returns `{ balance, currency }`. Pure, like every
 * real adapter in `lib/subscription/balance/adapters/*`: it only describes the
 * authed GET and parses the body — the Tauri host performs the HTTP.
 *
 * Registered declaratively via `manifest.balanceAdapters`; the plugin manager's
 * `OVERLAY_REGISTRY_CAPABILITIES` dispatch loop adds it to the balance-adapter
 * overlay registry, which `findBalanceAdapter` consults before the built-ins.
 */

import { defineBalanceAdapter } from "@cognia/plugin-sdk"

export const demoBalanceAdapter = defineBalanceAdapter({
  id: "cognia-agent-team-examples:demo-balance",
  key: "example-credits",
  name: "Example Credits (example)",
  matches: (q) =>
    q.providerKey === "example-credits" || Boolean(q.baseUrl?.includes("credits.example.com")),
  request: (q) => ({
    url: `${q.baseUrl.replace(/\/+$/, "")}/v1/balance`,
    headers: { authorization: `Bearer ${q.token}` },
  }),
  parse: (status, body, q) => {
    const base = {
      fetchedAt: Date.now(),
      providerKey: q.providerKey,
      accountId: q.accountId,
      kind: "credit" as const,
    }
    if (status !== 200) return { ...base, raw: { status }, error: `HTTP ${status}` }
    const invalid = { ...base, raw: { status }, error: "Unparseable balance response" }
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return invalid
    }
    if (
      typeof parsed !== "object" ||
      !parsed ||
      !("balance" in parsed) ||
      typeof parsed.balance !== "number" ||
      !Number.isFinite(parsed.balance)
    )
      return invalid
    const currency = "currency" in parsed ? parsed.currency : undefined
    if (currency !== undefined && (typeof currency !== "string" || !currency.trim())) return invalid
    return { ...base, remaining: parsed.balance, currency, unit: currency, raw: parsed }
  },
})
