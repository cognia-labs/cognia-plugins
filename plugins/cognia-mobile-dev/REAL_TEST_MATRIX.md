# Mobile Dev 0.6.2 · 真实设备验收矩阵

**状态：实机待测。模拟回归与类型检查不包含真实 native 编译、Host 安装或设备操作。**

## 准备样例

| ID   | 样例与环境                                                                                                             | 最低证据                                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A/B  | 同仓库两个 worktree（不同可见文字或 package/flavor）；另可加第二仓库                                                   | 路径、HEAD、分支/dirty 内容、App ID；两个 emulator serial / simulator UDID |
| AND  | 原生 Android Gradle 项目：debug/freeDebug/paidDebug、不同 appId；支持 per-ABI APK、universal、AAB dynamic/config split | 确认 JDK/SDK/AGP/Gradle Wrapper/bundletool/apkanalyzer                     |
| IOS  | Xcode 工程：SPM-only、Pods-only（有/无锁）、两者共存                                                                   | Xcode/SDK/runtime、工程 scheme/bundle ID/包管理证据                        |
| EXPO | SDK 58+ JS 工程，已有相应 Expo Go 和带唯一 scheme 的 development client                                                | 当前 CLI/MCP 不参与选设备；Metro port、运行模式、项目专属页面标签          |
| RN   | RN Debug App，已安装依赖、可连接 Metro                                                                                 | 对 HMR 测试在 UI 内展示可变文字及本地状态                                  |
| FL   | Flutter app，Dart 入口和可选 flavor                                                                                    | flutter devices --machine 对应 ID、可见 counter 状态／可编辑文字           |

所有实测均使用专门测试设备与无敏感样例，不操作真机、真实用户数据或 production app。首次手动安装 ZIP 后先保持未绑定状态；不要让其他自动控制器共享设备。由 QA 人员提供必要工具链与客户端安装。

## P0 · 生命周期、原生构建和安全边界

| 编号 | 操作                                                                                                   | 实际验收证据 / 禁止假绿                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | 导入 ZIP、启动 Cognia，中文与英文切换、缩窄/放宽侧栏；键盘选择控件                                     | 15 个原有工具及新增工具均已注册；不会因激活自动开机、运行工程或安装依赖；主题跟随 Host；UI 无横向溢出                                                          |
| 02   | 打开两个 worktree A/B，前台保留 A，绑定 B 的虚拟设备并构建 B                                           | 只有 B 的真实工作目录/产物/设备发生变化；A 不安装，不偷切当前工程                                                                                              |
| 03   | Android 绑定后重启设备/用同一 serial 替换 emulator                                                     | 原会话写操作明确拒绝，必须释放/重新选择；旧 QA 证据不能被当作新 device                                                                                         |
| 04   | Android 列出已安装 AVD，选择确实空闲的 console 端口，临时启动；查 PID/name/boot 回执；绑定并释放后停止 | 状态先为 requested/running，boot_completed 才确认就绪。外部 AVD、同名已有 AVD、占用端口一律不启动/不关闭；10 分钟到期行为如实展示                              |
| 05   | Android debug 与两个 flavors 独立安装                                                                  | 任务 = 所选 :module:assembleVariant；metadata variant 和 application ID 一致；已安装包路径与指定模拟器前台证据                                                 |
| 06   | ARM/x86 filtered APK、不同密度与 universal                                                             | 只安装唯一兼容独立 APK；错误/未知 filter、其他 variant/appId、双重候选拒绝。不能拿 config split 当完整 APK；较近但不精确密度无 universal 时宁可明确不支持      |
| 07   | AAB + bundletool（两台 emulator 同时在线）                                                             | bundleVariant→AAB package 核验→--connected-device --device-id B→唯一新 .apks→install-apks --device-id B→pm path；动态 split 安装不误装 A。签名不兼容不触发卸载 |
| 08   | iOS 发现 xcodeproj/xcworkspace、list scheme，运行同 App 不同 simulator A/B                             | fresh DerivedData、唯一 simulator .app、匹配 Info.plist bundle、只安装到 B UDID；launch 返回 PID 不等于 App 在前台，缺 readback 标记未确认                     |
| 09   | 在 Gradle/Xcode/Flutter 构建中取消；安装已派发时取消                                                   | 前一类不再发 install；后一类明确状态可能已改变，不自动复装、不谎称撤销。过长进程由 Host 停止，日志可追溯                                                       |
| 10   | 原生 App 定向重启（已有本次成功 build/run ID）                                                         | 不重新编译；Android exact package force-stop 后 exact activity，iOS exact bundle relaunch。App 数据不清理，不称为 JS Hot Reload                                |
| 11   | 故障注入：路径替换、错误 app ID、陌生服务占预览端口、预览崩溃之后 readback                             | 失败与不可确认不同；不偷偷换工作目录、命令、设备、端口；仍可进行无需预览的 native build；没有假绿                                                              |

