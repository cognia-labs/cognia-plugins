# Contribution Radar · Host 与插件 API 跟进

2026-12-30，核对 Host `bb4469d817`、Radar `0.1.1` 和本地 SDK `0.4.0`。本文路径相对 `cognia-next`，插件路径以 `cognia-plugins/` 标出。桌面与隔离测试分别记在[验收矩阵](ACCEPTANCE.md)。

## GitHub 实际登录前需处理

2026-12-30 复核桌面验收工作树 `bb4469d817` 与共享 Host `a0756a2afb`、`c9f035f8ba` 的本地修改。实际连接表单、账号表、健康检查与 H2 投影接入测试数据库、内存凭据存储和模拟 GitHub 响应。两个工作区均复现。未用真实令牌测试，未对日常账号执行任何变更。

| 编号 | 已观察结果 | 给维护者的验收条件 |
| --- | --- | --- |
| G1 · 登录失败和清理 | `components/integrations/integrations-hub.tsx` 的 `addAccount` 先调用 `lib/integrations/github-auth.ts` 持久化新会话，再创建启用的账号，最后检查健康状态。首次返回 401 后，仍有 1 份凭据、1 个启用账号，密钥输入未清除。同名再次提交使凭据增至 2 份，累计仅 1 次请求。调用 `deleteIntegrationAccount` 后剩 0 个账号和 1 份凭据。 | 在 Host 验证通过后再开放账号。失败、超时、取消、重复标签及崩溃恢复时无新增可用账号、无孤立凭据、不碰旧账号。清理失败要可追踪和重试，失败后清空密钥字段。 |
| G2 · 身份绑定 | PAT 的 `remoteAccountId` 来自用户填写的标签，成功返回的 GitHub 数字 ID 和登录名未成为远端身份。`lib/db/integrations.ts` 按此值去重，H2 也用它生成修订。两次验证返回相同数字 ID 及登录名，填写两个标签后数据库出现 2 个不同的健康账号。删除已绑定账号后，H2 槽变为不可用，没有自动切换到剩下的账号。 | 用站点和经验证的用户 ID 或 App 安装 ID 绑定。标签只用于显示。同名不同人、同人不同标签、重授权换号和不同站点均不串号。旧账号需重新验证。 |
| G3 · 可用性和重试 | `lib/bot/installation-access.ts` 和 `lib/integrations/github-read-credential.ts` 会选入启用且健康状态为 degraded 的账号。给测试安装预置 401 对应账号后，槽仍为可用。对另一个仓库，自然人本机操作可选中该账号，后台上下文未选中。 | 区分认证失败、临时断网、权限不足、限流及未验证。认证失效后 H2 立即通知并阻止请求，通用读取路径也不再选择。按账号协调健康检查、手动读取及轮询的冷却期，尊重 [GitHub 的重试要求](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately)。 |
| G4 · 认证方式 | `lib/integrations/providers.ts` 给旧式会话的 `IntegrationProviderContext` 缺少可信的认证类型。当前健康检查先试 `/installation`，再按响应回退到 `/user`。Bot 侧已有 App 身份分支，健康检查没有这项能力。 | Host 提供已核实的类型、站点和身份，或直接提供身份验证结果。PAT 仅查一次[已认证用户](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)。App 由 Host 核对安装，不靠错误切换身份。 |
| G5 · App 最小授权 | `lib/integrations/github-auth.ts` 在换取安装令牌时未限定仓库或权限。测试对同一安装的两次解析只换票一次，未发送限制参数。根据 [GitHub 说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)，令牌默认继承该安装的授权范围。 | 按仓库和用途约束换票与缓存，或采用独立的只读安装。提交凭据前明确站点。不要让单仓只读 Bot 使用共享生产 App 的私钥。 |

