# Cognia Mobile Dev · 0.6.0

本机桌面会话中的移动应用开发插件。绑定明确的虚拟设备和已打开的工程目录，再执行开发、预览、调试和测试。**安装/打开面板不会自动启动设备、安装工具链、修改工程、下载依赖或执行代码。**

```text
   用户确认 exact worktree / package + virtual device
                   │
    ┌──────────────┼──────────────────────┐
    │              │                      │
 Native build   Metro / Expo          Flutter daemon
 Xcode/Gradle   local CLI             pub get / run
 APK/AAB/.app   explicit client link   reload / restart
    │              │                      │
    └────────────────┬────────────────────┘
          已绑定设备 · 独立前台/页面核验
          preview / screenshot / AX / app logs
          environment / scenarios / reports
```

真实设备验收详见 **[REAL_TEST_MATRIX.md](REAL_TEST_MATRIX.md)**。本版本通过本地插件测试与打包；未对真实模拟器安装或运行用户应用，不能把模拟 Host 回归视为实机已通过。

## 1. 安装与准备

在 Cognia Desktop 的插件安装入口导入 `dist/cognia-mobile-dev-0.6.0.zip`，启用并按需授予清单中的扩展、本地进程、工程只读和环回网络权限。打开所需 worktree 与聊天会话，选择 **移动设备 / Mobile devices**。

| 场景    | 所需本机工具                                                                                                                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| iOS     | Xcode/Simulator runtime、xcrun、xcodebuild、plutil、PlistBuddy；预览与语义操作需要 serve-sim                                      |
| Android | SDK platform-tools (adb)、emulator、项目 JDK/SDK；APK 核验需要 apkanalyzer；AAB 安装另需 bundletool；预览/AX/环境测试需 serve-avd |
| RN/Expo | 所选 JS 应用包已经安装的 node_modules/.bin/react-native 或 expo、Node、兼容 Debug/Expo 客户端                                     |
| Flutter | Flutter SDK（Host PATH 可见）、所需 Android/iOS 原生工具链                                                                        |
| 其他    | CocoaPods 工程需要 pod；受管预览/Metro 归属检查需 lsof；路径核验需 realpath/stat/find/which 等基础命令                            |

先在工具链诊断区检查 Host PATH，注意 **PATH 存在不代表 SDK/runtime/许可/版本均已就绪**。不会自动安装或升级工具链。

## 2. 设备和工作目录

- 只支持本地 iOS Simulator/Android Emulator，排除真机。选择准确 UDID/serial。iOS 列表可按明确 UDID 请求 boot。
- Android 已启动 AVD 可直接绑定；临时启动支持列出 AVD、指定偶数 console 端口、检查已使用 serial/同名 AVD/端口、启动自有进程，并核验 PID console、AVD name、sys.boot_completed。临时启动不会保存 Quick Boot snapshot，但应用数据仍可能变化。
- 本机 Host 当前对受管进程最长 **10 分钟**，包括构建、Flutter、Metro、Android 临时模拟器及 Android 预览。不使用脱管进程绕过；长时间开发请手动启动模拟器/服务。插件只停止自己持有的子进程。
- 绑定后项目不会因桌面切换活动工程而改变。多个 worktree/仓库必须分别确认。Android 新 boot ID / serial 复用、目录替换会被拒绝。会话内 epoch 用于 QA 版本与绑定钉住。插件内存绑定不是跨程序系统锁，重载后须重新确认。

## 3. Native 构建、依赖与交付

在构建区明确填写 opened worktree 绝对路径、原生子目录、目标与应用 ID。

**iOS：** 可发现本地项目/workspace，再以 `xcodebuild -list -json` 查询真实 scheme。Debug + 指定 simulator UDID，新的 DerivedData，确认唯一 simulator .app 与 Info.plist 的 bundle ID，再 install/launch。明确选择已有 project 或 workspace；不会自动生成、切换或清理 native 工程。

**Android：** Gradle Wrapper 的 tasks --all 提供候选 module/variant，配置可能执行可信工程代码。选准确 module（如 :app）、variant（debug/freeDebug/paidDebug…）、实际 application ID 和可选模块目录。`assemble<Variant>` 后只采纳匹配 variant+appId 的 AGP output metadata。若有唯一不带 filter 的完整 APK（包括 universal）优先；独立 ABI/密度 APK 依据目标 emulator 的 abiList 和**准确**密度挑选唯一兼容 APK，拒绝未知 filter/模糊匹配/非独立 config split，绝不把多个独立 APK 混装。AAB 路径使用 `bundle<Variant>`、核对 AAB manifest package、由 bundletool --connected-device --device-id 生成新 APK set 并定向安装，读取包安装回执。bundletool 未指定自定义签名时用其本地测试签名策略，可能与设备已有签名不兼容；插件不会卸载已有 App 或导入密钥。