## P0 · 依赖与开发服务器

| 编号 | 操作                                                                                   | 实际验收证据 / 禁止假绿                                                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12   | PATH 诊断，故意缺 apkanalyzer/serve-avd/bundletool                                     | 只读固定 PATH，展示找不到的命令；不自动安装依赖，不把 PATH 当完整环境健康                                                                                                              |
| 13   | SPM only、Pods only、有锁/无锁、混合；使用 SDK59 生成的 SPM 工程                       | 依据实际 project 引用/Package.resolved/Podfile 展示操作；只在确认后运行对应解析；无自动 prebuild --clean、pod update、隐式 workspace 切换                                              |
| 14   | Gradle dependency task 与 JS package manager/lockfile 冲突                             | 任务图完成不等于所有 APK 依赖已本地化；JS 仅指导安装且明确冲突，不执行 pnpm/npm install                                                                                                |
| 15   | Expo 与 RN 两份 opened worktree/Metro 端口 8081/8082                                   | CLI 必须来自用户确认的本地包，cwd 正确，PID 监听所选 loopback，/status 健康才 ready；陌生 PID 或 wildcard listener 不复用；自动停止自有不安全进程                                      |
| 16   | Android reverse 有无既有相同/不同映射，B device 启动后重启                             | 同一映射保留，不同映射拒绝，新的只发 --no-rebind 给 B，验证回读；既有映射停止 Metro 后保留；本会话创建的映射普通 Stop Metro 时移除并读回验证                                                                                             |
| 17   | Expo Go 和 custom client 分别打开；两台模拟器；明确 app ID，项目专有 label             | 只 GET /_expo/open(platform/runtime)，核对 run/worktree/PID/端口/URL/client installation，Android 包精准、iOS OS scheme 路由；前台与 marker 证明分别展示。不把客户端出现当 JS 加载成功 |
| 18   | 错 scheme、runtime、不同 URL/port/appId、缺 Expo endpoint、未安装客户端                | 没有开放其他 URL 或切换设备；无静默 POST 后端/CLI hotkey 自动选择。旧 URL 形态仅在 GET endpoint 确证时处理                                                                             |
| 19   | RN/Expo 兼容客户端真实连 Metro 后改 JS 页面文字；再修改原生模块                        | Fast Refresh 真实应用显示变化；不可从 Metro ready 推出客户端已连。原生修改重新构建。原生 relaunch 与 JS reload 区分                                                                    |
| 20   | Flutter package pub get，两个 flavor/entrypoint，指定 virtual device，machine-mode run | pub get 明确启动；run 仍 --no-pub，devices JSON 找到准确 ID；仅 app.start identity+匹配 app.started 后 running；错误设备/目录绝不当作成功                                              |
| 21   | Flutter 修改一个 widget，hot reload 保留 counter 状态；hot restart 清状态              | app.restart ID 匹配、code=0 才确认；模拟延时/失败/无回复不重放。Stop 精确 daemon app ID，若只有子进程停止，不报告 App 已退出                                                           |
| 22   | Host 10 分钟超时、插件重载/禁用、已有手动启动 Metro 与模拟器                           | 所有自有子进程被正确回收；不杀外部服务、不假称长驻；重新绑定明确要求，不绕过 Host 限制                                                                                                 |

## P1 · 观察、环境和真实 QA

| 编号 | 操作                                                                                          | 实际验收证据 / 禁止假绿                                                                                                  |
| ---- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 23   | Android/iOS 实时预览、截图、AX；无预览时 iOS native JPEG                                      | 精确 B 的画面和树、截图实际解码；A 无误点、错误或截断图像不得称成功                                                      |
| 24   | 同名重复控件、case 不同、单一 ID、控件移动/离屏/旋转、AX 读取失败                             | 精确条件零/唯一/多候选，不选第一项；fresh ref/实际旋转坐标；不读即不能算“不存在”；点击结果需另行核验                     |
| 25   | 两平台 swipe/Home/Back/文本；断网或投递不明                                                   | 一个完整 gesture 或 typed dispatch；不要拆开触点；没有自动重试/错误回退其他设备；业务验证通过页面变化                    |
| 26   | 环境旋转/位置、Android 电池/网络，iOS 清位置；App 内看实际反应                                | 回执+独立 UI/系统状态，不把 HTTP 200 当 App 响应成功；不支持的参数/平台直接拒绝                                          |
| 27   | Android 显式保存唯一新 snapshot → list                                                        | 新 tag 与目标 serial 确证；不要覆盖已有快照；空列表未确认需标识。仅当前绑定自有快照可变更，完整 guest state 含敏感数据   |
| 28   | 创建配方 v1：assert → 单次 tap → wait exact marker → 截图；通过原生 Workflow 运行后对比两设备 | 所有步骤回执、tap-only 不 passed；截图可按 exact run/step 显示与忘记；只比较同 scenario revision 的独立运行              |
| 29   | 运行前修改场景 v2、运行中取消、断言失败后只读 retry、切换相同 ID 新绑定                       | 旧 revision 审批不执行新内容；取消停止未来步骤；只读 retry 不重放 tap；epoch 改变拒绝 retry                              |
| 30   | Agent screenshot、logs、QA image、操作权限与不同会话                                          | 只能读取/修改本聊天绑定的资源；写操作和私密截图/日志按审批；不存在全局 shell/任意 URL 转发；禁止自动安装和后台跨设备广播 |

