# Contribution Radar · 贡献雷达

桌面端 GitHub 候选看板。一个只读 Bot 实例订阅一个 github.com 仓库。你可以按项目作决定，确认提案，再手动复用或创建本地 Issue。插件界面支持中文和英文。

**内测范围为 M1、M2。** 可以独立于 Agentic Delivery 使用。插件不会替你认领、评论、同步、启动开发任务、推送代码或创建 PR。需要 Host 支持[逐次写入确认和空闲绑定通知](HOST-GAPS.md)。实际验证结果见 [验收矩阵](ACCEPTANCE.md)。

> **本轮暂缓真实登录。** 无账号回归使用隔离数据库和模拟 GitHub 响应。首次连接限流和同账号多凭据下的仓库访问状态仍待 Host 复核。早期桌面版本的记录见[账号接入问题 G1–G5](HOST-GAPS.md)。

## 可在无账号环境核对的安装步骤

1. 在支持 H1、H2 的 Cognia 桌面端打开插件管理。先显式启用 `github-delivery >=3.0.0`。若一直显示「按需」，Radar 可能在下次启动时缺少侧栏入口。
2. 使用 `Install → From bundle URL` 安装与发布者签名配套的 `cognia-contribution-radar-0.1.2.zip`。从可信渠道核对公钥指纹。签名只验证来源和内容，前端代码可直接访问应用数据。仅在信任该代码时到 `Permissions` 授予前端信任，再启用插件。沙箱测试签名不能用于生产。
3. 打开侧栏的「贡献雷达」，选择「打开 Bots」，安装 Contribution Radar Bot。未绑定账号时应看到待配置，运行按钮禁用，轮询关闭。

## 登录问题解决后的首次导入

1. **确认 [G1–G4](HOST-GAPS.md) 已修复并复测。** 采用 App 还需通过 G5。到 Integrations 为 GitHub 添加专用的最小读取权限测试账号。只在核实目标站点后的 Host 认证界面填写凭据。
2. 在 Bots 打开已安装的实例。为 `github` 槽绑定一个有读取权限的账号，在 `repository` 填写 `owner/repo`。在 Bots 里启用实例并运行「刷新候选并核对提案」。默认手动刷新，可以在 Bots 中选择每 15 分钟轮询。
3. 返回看板核对实例、读取账号和仓库。点「连接项目」，选择工作区与已挂载代码根，输入已有 Issue 项目的 key。该项目可以是空的。点「核对目标」并确认项目和仓库后保存。预期发布身份仅作记录，后续发布需另行核验。展开刷新状态可查看实例 ID、仓库 ID 与请求统计。展开项目行可核对目标或断开连接。
4. 按状态、标签、编号或标题筛选。审阅原文、指派、竞争 PR、评论线索、排序依据和贡献规范。忽略与恢复只影响当前项目。其他可见项目已有活跃运行时会收到提示。
5. 编辑修复目标、范围、非目标、验收条件和验证方法。可先「保存草稿」。推荐且证据新鲜时，点「确认修订」。规则和模板无需模型。只有点击「使用模型起草」并确认「仅发送本次」才经 Host 数据检查请求模型，内容限标题、最多 8,000 字符的事项原文和五项草稿。
6. **在确认修订后再到 Bots 刷新一次**，回到同一提案，点击「检查本地 Issue」。任何精确匹配都需要你选中后确认关联，保留原文。没有匹配时才提供「创建本地 Issue」。Radar 会暂时收起审阅框。请在 Host 弹出的单次确认里核对插件、目标项目、标题、来源和正文。拒绝后不会自动重试。同意后按返回 ID 回读目标和来源。关联成功后可以打开原生 Issue 页面。
7. 如果上游范围、关键规范、目标根或预期身份变化，请对照旧快照、最新来源和当前本地内容，再确认新修订。已关联的本地内容保持原样。

## 如何判断结果

| 界面结果 | 后续动作 |
| --- | --- |
| 轮询已暂停 | 核实账号和仓库绑定。手动刷新成功后恢复自动读取。遇到限流时按提示等待。 |
| 推荐 | 仅表示在本次取证范围内没有发现冲突，仍需本人审阅。 |
| 待核实 | 检查认领留言、含糊引用、自己的 PR、取证覆盖或失败原因。旧数据可用于编辑草稿，不能据此导入。 |
| 退出推荐 | Issue 已关闭、已由他人接手或已有他人的活跃解决 PR。状态恢复后重新取证并确认。 |
| Host 拒绝写入 | 明确拒绝时未创建，保留修订。核对 `issue:write` 与 Host 用户操作授权。不会自动重试。 |
| 导入待核实 | 查看导入编号，核对工作区、项目与来源，再选中匹配记录关联。仅在核实其他窗口也未创建后，输入原编号确认未创建，重新查重并自行决定是否创建。 |
| 本地记录不可见 | 核对项目和当前权限。保留关联记录，不据此重建。 |