**插件侧已修复，尚未发布或更新 Host 的固定版本。** `cognia-plugins/plugins/github-delivery` 不再给 PAT 身份检查统一要求经典 `repo`，未返回的范围保持未知。无有效数字 ID 或登录名的响应不能通过。健康检查和仓库发现遇到明确限流的 403 时停止回退，模拟等待 60 秒时请求从两次降至一次。Radar 收到访问拒绝后暂停轮询，手动核实成功再恢复。桌面仍使用 GitHub Delivery 3.0.1。插件不能清理 Host 凭据或改变 H2 判定。

**恢复真实验收前**，先核对 G1–G4 在桌面修复并集成更新后的插件。使用 GitHub App 还要核对 G5。不要通过反复提交或扩大权限解决登录失败。GitHub 对短时间内反复无效认证可能[暂时拒绝有效的 REST 认证](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api#failed-login-limit)。

**其他登录方式的边界。** `lib/integrations/github-device-flow.ts` 和 `lib/integrations/github-auth.ts` 的 `github-oauth` 支持按数字身份保存，但当前 GitHub 集成未提供这个选项。`lib/integrations/github-account-setup.ts` 是 Headless 专用路径，先核对预期 login，仍声明 `repo` 且按 login 保存。它不会修正桌面绑定。`gh` 的登录也不等于 Bots 凭据槽。

## 其他维护事项

| 编号 | 现象与影响 | 处理与验收 |
| --- | --- | --- |
| SDK | 已发布的 kit 仍为 `0.3.0`，`cognia-plugins/authoring-kit.lock.json` 指向 `ecdf9b7b00`。该版本没有 H2 声明。 | 维护者正式发布包含 H1、H2 的 kit，按仓库工作流更新不可变引用、依赖与锁文件。用干净安装重复类型检查、构建、测试和 producer 检查。本文的本地 kit 没有发布。 |
| 安装 | 真实桌面沙箱里，`cognia plugin install` 对裸 ZIP 返回成功且没有警告，重载后管理器提示 `Signature required but not found`。包已落盘，插件仍不可用。使用本机 URL 配套签名、核对指纹后，真实安装和重启验签通过。 | CLI 提示签名要求并返回可操作的加载状态，或让本机 ZIP 安装链传入配对的签名和公钥。验证无签名时明确拒绝、签名不符时保留原安装、签名有效时重载可用。不要降低签名策略。 |
| 启用提示 | URL 验签及作者指纹确认后，本地前端代码仍需单独信任。未授予时界面只报 `Failed to enable plugin: manual`，详细原因在控制台。 | 在界面指向该插件的 `Permissions` 与前端信任选项，保留独立信任决定。重新安装后不能默认授予。 |
| 依赖与冷启动 | GitHub Delivery 为 `On demand` 时，手动启用 Radar 在当次可用。重启后管理页显示 Radar `Enabled`，详情 `Installed`，无侧栏入口。单独启用 GitHub Delivery 后再重启，依次记录两次 `enabled (startup)`，恢复一个入口。 | `lib/plugin/core/manager.ts` 的 `MANUAL_ENABLE_ONLY_BUILTINS` 和 `isAutomaticActivationBlocked` 要求显式启用该依赖。保留此条件，在管理页明确显示缺少的启用操作，区分用户意图和实际运行。 |
| 桌面启动 | 干净基线下 native agent bridge 的输入与 `sidecar/native-agents/pins.json` 不一致，涉及 Codebuff、Crush 和 staging 脚本。随后 CLI 构建报 `build-cli: undeclared runtime dependencies: enhanced-resolve, get-tsconfig`。 | 复核桥接输入后更新官方 pin。核对 `cli/package.json` 的运行时依赖及锁文件。隔离验收工作树内重建了 pin，并临时使用 `enhanced-resolve@5.26.1` 和 `get-tsconfig@4.14.3`。共享 Host 没有纳入这两组改动。 |
| Host 类型检查 | 在共享树 `a0756a2afb` 的本轮检查中， `pnpm typecheck` 在 `plugins/cognia-backend-refactor/src/workflow/template.test.ts` 和 `plugins/workflow-ai/src/tools/node-kind-tools.test.ts` 分别报 6、3 项，涉及工作流模板入口、参数和 `typeVersion`。 | 核对 Host 与所固定插件版本的工作流契约。不要直接改 Host 的插件镜像。连接页及其测试的独立类型检查已通过。 |
| Headless 测试 | `lib/integrations/github-account-setup.test.ts` 模拟平台时仅导出 `isHeadlessHost`，`lib/tauri/transport-instance.ts` 初始化报 `_detect.isTauri is not a function`。 | 隔离副本保留原模块导出，只替换 `isHeadlessHost` 后 22 项通过。请在 Host 中修正测试替身并原样复测。这不影响桌面 G1–G5 的复现。 |

安装路径见 `crates/cognia-cli/src/commands/install.rs`、`src-tauri/src/cli_bridge/handlers/plugin_install.rs`、`components/plugins/dialogs/install-wasm-plugin-button.tsx`。本地 bundle 底层支持 `signatureBase64` 与 `expectedPublicKeyBase64`，文件选择界面仅传路径和摘要。签名回执由 `crates/cognia-plugin-runtime/src/wasm/installer.rs` 写入，经 `lib/plugin/security/signature.ts` 与 `lib/plugin/core/manager.ts` 校验。签名 URL 安装另有预览和指纹确认。

## H1 · Host 已实现逐次写入确认

Host 提交 `5c82389f03` 提供 `lib/plugin/api/issues-api.ts` 与 `lib/plugin/api/issue-write-consent.ts`。没有运行身份的前台创建由 Host 展示确切目标与内容，确认后再核对 `issue:write`。个人数据边界仍生效。插件继续调用公开的 `ctx.issues.create`，无需传入自称本人操作的参数。

早期版本的 Radar 弹窗会遮住 Host 的审批，导致它被标记为 `aria-hidden` 且无法获得焦点。修复后写入等待期间只保留 Host 审批。隔离 Host 实测两次弹窗均获焦，首次拒绝为 0 条，第二次单次同意为 1 条，按 ID 回读并关联。无会话授权。结果未知时只允许人工核实。对应 AC17。

## H2 · Host 已实现空闲绑定通知

Host 提交 `b45b44520c` 提供 `ctx.bots.listInstallations()` 和 `ctx.bots.onInstallationsChange()`。见 `lib/plugin/api/bots-api.ts`、`lib/bot/installation-access.ts` 和 `packages/plugin-contract/src/types/bot/api.ts`。使用既有 `agent:control`。凭据槽返回可用性与不透明修订，插件不保存用户凭据。

Radar 在激活时订阅、展示前和执行目标操作前复核，并在扫描结束前比对绑定。隔离 Host 修改空闲账号的远端身份后，原候选与审阅框消失，提案保留，没有发起新请求。停用、卸载、暂停、旧版快照和迟到响应另有回归测试。旧 Host 缺少接口时提示升级，阻止展示旧证据或继续读取。对应 AC07。

## H3 · 后续优化 · 跨设备导入幂等性

**此项超出 AC17–AC18 的本机范围。** Radar 已在本机用共享数据库的唯一意图、跨窗口锁和人工恢复防重。`lib/plugin/api/issues-api.ts` 的普通 `create` 接口没有按来源与导入编号原子查建的契约。跨设备同时操作或手工删除来源线索时，插件不能单独证明远端没有创建。

建议支持按用户、工作区、Issue 项目、稳定来源和导入编号查建或查询结果，并对创建、复用、拒绝与结果未知分别返回状态。保留用户编辑过的本地内容。首轮内测可继续使用人工核实，无需等待此项。

## 无需为 M1–M2 扩权的操作

通过 Bots 页面进入指定安装并手动扫描，按项目 key 解析空容器，按工作区与容器 ID 查重，读取活跃运行提示，按用户逐次选择调用 Host 模型，这些路径都已有可用接口。M3 回执、M4 启动授权、同仓发布、跨 fork 和 CI / Review 仍属于后续里程碑。