**依赖准备：**

- SPM：依据 .pbxproj 的 Swift package references 或有效 Package.resolved；明确选择 `xcodebuild -resolvePackageDependencies`。Workspace 内无法可靠解析引用时不会猜。
- CocoaPods：检查 bound native directory 的 Podfile / Podfile.lock；有锁使用 pod install --deployment，缺锁才提供显式 pod install。Pods 工程准备后可能需要重新确认生成的 .xcworkspace；不隐式切换。
- 支持两种证据同时存在的工程；不根据 Expo SDK 版本武断执行 Pods，不自动 prebuild --clean、不执行 pod update。
- Gradle dependencies 是依赖图任务，不宣称已编译或缓存全部构建产物。JS package manager/lockfile 只提供合适的安装建议；自动装 npm/pnpm 等依赖未开启。Flutter pub get 单独确认。

构建进度用真实阶段和日志，取消停止剩余步骤、不逆转已经派发的写入。App 启动回执与前台确认分离；可显式重启上次构建的原生 App（不重编译、不清除应用数据、不是 JS Hot Reload）。保留本次完整构建/准备输出；Agent 分页读取，日志仍可能包含敏感内容。

## 4. Metro / Expo / React Native

选本机实际 JS 应用包，不以全局 UI 工作目录代替。读取 package.json 检测框架；只调用项目本地已安装 CLI（不使用会下载二进制的 npx/dlx）。Metro 固定 loopback 8081–8084，只有自有 PID 的实际监听与 /status 健康相符才 ready。若 CLI 实际开放非环回监听或不能确认自有端口，停止其自有进程。

Android reverse 映射按绑定 serial/boot ID 创建，`--no-rebind` 不覆盖其他映射。映射服务停止后仍保留，若不再需要请手动移除该端口；iOS 通常用 loopback。

**Expo：** SDK 58+ 的 GET /_expo/open 以明确 platform/runtime 查询 deep link，严格验证 run/worktree、进程归属、loopback port、客户端 runtime 和已安装 package/bundle。Expo Go 或用户确认的 development-build：Android 使用明确 -p 包；iOS 核查已安装 App 与 scheme 后由 OS 解析，存在 scheme 冲突可能。绝不调用不带设备标识的 POST /_expo/open 或 CLI 按键。前台客户端符合仅证明客户端在前台；进一步填项目特有准确页面标签，核对前台+唯一 marker；这不是 bundle 内部 instrumentation。旧的链接格式可识别，但服务必须提供 GET endpoint。如果 SDK/CLI 没有该 API 或 link 不是当前 loopback 根端口，会明确拒绝自动打开。

**RN：** 支持 Metro、定向 reverse、Native Build/Run、定向 App 重启。Fast Refresh 由已连接的兼容客户端实现；不广播影响其他客户端的 reload，也不声称确认 HMR 成功。Native 代码、插件或依赖改变后仍需重新构建。

## 5. Flutter

- 确认打开的 Flutter app package（解析真实 pubspec.yaml 中 Flutter SDK dependency）、相对 Dart entrypoint 和可选 exact flavor。
- 明确点击 pub get 才准备依赖；run 使用 --no-pub，不自动下载 Dart 包。Native 构建由 Flutter 工具链执行，可能按项目需要解析其原生依赖。
- flutter devices --machine 确认绑定设备的实际 Flutter ID，`flutter run --machine --no-pub --debug -d ID --target ENTRY [--flavor ...]`。只在 daemon 宣告 exact device/project/debug run 和匹配 app.started 后显示 running。
- 热重载/重启通过 app.restart（fullRestart false/true），只认匹配 JSON request ID 的 code==0 回执。不重放未知投递；迟到回执可解除等待，否则明确停止。app.stop 的确认与终止自有进程区分；未确认时不能保证设备 App 已退出。VM service URI 不输出到 Agent 日志。

## 6. 设备操作、语义测试和场景