## P0 · 原生 Workflow 真实执行

| #   | 验收场景                                                                            | 必须满足                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 31  | 配方 assert → tap → wait → screenshot，经 Mobile Dev 审核 Run                       | 面板 run ID 对应 Host workflowRuns；step_started/step_completed 按 native step ID 顺序出现；实际操作正好一次，业务 marker 确认；Host 绿色但缺 live receipt 不算通过 |
| 32  | 工作树 A/B、两个设备，绑定 B 开始 native graph，切换 UI 活动会话/工程到 A           | 异步节点仍使用批准的 B/工作树；A 无输入、构建或环境变化；重新绑定 epoch/替换工程拒绝后续节点                                                                        |
| 33  | 原生编辑器导入 3 个模板；编辑静态节点，复制确切 workflow ID，在 Mobile Dev 审核运行 | 真实 workflow ID、node IDs 与 Host events；原编辑器图/撤销历史不覆盖；裸 Run、定时、历史 replay 无授权，明确拒绝                                                    |
| 34  | 审核后修改参数、pin/seed/cache、局部 startStep、动态表达式、外部节点                | 旧计划失效；缓存/pin 不当实时截图/断言，前置节点不可绕过；变化必须重新审核                                                                                          |
| 35  | tap 后模拟 ACK 丢失、Host 尝试重试或重放                                            | 设备只收到一次 tap；不误报成功或自动继续；人工核对后重新批准                                                                                                        |
| 36  | 等待节点期间由原生运行 UI 或 Mobile Dev 取消                                        | Host run、step ID 与状态对应；已发动作不撤销，后续 tap 不发，read-only retry 不重放 tap                                                                             |
| 37  | Build → Observe → Screenshot；断开设备或 Host 拒绝 canvas:run                       | 构建未完成不得继续；无可信 admission/run ID、权限拒绝、设备替换明确报错；无 native workflow 不降级本地运行                                                          |
| 38  | 两会话分别运行原生 QA，请求确切 node 图片/AX                                        | Host 记录安全回执；私密证据按会话/本次 run 隔离，图片真实解码，业务 pass 必须有断言                                                                                 |

记录真实 Host run ID / workflow ID、逐节点事件、实际调用与设备业务观察。模板可见及节点注册不代表实际执行；裸编辑器直接运行、跨进程恢复及定时任务明确不支持。

## P0 · 原生安装与所选依赖

| #   | 验收场景                                                                                                         | 必须满足                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 39  | 原生 Marketplace / Load Unpacked (或 GitHub) 安装，配置向导选择 Android + Preview；机器没有 Xcode、Flutter、Pods | 原生 configSchema 表单出现，不要求另一平台/无关框架；安装只保存选择，不启动或下载任何外部工具。当前 Host 无条件二进制门槛明确为空                           |
| 40  | ZIP 导入、启用；插件设置中未保存的 Android+iOS / feature 候选轮流点原生「测试」                                  | ZIP 路由不得冒充已通过 pre-install；真实 Settings configTest 调用所选候选，不保存，明确返回 pass/fail。拒绝权限和探测异常为未核验而非成功                   |
| 41  | 首次打开 Mobile Dev，所选系统无 serve-avd，而另一平台缺所有工具；查看缺项并打开官方说明，手动补齐再复查          | 初次仅选中平台 PATH，所需/可选清楚，固定官方 URL 由 ctx.ui.openExternalUrl 打开；不自动安装/启动。明确验收系统未装 PATH 程序与权限错误                      |
| 42  | macOS Xcode 命令行工具 stub 可见但 simctl 不可用；Android adb 可见但版本调用异常                                 | 显式复查不能仅凭 PATH 通过；未安装 full Xcode 时不自动触发 xcrun 安装提示；SDK probe 结果区分 PATH、simctl/adb version、真实 Simulator runtime/AVD/项目依赖 |
| 43  | RN/Expo、Flutter、原生 iOS SPM 无 pod、原生 Android APK 无 bundletool/APK-AAB 各自选择                           | 只需所选适用工具；按具体 worktree 与框架证据再准备依赖；不下载全局工具链、不自动 prebuild、无泛化包管理器命令                                               |

