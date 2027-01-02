# Agent Sentry 0.2.0 — real integration acceptance (not yet executed)
Use an authorized test workspace, synthetic configuration, and non-sensitive names. No outside system, credentials, attacks, external service, destructive commands or scans are required.

| # | Cognia UI / operation | Expected evidence |
|---|---|---|
| 1 | Import canonical ZIP into current Cognia desktop | Manifest/permissions shown; no network, shell, write-agent config, tool-intercept or service credentials requested |
| 2 | Open installed plugin; enable manually | Rail, palette and /sentry open the same view; no automatic facts collection |
| 3 | Switch locale en/zh-CN | All four tabs, findings, settings and messages reflect locale; verify plugin-ui appearance |
| 4 | Choose workspace A and check | Facts and surface inventory timestamped; no agent content; only selected scope |
| 5 | Choose B with different synthetic configuration | New data belongs to B, not A; historical list B only |
| 6 | Select account-only | No current workspace substitution; distinction shown |
| 7 | Click check on A, change to B before completion | Late A result discarded; B never displays A's snapshot |
| 8 | Cancel an in-progress check | Pending SDK reads may finish but cannot publish |
| 9 | Remove a test workspace from native project list before reload | Old selected scope invalid, check disabled until another scope selected |
| 10 | Use browser or unavailable Host for hook metadata | Unknown vs genuine count; no clean verdict |
| 11 | Return failed/unavailable surface owners on test Host | Partial source + review/unknown finding |
| 12 | Leave external inventory unchecked | Calls not made, "Not requested" not zero |
| 13 | Select external inventory explicit opt-in | Account-level external Agent readiness shown, runtime inventory prefers Host cache; on a miss version probes are possible, but no Agent session is created |
| 14 | Unpaired Host | Runtime unavailable, not “every runtime missing” |
| 15 | Enabled synthetic external config with blocked/error readiness | Advisory review only; no connection or execution |
| 16 | Save summary | Local history contains one summary for selected scope, no raw prompt or tool content |
| 17 | Save same snapshot twice | Single history entry |
| 18 | Sample another snapshot then save | Both timestamps visible; findings changes relative to saved snapshot |
| 19 | Previously observed external finding, omit external data next time | “Unverified / not comparable”, NOT “resolved” |
| 20 | Set history retention via native settings, check repeatedly | Limit applies next save only; no Agent context pruning |
| 21 | Copy report to local text editor | JSON shows local posture evidence, actual enforcement not verified; no raw paths/IDs/names/credentials |
| 22 | Deny clipboard write | Clear error, no claim of copied success |
| 23 | Clear saved history, cancel confirmation first | No deletion until explicit confirm |
| 24 | Confirm clear for B | A history still present |
| 25 | Disable plugin during check | Late result discarded; no active collection |
| 26 | Re-enable, view history | Saved scope-specific history retained according to Host plugin storage |
| 27 | On a supported browser/mobile plugin host inspect view | Native UI loads where APIs exist; unavailable data sources degrade honestly |
| 28 | Inspect coverage | No claims of actual inhibition or approval/effect; no network egress or provider connection |
| 29 | Scroll and keyboard interaction | Native ScrollArea, Tabs, Select, Checkbox and Buttons usable in narrow rail |
| 30 | Existing Config Governance, Laya Guard and Host policy controls | Still present and unaffected; independent Sentry plugin owns no mandatory security decisions |

Separate Host acceptance after explicit future extension: scoped decision/effect evidence with policy decision not labelled human, permission dispatch not labelled executed, correct worktree identity, denied/unknown receipts correctly rendered, no cross-project results. Not part of this plugin ZIP.

## 0.2.0 user-driven review and comparison

| # | Operation | Expected evidence |
|---|---|---|
| 31 | Mark a synthetic configuration finding acknowledged | Finding stays visible, user annotation and observed time are shown; no policy or setting changes |
| 32 | Mark follow-up and then reopen | Review timeline contains the three distinct actions, no fake incidents |
| 33 | Click same review action twice on one observation | Single record, no duplicate action |
| 34 | Take a new check with same count | Old review remains visible as previous observation; reconfirmation is offered |
| 35 | Change count/reported metadata then check | Prior annotation stale; finding remains advisory |
| 36 | Filter review queue by pending/follow-up | Correct subset without modifying underlying finding state |
| 37 | Open each native settings shortcut | Native general settings, external-agent/MCP settings and Prompt Center open; nothing is edited |
| 38 | Mark a finding in project A, then switch B | B has no A review history or review label |
| 39 | Reopen A after B review | A's earlier actions still present |
| 40 | Confirm clear reviews in B | A review and B snapshots unchanged |
| 41 | Deny/fail review storage on test Host | Explicit error; no successful review status fabricated |
| 42 | Existing 0.1.0 data | Older snapshot history readable, missing new fields degrade to unknown |
| 43 | Choose two saved summaries in same scope | Real source transitions and comparable metric before/after shown |
| 44 | Missing source on second summary | Source transition visible, no fake numerical delta |
| 45 | Select timestamps in reversed order | No comparison until valid order |
| 46 | Copy a specific historical summary | That observation's timestamp and scope kind; not latest snapshot |
| 47 | Copy exact selected before/after diff | Both observed timestamps, source transition and known metric deltas match UI |
| 48 | Use old review record and new sample | JSON shows stale user annotation, runtime enforcement not verified |
| 49 | Review storage unavailable | Export reviewHistory unknown, not 'not reviewed' |
| 50 | Inspect plugin permissions and network | Same 5 permissions as 0.1.0, no new hook/trace/network, no raw data transfer |
| 51 | External config configured to shared state | Advisory review only; no claim of breach or weakened isolation, no edits |
| 52 | Runtime inventory reports package-runner or not-local | States shown distinctly; neither falsely counted as missing |