- 预览使用本机 3200/3201：Android 可显式启动自有 serve-avd（loopback/PID 健康核验），iOS 的 serve-sim 请手动启动且不得开启 --allow-exec/tunnel。插件内嵌预览仍须核对目标设备。
- 直接截图、UI 树、规范化 tap/type/swipe、Home/Back、按准确大小写的 label/full resource ID 查找、唯一匹配点击、等待出现/消失/唯一。iOS fresh AX ref；Android 原始树 + display rotation 和完全可见 bounds 坐标。读失败不是消失，点击派发不是业务完成。
- 环境：两平台方向/位置，iOS 清除模拟位置；Android 网络 speed/delay、电池/电源与 reset battery。固定支持集，不开放任意 simulator shell。
- Android save snapshot 以唯一 tag 保存完整本地 guest；可读取列表（空列表可能未确认），0.6.0 仅允许由当前绑定创建并重新核验的快照 restore/delete；恢复使旧绑定、工程与 QA 证据失效，必须重新绑定。保存可能含私密 App 数据，需明确审批。
- QA 场景：在同一会话保存版本化配方，由精确 assert/wait、单次唯一 tap、截图组成。由 Cognia 原生 Workflow 调度每个步骤，运行指定 revision，构建/Flutter 启动/其他设备操作不能与场景任意交叉。点击而无后续通过断言不能标记 passed。取消不撤销写入；重试只允许剩余只读步骤，绝不重放 tap；同一 scenario revision 分别在不同设备运行后可对比报告。图片和报告留在该会话内存，可按确切 run/step 请求图片或忘记。配方可通过 SDK storage 持久化。Agent 工具读取截图/日志/QA 证据以及设备写操作需审批。
- 不提供自动视频录制与发布、全盘快照恢复、真实物理设备、远程 Host、跨设备自动脚本广播等未建立可靠归属/回执的能力。

## 7. 公共 UI 与验证

UI 继续使用 pinned @cognia/plugin-ui 0.2.0：Button、Card、Input/Label/Select、Collapsible、Badge、Alert、ScrollArea、PluginImage、Separator。中文/English 字典同键。宿主私有组件未导入，未内置另一份 React。

开发出口（在 cognia-plugins 仓库根目录）：

```sh
./node_modules/.bin/jest --runInBand --no-cache plugins/cognia-mobile-dev/src
./node_modules/.bin/tsc6 -p tsconfig.json --noEmit --pretty false
node --input-type=module -e 'import {buildAll} from "./scripts/build.mjs"; console.log(await buildAll({requested:["cognia-mobile-dev"],outDir:"plugins/cognia-mobile-dev/dist"}))'
```