## P0 · 插件内生命周期、归档、项目准备

| #   | 验收场景                                                                                         | 必须满足                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 44  | Android 启动本会话 Metro 创建 reverse；A 已有同端口用户映射，B 自有映射；选 B 并 Cleanup         | 只移除已确认创建的 B 映射，--list 确认消失；A 不变，先停止依赖进程、再 release workspaces；不使用 remove-all / PID 模糊匹配                                               |
| 45  | 模拟 Metro/preview/Flutter stop、workspace release 或 reverse remove ACK 丢失、设备 boot ID 变化 | 返回分步骤未核验，不声称清理成功；保留可恢复资源所有权、禁止新操作；未确认写不自动重试，读回缺失后才可安全继续                                                            |
| 46  | 完成 QA 并明确保存本地报告/截图，重载插件后再查看、导出 metadata 或 opt-in 全量图片              | 同聊天 run/step/revision 真实一致；另一聊天不可读取；重复归档拒绝；Native Artifact ID 与聊天匹配，图片只按明确导出选择；删除仅本机归档，错误不假绿                        |
| 47  | 单独 Expo/RN checkout 审核选定平台 prebuild / 锁定安装；另工作树及已变更 package/lock、monorepo  | Expo 仅选定平台、--no-install、不 --clean；冻结安装只按证据执行；工作树、CLI、lock/version 任一变化或共享根不明均不 dispatch；取消提示部分文件，代码退出不等于 App 已构建 |
| 48  | 明确保存 Android snapshot 后选择自有 tag 删除，再创建并恢复；另有外部同名/前缀快照               | 仅新鲜核验的同 binding epoch 快照可变更；删除读回，恢复后无论成功/未知回执旧 binding 与 UI/QA/工程状态不可继续使用，重新绑定；外部快照保留                                |
| 49  | 清理 owned Android AVD 与外部模拟器、插件重载、私密报告                                          | 默认释放不停止非自有 Simulator；额外停止动作只用于本聊天 process handle。未授权不执行录制、无跨会话导出、无后台自动保存。旧授权不得在重载后继续使用。                     |

| 50 | 只读 iOS runtime inventory / Android AVD 列表；在指定 Android emulator 发送 Enter 与方向键 | 不启动设备；仅允许固定键并绑定 exact serial，回执不当作 App 成功；iOS 不伪造键支持 |

## 当前明确不测试的能力

真实视频录制/可分发录像产物、外部/不属于当前绑定的 snapshot restore/delete、长期 Host-owned daemon/远端工作机、物理设备、Expo 自动 prebuild/安装客户端和任意 bundle 调试广播。当前实现仅在本机 Desktop scoped plugin 合同内运行，未修改 Host 或依赖它尚未交付的新接口。无对应实现不要列为“通过”。

## 记录模板

对每项记录：日期、Cognia Host build/commit、插件版本、SDK/CLI 版本、工作树/设备身份（允许脱敏）、实际命令回执、前台或 marker 证据、预期/实际、结果（pass / fail / blocked / not run）、复现条件。若只看到 process ready/命令退出 0，不等于业务操作通过。优先跑 P0 的跨设备隔离、两平台构建、取消及服务归属，再组织 P1。

## 0.6.2 附加验收（未运行实机）

| # | 场景 | 必须满足 |
|---|---|---|
| 51 | 已知 owned Android preview、AVD、Metro、Flutter，模拟 Host 读取或释放失败 | 不能把故障视为已停。保留 exact handle，其他会话不能复用冲突资源；待本会话明确 Stop 后确认，才能释放相关工作区。不能停止外部进程。 |
| 52 | B 会话归档 QA，前台切 A，分别测试取消发生在归档发布与 Artifact 落库前后 | 发布前取消不得留下正式归档；已经发布须保留读回回执。导出只携带 B 会话和 namespaced kind；检查实际 Artifact projectId，不把 B 聊天或选定 worktree 当作项目归属证明。若 Host 仅支持前台归属或旧会话归属不明，记录 blocked，不算通过。 |
| 53 | Android preview / 两平台 Metro 的 PATH 上缺 lsof | 原生 Settings Test 必须指出监听归属工具缺失；不得允许插件自行安装。外部 iOS preview 不额外要求该工具。 |
| 54 | QA 截图字节只有 PNG/JPEG 头或尾部损坏，或保存时取消 | 不展示成功截图证据、不发布损坏归档；删除仅本次归档的临时文件。完整签名与结束标志不是像素级解码认证。 |