## 读取边界与数据

Bot 的执行策略为 `plan` 和 `suggest`。Host 会在调用处理函数前拦截 `observe`，包括手动刷新。默认关闭轮询，手动和定时读取共享并发上限 1。更新执行策略不会增加 GitHub 写权限或替代本地 Issue 导入确认。

- 只使用当前 Bot 运行的 GitHub 绑定发起 GET，路径限 `/user` 和配置的仓库。不会把凭据或可复用的 Bot 运行授权写入数据库。账号、仓库或项目范围校验失败时停止推进。
- 每轮重新枚举开放 Issue 和 PR，分页各最多 50 页，每页 100 条。排除 PR 条目。上次见过、本次未列出的 Issue 逐项查证。每条开放 Issue 的评论和时间线分别最多 20 页。读取受限、超出上限或证据不完整时，不能凭缺席判断关闭或无人接手。
- 展开刷新状态，在「最近一次取证范围」中查看分页、请求次数、304 次数和耗时。同一读取身份下，完整贡献规范和不足 100 条的完整单页评论支持 ETag 条件请求。收到 304 后复用对应规范或认领判断。每轮仍核实身份、仓库、Issue、PR 和时间线。不会储存完整评论正文。
- 按顺序查询 `.github/CONTRIBUTING.md`、`CONTRIBUTING.md`、`docs/CONTRIBUTING.md`。保留首次命中的前 16 KiB，截断时提示核实。没有这些文件时请人工确认仓库要求。
- 来源以 GitHub 实例、仓库 ID 和 Issue ID 识别。按安装保存读取快照。项目绑定、本地决定、修订与导入记录在插件自己的 Dexie 数据库中保存。断开项目保留决定与历史。撤权被发现后清除实时快照，旧账号的修订不会展示给新账号。
- 最新完整读取的有效期为 15 分钟，从取证开始计时。即使关闭轮询，也会监听本机安装和凭据槽的变化。发现账号换绑、失权或实例停用后隐藏旧证据并结束对应读取。若 Host 未将无效账号标为不可用，空闲时不能保证及时发现，见 [G3](HOST-GAPS.md)。仅暂停调度不撤销已核实的访问权。旧版快照缺少绑定修订时也要重新刷新。缺少 `listInstallations` 或 `onInstallationsChange` 的 Host 会显示升级提示。去重覆盖本机共享数据库，跨设备仍需 Host 协调。

## 权限

| 权限 | 使用位置 |
| --- | --- |
| `extension:ui` | 原生面板、项目对话框、Bots 与 Issue 跳转 |
| `agent:control`、`integrations:execute` | 核对本插件的安装与绑定修订、监听变化、记录监控结果，在当前 Bot 运行内发起只读请求 |
| `project:read`、`issue:read` | 目标核对、查重、本地回读、可见项目的活跃运行提示 |
| `issue:write` | 对 Host 展示并获本人批准的本次内容创建普通本地 Issue |
| `ai:chat` | 用户逐次同意的可选草拟，拒绝或失败可继续手动编辑 |

## Build and verify

Run from the `cognia-plugins` repository root with the pinned authoring kit installed.

```sh
pnpm typecheck
pnpm test --runInBand plugins/cognia-contribution-radar
pnpm build cognia-contribution-radar github-delivery
pnpm test:host ../cognia-next --radar
```

The focused Host check builds both plugins in a temporary directory. It needs a Cognia checkout with test dependencies installed. It uses synthetic GitHub responses and an isolated database. To check specific archives, verify the signatures first, unpack each plugin into its own directory named after its ID, then pass the parent directory after `--radar`. The tests verify an unbound Bot, a duplicate manual press and a 15-minute alarm using the Host scheduler and delivery queue.

The pilot was also built with a local SDK 0.4.0 kit. The repository pin stays on the published kit. The running Host must expose both installation access APIs and the per-write consent prompt. Use `packages-out/cognia-contribution-radar-0.1.2.zip` with a verified signer where required. The pilot is unlisted in the marketplace. The browser, mobile and headless runtimes are disabled.