参考原始协议：[serve-sim endpoints](https://github.com/EvanBacon/serve-sim/blob/main/skills/serve-sim/references/endpoints.md)、[serve-avd AX](https://github.com/hsandhu/serve-avd/blob/main/src/ax.ts)、[serve-avd actions](https://github.com/hsandhu/serve-avd/blob/main/src/actions.ts)、[Android multiple APK](https://developer.android.com/build/configure-apk-splits)、[bundletool](https://developer.android.com/tools/bundletool)、[Expo open endpoint](https://docs.expo.dev/more/expo-cli/#open-endpoint)、[Flutter daemon](https://github.com/flutter/flutter/blob/master/packages/flutter_tools/doc/daemon.md)。

## 8. Cognia 原生 Workflow（0.5.0）

```text
Mobile Dev 明确绑定会话 + exact device/worktree → 用户确认配方 revision / 编辑器图
                               ↓
Host workflow.runWorkflow（真实 Workflow run ID）→ onPersisted → 临时授权
                               ↓
Manual → Find → Tap → Wait / Assert → Screenshot
               Host 逐节点调度 / 事件 / 取消
                               ↓
          现有 MobileRuntime / QA 执行与证据
```

- 8 个原生节点：build、observe、find、tap、wait、assert、screenshot、environment；3 个 Workflow 模板：mobile-build-inspect、mobile-qa-flow、mobile-environment-check。通过公开 SDK defineWorkflowNode / ctx.workflow.registerNode 注册；pinned authoring kit 支持清单 workflowTemplates。Mobile Dev 的 Native Workflow 区可打开原生工作流库、按确切 editor workflow ID 审核运行。标准 QA 与只读重试默认由原生调度器逐节点执行；旧 QA 运行器共享执行逻辑，但不自动降级使用。
- 面板展示待审核操作、设备 / 工程、native workflow ID、run ID、实际节点 ID 与回执。原生构建冒烟链：Build → Observe → Screenshot。7 个新增 Agent 工具均以 mobile_native_workflow_ 为前缀：preview_editor、run_reviewed、build_smoke、status、cancel、image、observation。
- 授权来自 Mobile Dev 明确启动或已审批 Agent 工具，以及 Host canvas:run 权限。原生节点上下文未提供可信 chat/device binding，**裸编辑器 Run、自动触发、旧运行恢复和任意会话参数均不能代替授权**。审核编辑器图只支持 manual trigger + 已支持节点的静态线性图；拒绝分支、第三方节点、表达式、凭据、pin、disabled 与局部执行。保留编辑器 workflow ID / node ID，但实际执行使用安全设置与不可变已审核参数，不覆盖编辑器原图。审核后修改配方/编辑器图、设备绑定 epoch 变化均须重新确认。
- 每次设备操作要求确切 Host runID / workflowID / stepID、活跃绑定、前一节点回执。默认单次执行，禁止缓存、pin、重放。未知投递不得重试；取消仅阻止后续动作。Host 成功但缺实时回执仍失败。Host riskGating 开启，但当前不能保证插件节点有额外高风险分类；不能省去工具审批与明确审核。
- 原生调度器记录安全回执，私密截图/AX 结果留在拥有会话的插件内存并按 exact run/step 检索。保存配方 revision 不等于运行授权持久化；插件重载或退出后不可自动续跑。生产代码调用真实 Host API；插件模拟回归不是已安装真实 Host/模拟器的 E2E。

## 9. 使用 Cognia 现有插件安装和依赖准备方式（0.5.1）

| 阶段                                      | 使用 Host 已有能力                                                            | 当前真实能力                                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Marketplace / Load Unpacked / GitHub 安装 | 清单 `configSchema` + 原生预安装向导                                          | 选择初始设备平台 iOS / Android 与开发场景（连接、预览、原生构建、JS、Flutter），只保存偏好，绝不绑定设备                 |
| 已启用插件的设置 → 测试                   | `manifest.configTest` → 清单 command → `PluginCommandContext.configCandidate` | 针对未保存的选择执行只读 PATH + iOS 已选 Xcode/simctl 或 Android adb version 检查，缺失/未核验即测试失败，不写入候选配置 |
| Mobile Dev 首次进入、切换平台             | 公开 SDK `ctx.configuration` + 现有工具链面板                                 | 自动只读检查所选平台 PATH，区分所选场景所需、可选与未知；不会启动设备或运行项目                                          |
| 缺项补齐                                  | 现有 SDK `ctx.ui.openExternalUrl`                                             | 打开固定官方安装指引；用户按需安装后回到插件复查。没有自定义安装器、brew/npm 任意安装、全局依赖下载                      |
| 工作树准备                                | 现有 native preparation / Flutter / Expo-RN 项目工具                          | 按明确绑定的项目证据检查 Gradle wrapper、JDK/SDK、项目内 CLI、SPM 或 CocoaPods；不因没有 pod/Flutter/Expo 就全局阻断     |

`requires.binaries` 仅能表达所有条目同时且无条件必需的可执行文件（name/minVersion/documentation）；Mobile Dev 没有 iOS、Android、所有框架均必需的共同外部程序，故明确保持空数组。不能将 serve-sim、serve-avd、Xcode、Android SDK 及各框架全部列为全局强依赖。当前 Host 的 preinstall binary review 是缺项+官方链接+继续/取消，并无通用 OS 包管理器安装 API；它不能表达平台、任务场景可选项或 OR 分组。ZIP 导入目前不经过相同 marketplace 预安装向导；启用后默认/插件设置和首次进入检查仍有效。

本地 Host dev a8ff603417 可追溯：`packages/plugin-contract/src/types/plugin/plugin.ts` 的 PluginBinaryRequirement / requires、`lib/plugin/marketplace/install-flow.ts` resolveMissingBinaries、`components/plugins/dialogs/plugin-pre-install-dialog.tsx` BinariesStep/ConfigStep、`components/plugins/dialogs/plugin-import-dialog.test.tsx` ZIP 路由、`lib/plugin/core/plugin-config-test.ts` Native Settings Test。固定 authoring kit 已包含 configTest、configCandidate 与公开 UI/config API。未来 Host 可原生补齐条件分组及安装时同一预检流程；本插件不访问 Host 私有模块，不假装在启用前运行了 JS。

设置测试的成功仅限选中的 PATH/SDK 可执行检查；不能证明 SDK runtime/AVD 安装、许可、版本符合项目要求、Java shim、Expo client、Gradle/Pods/SPM 解析或真实设备就绪。工具链状态/安装文档与后续真实开发回执是不同层。

## 10. 插件内可完成的生命周期闭环（0.6.0）

| 能力            | 实际操作                                                                                                                                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 资源回收        | 显式 Cleanup / Release → Flutter → 仅本聊天的 Metro reverse 映射与子进程 → 自有预览 → 逐工作树 lease 释放；可另行确认停止自有 AVD。活跃 build / QA / preparation 必须先取消或结束。失败保留资源和绑定证据，阻止新操作并展示需要恢复的步骤。                                                         |
| Android reverse | 只记录本会话实际 --no-rebind 创建且读回的映射；已有映射不属于插件。停止前核验 boot ID 和两端 endpoint，--remove 后读回确认消失。未知结果不重复写。adb 无映射 ownership nonce/CAS，同一 boot 上外部完全相同端点的替换无法辨别，因此只能在无其他控制器的测试设备上使用，异常交人工处理。              |
| QA 本机归档     | 显式选择已完成 run，将结构化完整报告及验证过的截图写入 SDK 插件数据目录，按会话隔离、一次性发布；不自动覆盖或保存私密数据。重新打开插件仍可读回。                                                                                                                                                   |
| QA Artifact     | 原生 ctx.artifact.createArtifact 写入同一聊天 JSON；默认不含图片，显式另选才包含截图。读取精确 run/step；删除本地归档不影响早先导出的 artifact。没有加密保证；超出 Host 存储/载荷限制时明确失败。                                                                                                   |
| JS 工程准备     | 已确认 JS package → inspect 不可变计划（设备、工作树、package/lock、包管理器与 CLI）→ 显式批准 → Expo 本地 CLI prebuild --platform 当前平台 --no-install，无 --clean；或独立 Git 根目录使用 tracked lockfile / pinned packageManager 冻结安装。记录进程退出、取消和日志，不把退出 0 当作 App 成功。 |
| Android 快照    | 仅当前会话及 binding epoch 内成功保存并新鲜列表核验的 snapshot 可选择删除/恢复，禁止前缀或名称冒充；删除后读回，恢复一经派发即失效旧 binding、project leases、QA epoch/旧 app 读回，须重新绑定。外部快照只读。                                                                                      |

锁定依赖操作可能运行项目自己的安装生命周期脚本和访问网络，因此一定要审核具体项目和计划后才执行。项目依赖未知、monorepo/nested workspace 共享所有权或 lockfile/包管理器版本变化均拒绝，单独确认真正共享根目录后方可扩展；不得自动 fallback 到 npx 或全局安装。取消不还原部分文件。

当前锁定 SDK 未暴露新的 Host 实验 persistentProcesses；本插件仍为短时受管进程，不借用内部 API。Android 预览与 AVD 即使读取或停止回执失败，也必须保留自己的 process handle，明确标出未核验、不给其他会话抢占对应资源。Host/上游未提供安全闭环的能力不冒充实现：serve-sim 原生录制共享设备、其他客户端能够停止；serve-avd 为实时 Annex-B 视频流而非拥有且可交付的 MP4。SDK files.save 接受 bytes，但 fs.readBinary 限插件虚拟路径且有容量限制，未提供受控 native process 输出路径到受限文件句柄的桥接。不可用 shell/base64 绕过。原生 browser.openPane 只返回布尔，无关闭指定 pane 的所有权句柄。iOS 外部 serve-sim、物理设备、跨进程/长时 daemon、外部 AVD/快照、任意 Unicode/IME 注入仍不承诺。需 Host 或上游提供相应可验证能力后再接线。

归档权限新增 filesystem:write（仅插件 SDK data dir）及 artifact:write（本聊天明确选择导出）。本次实现及验证没有运行真实设备、下载工具链或执行用户项目。测试人员按 Real Test Matrix 验收。

额外的只读 SDK runtime / AVD inventory 检查与固定 Android 测试键（Enter、Backspace、Tab、Escape、方向、中心键）分别通过明确操作触发；不启动设备、不使用任意键字符串/宿主剪贴板。投递回执不等于 App 结果。

### 0.6.2 候选修正（真实设备待验收）

- 短时进程读取/退出/终止回执分开；终止未核验保留原句柄和冲突资源，明确 Stop 后再释放。失败状态不再允许重新启动覆盖原句柄；Metro 普通 Stop 和 Cleanup 同样会处理本会话创建的 reverse。
- QA 归档发布前响应取消，发布后返回读回回执；PNG/JPEG 拒绝不完整的头尾结构。导出使用 SDK 公共 kind/schemaVersion，仍是指定聊天的 JSON Artifact；当前锁定 SDK 尚无可证明指定 worktree/project 归属的创建接口，实际归属与取消原子性必须由匹配 Host 验收。
- Android preview、Metro 工具链检测包含 lsof。依赖安装还是 Host 条件依赖能力的后续工作，不自行下载。
