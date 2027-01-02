# Agent Sentry / Agent Sentry 安全中心

**Version 0.2.0 — a local-first Cognia security posture center, not a mandatory security gateway.**

Open the native rail, command palette "Open Agent Sentry", or /sentry. Pick the account-only scope or a specific Cognia project; press Check now. External Agent and runtime inventory (prefers Host cache; cache miss can trigger version checks) is optional (account-wide, never attributed to a project). Native UI components, native i18n and settings are used. No model, no network, no scanner, no tool execution, no Agent session launch and no background collection.

四个界面：概览（观察时间/证据覆盖）、资产（配置、权限规则计数、MCP、Skills、外部 Agent、运行就绪）、发现（来源、建议、原生设置跳转、按严重性/复核状态筛选及标记知悉/跟进/重新打开）、历史（独立的检查记录与复核时间线、任意同范围两次证据对比、历史/指定差异 JSON 导出及按范围清除）。可主动复制 JSON；该报告只含固定类别及计数，不含工作区 ID、资产名称、路径、工具参数、提示词、环境变量或密钥。MCP、配置条目及外部 Agent 资产名称仅在界面即时展示。配置事实包含账户级设置、MCP、Skills；Host 的 Claude Hook 配置事实在桌面只针对所选主根目录，不能作为全部 worktree 的覆盖证明。账户范围外部 Agent 元数据并不证明该 Agent 属于所选项目。数据源不可用、部分可用、未请求分别呈现，从不把不可读取算作零或安全。

## Permissions / sources

| Public SDK | Use | Scope |
|---|---|---|
| project:read | project names/IDs; choose scope explicitly | selected project |
| agent-config:read | readFacts, listSurfaces | exact project ID or null; account facts may coexist |
| agent:external:read | list and listRuntimes(refresh:false), preferring the Host cache (cache miss may run version probes), only opt-in per run | account-wide |
| extension:ui | native view, quick action and command | local |
| clipboard:write | only after user presses Copy JSON | metadata export |

Private storage uses only the plugin namespace. Scope ID is used to separate snapshot history and review annotations; no names or content saved. Review actions are fixed enums and timestamps, not free-text notes. The first-party configuration metadata remains unchanged by review. Every new observation is marked as new evidence requiring reconfirmation even if the aggregate count happens to be the same. Acknowledging does not imply resolution, override, permit, runtime enforcement or verified safety. Save is explicit. Configurable retention (5–100, default 20 summaries per scope), unrelated to Agent context. Clear snapshot history and review history are separate explicit confirmations; each removes only the selected scope. Older v0.1.0 saved summaries remain readable. Review history is user-generated only, with no automatic event accumulation or recording of Agent activity. Unknown/malformed review storage is shown as unavailable and not overwritten. Two saved summaries or current and saved can be compared by source states and comparable known counts; a missing/unrequested source cannot produce a numerical delta. Exports omit scope IDs, assets, raw prompts, tool parameters and contents as before. Cancellation and scope changes discard pending observations; the SDK reads themselves cannot be canceled after dispatch. A snapshot is a metadata observation with time, not an atomic or immutable security log.

## Host / SDK gaps (NOT implemented here)

1. **Minimal scoped ActionReview read API** (proposed): a paged read-only projection by selected project/worktree/session/run with authenticated viewer, timestamp, source/decision authority, action receipt, and optional confirmed effect receipt. No raw payload, prompt or credentials in the default view. The current native governance producers distinguish effects, but the legacy tool-authorization projection labels delivered permission decisions as executed and as human; do not expose that as actual execution. UI must distinguish decision, permission delivery and independently confirmed effect. Host owns projection semantics and redaction.
2. **Scope-aware live coverage API**: for a selected live run, return actual policy/hook attachment, runtime capability and last confirmed heartbeat/check outcome; differentiate observed only, supported/configured, and currently enforced. Current external Agent registry is account-level and capability declarations are not proof of per-call enforcement.
3. **Mandatory policy/approval and effect owner**: only Host/adapter can enforce policy before a native, MCP, workflow, Squad or external provider execution and bind it to authoritatively scoped requests. Plugin cannot pretend that tool hooks cover all routes, and does not register interception hooks in this release. No arbitrary fail-closed rules or policy bypass.
4. **Security event delivery**: the plugin's history contains explicit local posture snapshots and user review annotations only. Host's existing operation.completed interceptor is plugin-scope, best-effort (bounded queue), and cannot demonstrate authenticated project/worktree binding or every operation. It is not used in this release, and no new interception/trace/session permissions are requested. A trustworthy scoped decision/effect feed needs an existing or future Host contract with scope and delivery semantics. Trace read and the securityScans run controller are not substitutes. The user's instruction prohibits modifying Host APIs; this repository changes only this new plugin.
5. Optional trusted decision provider and later enterprise connector: native ctx.decisions already exists, so no special API for simple typed advisory questions is required; model use is intentionally absent here and cannot substitute for execution receipts. Actual external service integration needs an official supported API, opt-in data transfer and permissions. No vendor account or endpoint is bundled.

## Install / packaging

The authoritative producer can build the ZIP without changing the shared release tree:
`node --input-type=module -e 'import {buildAll} from "./scripts/build.mjs";console.log(await buildAll({requested:["cognia-agent-sentry"],outDir:"plugins/cognia-agent-sentry/dist"}))'`
Use the generated ZIP with Cognia's normal plugin import flow. Enable intentionally; not registered in the marketplace or built-in artifact set. Marketplace catalogue requires maintainer/release-owner action; this plugin does not change it. Do not treat producer validation as proof of real Host installation. See REAL_TEST_MATRIX.md.

## 0.2.0 changes

- Finding review queue, scope-isolated annotation and timestamp history, explicit re-open and re-review on new evidence. No security claim is derived from a person's acknowledgement; unknown findings remain unknown.
- Native settings shortcuts (external agents, MCP, Prompt Center, general Settings), always on explicit click and never apply a setting.
- Additional configuration facts: instruction loading mode, account/project inclusion, permission metadata that cannot be classified, and enabled external agents configured for shared state (review only, not a reported vulnerability).
- Host runtime inventory distinguishes installed/missing/package-runner/not-local; cached data still isn't enforcement evidence.
- Export current/historical JSON or an explicit selected before/after comparison, with evidence states, numeric differences, finding changes and scoped annotations.
- Preserved the same five permissions. No model, hooks, external service, attack scans, background polling or Host changes.
