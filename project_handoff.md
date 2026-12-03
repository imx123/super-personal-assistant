# Superagent 项目交接

## 2026-12-03 控制面 Android 接入合入 next

- `feat/android-worker` 上此前未提交的控制面改动已提交并快进合入 `next`：`0fa11ae`（Android 出站节点、记忆上下行、权限同步、控制台公钥登记，43 个文件、+9084/−171）与 `1c7873c`（验收驱动的 openssl 路径修复）。`next` 比 `origin/next` 领先 5 个提交（含本次交接文档提交），**尚未推送**。
- 验证：`tsc --noEmit` 通过；8 个相关 spec 的 135 项通过；全量在工作树里 67 项失败，全部落在同环境 `next` 基线的失败集合内。该沙箱禁止派生子进程，所以失败数高于文档记录的 45。
- openssl 修复：依次使用 `SA_ANDROID_ACCEPTANCE_OPENSSL`、PATH 里的 `openssl`、`%ProgramFiles%/Git/mingw64/bin/openssl.exe`；配置用 `SA_ANDROID_ACCEPTANCE_OPENSSL_CONF` 或 Git 自带的 `openssl.cnf`。已核对四个解析分支（覆盖、PATH、自带、都没有）和本机的解析结果；签证书一步需要 Tailnet 和手机，本轮未运行。
- 只读审查留下 5 条未处理：SQLite 行的类型断言、`cancelSession` 遇 `androidProcessLost` 静默返回、`reconcileAndroidBoot` 浮动 Promise、`memory-key.tsx` 无 spec、`PHASE4-DECISIONS.zh-CN.md` 与 `ADR-A01.md` 的陈旧引用。
- Android 工程已独立成仓库 `superagent-android`（首个提交 `754c823`，无远端）。线格式与 ADR 仍在本仓库的 `docs/roadmap/android-native/`。
- 清理：删除 3 个旧 worktree（`superagent-p4-1`、`33b9f1`、`fabc15`）和 14 个阶段分支：12 个的提交与 `next` 上同标题提交逐行一致，另两个 `phase4/p4-5-migration` 从未有过提交。三个 worktree 里未提交的草稿（P4-5 的早期版本、p5-0 的记忆页重构）随删除消失，无法恢复。`phase5/p5-6` 仍被 worktree `superagent-phase5` 检出，未删。
- 主检出区原有两项未动：`docs/roadmap/PHASE3_BASELINE.md` 的时间戳假修改、未跟踪的 `docs/P2_AUDIT.zh-CN.md`。

## 2026-12-03 Android Phase 5B 候选与已审核记忆

- Android「记忆」页支持用户确认声明、复制安装公钥、提交外部观察处置记录。节点服务接管离线队列，重连按原意图 ID 对账与重试。控制台支持登记、撤销公钥并复用原有候选审核。用户全局候选等待人工审核。 [ADR-A03](docs/roadmap/android-native/ADR-A03.md)
- 控制面按节点和当前 Project 授权提供版本一致的分页清单与正文批次。Android 增量拉取已审核记忆，按完整清单在同一 SQLite 事务更新正文和 FTS5 索引。同步后清单中缺失的内容从本机数据和索引删除。「已审核记忆」支持中文关键词离线检索。 [控制面下行](src/memory/memory-downlink.ts)
- TypeScript 类型检查、构建与 13 个文件的 325 项定向测试通过。浏览器通过实际控制台验证公钥登记和撤销。Android 主机共 476 项通过，包含真实控制面本机 HTTPS 联调、候选回执丢失后恢复、人工审核、增量拉取、实际 FTS5 离线检索和删除后的对账。调试 APK v2 签名通过。真机上的 Keystore、实际网络和 Android 界面待验。Phase 4 定时器与服务自动重建的两项真机验收继续推后。

## 2026-12-03 Android Phase 5

- 根据用户安排，Android 系统定时器实际触发和进程被回收后系统自动重建节点服务的真机验收推后。r5 和 USB 驱动保留供后续取证。 [Phase 4 恢复证据](docs/roadmap/android-native/PHASE4-DECISIONS.zh-CN.md#2026-12-03-真机恢复驱动的主机复验)
- Phase 5 A 的控制面同步枢纽已接入本地控制面。独立设备凭据加验签用于提交，支持按原 change ID 重提、部分批次确认、权限分叉保守态、安装纪元回退阻断和按游标拉取。权限变更和幂等账与业务记录同在 `control.sqlite`。 [协议交接](docs/roadmap/android-native/ADR-A02.md#92-2026-12-03-控制面同步接口) · [实现](src/control/permission-sync.ts)
- `npm run typecheck` 及 9 个相关文件的 91 项主机测试通过。手机和桌面使用模拟设备身份经真实本机 HTTP 各提交一次，验证往返分发、回复丢失后的幂等、冲突及 SQLite 重启恢复。另跑类文档门禁时，`DshNodePort` 和 `DeploymentError` 的既有 JSDoc 问题在委派副本复现。 [权限同步用例](tests/permission-sync.spec.ts)
- Android 原生节点服务已接入权限同步客户端。可信 UI 对控制面会话的新增操作记录当时的因果基准，重连按原 ID 和设备序提交。拉取进度独立于提交回执，客户端只对本机拥有的目标会话应用可验证的收紧或撤权。53 项权限同步 JVM 用例与 352 项既有 JVM 用例通过，另有 1 项真实 Kotlin／TypeScript 本机 HTTPS 联调通过。调试 APK v2 签名通过。
- 本机会话同步仍缺可信持久的 Task／Session 绑定。桌面正式客户端、用户确认冲突、轮询之外的在线推送、历史缺口里的撤权事实及 D4 导出恢复仍待接入。 r5 的两项真机验证继续推后。
- 用户已批准专用节点接收记忆候选。节点身份与用户确认凭据分别核验，后续复用现有审核。 [ADR-A03](docs/roadmap/android-native/ADR-A03.md)
- Phase 5B 的控制面候选入口已接入。操作员登记安装级 P-256 公钥，Android 节点用独立连接凭据提交。声明覆盖设备、安装、意图、正文和 Scope，沿用既有人工审核。来源、候选与回执在 `control.sqlite` 同一事务落库。已送达的外部观察按原始目标核对，历史归属缺失时拒绝接收。删除正式记忆时清除内容和指纹关联，并关闭原传输 ID。 [实现](src/control/memory-ingress.ts) · [控制面协议](docs/roadmap/android-native/ADR-A03.md#控制面接口)
- 候选专用入口落地时，类型检查与 12 个文件的 313 项主机回归通过。独立 JVM P-256 签名经控制面本机 HTTP 通过登记、篡改拒绝、按原意图重投和旧安装验证。后续原生接线和下行的结果见上节。

## 2026-12-02 Android Worker 本地分支交接

当前 Android 开发分支是 `feat/android-worker`，手机端在独立 Gradle 工程中运行。原生节点经出站连接注册 `android`，支持派工、回合中断、归档、报告以及重连接续和停止对账。TypeScript 类型检查及 61 项定向回归通过。Android 验收包已签名，主机端 Kotlin 回归 345 项和本机 TLS 六步联调通过。 [Phase 4 验收记录](docs/roadmap/android-native/PHASE4-DECISIONS.zh-CN.md)

手机使用移动数据和 Tailscale 即可发起隔离验收。真实手机网络、长时锁屏、Doze、系统回收、服务限额以及真实模型按验收记录取证。 [无 USB 验收](tooling/android-native/TAILNET-ACCEPTANCE.zh-CN.md)

12 月 3 日在一加真机验证验收页截图、通知权限和停止后原地开启新一轮。USB 回环和最终 r4 的移动数据经 Tailscale 均跑完六步。r4 调试包的验收、节点连接与权限页面可以截图。以后测试包优先保证测试方便、可重复和结果可分享。 [Android 验收记录](docs/roadmap/android-native/PHASE4-DECISIONS.zh-CN.md)

后续已接入原生定时触发，补齐重复认领、规则版本变更和进程中断后的本地状态处理。真机恢复驱动已准备，双进程主机回放通过。下一轮真机验证集中在定时任务触发和原生服务的进程重建。 [P4 交接记录](docs/roadmap/android-native/PHASE4-DECISIONS.zh-CN.md)

恢复驱动已通过六种模拟 ADB 路径，并验证主机能在未观察到新进程时提前结束。下一次装机可从独立 r5 验收包和 USB 恢复驱动重新开始。 [真机恢复复验记录](docs/roadmap/android-native/PHASE4-DECISIONS.zh-CN.md#2026-12-03-真机恢复驱动的主机复验)

更新于 2026-11-19。交付分支为 `next`，单节点 P5-Gate 已签收，受测代码为 `2f9ee4a`。本轮文档整理基于该版本。 [P5-Gate 验收与证据](docs/roadmap/PHASE3_5_EXECUTION_LOG.md#p5-gate)

## 1. 当前状态

- Router 可以派独立工单或把项目任务交给 PM。PM 分派 Worker，查看成果并决定验收或返工。控制台提供会话停止、回合中断、定时消息、报告恢复和权限拒绝审查。 [控制台手册](docs/017-console.zh-CN.md) · [协作与投递](docs/022-phase4-coordination-architecture.zh-CN.md)
- 控制台的 `/console#/memory` 提供实时状态、持久事件历史和长期记忆。操作员可审核候选、按作用域检索、查看来源、编辑、置顶或永久删除；只读密钥用于查看。Router、PM 与 Worker 在授权范围内使用记忆，控制面在相关工单完成或审核通过后核对实际采用证据。 [三域记忆契约](docs/023-phase5-memory-contract.zh-CN.md) · [上下文与治理](docs/025-phase5-context-and-governance.zh-CN.md)
- 永久删除清除运行库里的正文、同作用域同内容的关联副本和索引，不留指纹。原有工单、会话和旧备份遵循各自保留规则。从原始来源重新提取时，系统分配新记忆 ID。 [已批准的 Phase 5 规范](docs/roadmap/NEXT_PHASE5_MEMORY_SUPPLEMENT_v1.0.md)
- 外部订阅的群聊与短信关键词验收使用合成事件。双 Windows/Tailscale、后端适配与多节点执行由 `feat/multi-node` 负责。 [外部订阅记录](docs/roadmap/PHASE3_5_EXECUTION_LOG.md#p4-4) · [跨设备计划](docs/roadmap/MULTI_NODE_PLAN_v1.1.md)
- `feat/multi-node` 已通过 F-0 至 F-3 的本地验收。独立工单固定在所选设备，Worker 报告和终态回执可在节点断线期间落盘，控制台显示目标节点和停止确认状态。F-4 待两台 Windows 设备就绪后验证。 [多节点部署手册](docs/026-multi-node.zh-CN.md) · [本地验收记录](docs/roadmap/MULTI_NODE_EXECUTION_LOG.md)

## 2. 启动与复验

1. 在仓库根目录执行 `git status -sb`、`git log -5 --oneline` 核对分支和工作区。运行 `pnpm install` 与 `pnpm build`。
2. 按部署手册为 DSH 节点配置专用 profile，加装 `dsh-superagent/node`。先启动节点，再运行 `pnpm control`，从启动日志给出的 `/console` 地址登录。 [节点部署](docs/015-node-deployment.zh-CN.md) · [专用 profile 示例](examples/profile.node/README.md)
3. 排障先查两进程的 `/health`，再查控制面的 `/v1/overview` 和 `/v1/sessions`，确认节点、工单及当前派工。测试传输或协议时可运行 `pnpm node` 启动 FakeNode。 [运维与回滚](docs/015-node-deployment.zh-CN.md#5-故障手册) · [TLS 与 SSE](docs/016-control-plane-tls.zh-CN.md)

P5-Gate 使用 Windows、Node.js 26.12.1、DSH Desktop 0.2.2.0 的隔离 `phase3-live` profile 和 Edge，分别验证跨工单记忆、持久投递、重启恢复以及 390px 治理页面。脚本模型驱动真实 DSH 协作链路，本机 Gemma 4 12B 另完成从记忆取值、写文件与上报。

`pnpm typecheck`、构建及 961 项定向用例通过。Windows 全量 2,350 项通过、45 项失败，失败集合与基线一致。旧 jsdom 面板的 React 渲染失败也与对照一致。原始报告和屏幕截图位于验收机上 Git 忽略的 `.artifacts/`，路径见执行日志。 [完整验收结果](docs/roadmap/PHASE3_5_EXECUTION_LOG.md#p5-gate)

## 3. 入口与数据归属

| 位置 | 维护范围 |
| --- | --- |
| `src/control/`、`src/console/` | 控制面、Router、派工、HTTP/SSE 与独立控制台 |
| `src/node/`、`src/shared/protocol.ts` | 节点适配、角色工具与控制面协议 |
| `src/core/`、`src/memory/` | 工单领域、事件历史和记忆服务 |
| `src/index.ts`、`src/app/`、`src/client/` | 原有 DSH 插件及其 `/orchestrator/api` 面板，使用自身运行时数据 |

`SUPERAGENT_CONTROL_DB` 保存工单、派工、持久事件历史和长期记忆。同一业务库快照用于备份和回滚。`SUPERAGENT_CONSOLE_DB` 保存短期控制台事件、操作日志、手工项目备忘及定时计划。DSH 节点的专用 `DSH_HOME` 持有会话日志，项目源文件位于执行端工作区。 [控制面内核](docs/010-control-plane-kernel.zh-CN.md) · [模块与测试索引](docs/007-architecture.md)

## 4. 下一步

跨设备负责人准备好候选后，从 `next` 建临时集成工作树。核对 `NodeResolver` 寻址、Assignment 的节点和后端归属、回执代际校验、工作区隔离，再复跑双 Windows 独立工单、单节点回滚和 P3 至 P5 联合回归。当前同项目 Worker 共用工作区，真实 DSH 的逐派工 Git worktree 策略仍待决策。 [合流检查单](docs/roadmap/NEXT_MAINLINE_PLAN_v1.1.md#5-后续与-featmulti-node-的集成合流检查单) · [工作区实验](docs/roadmap/PHASE3_WORKSPACE_SPIKE.md)

## 文档入口

- [执行日志](docs/roadmap/PHASE3_5_EXECUTION_LOG.md)记录各阶段的签收提交、验收范围和证据。
- [主线计划](docs/roadmap/NEXT_MAINLINE_PLAN_v1.1.md)、[Phase 4 协作补充规范](docs/roadmap/NEXT_PHASE4_SUPPLEMENT_v1.0.md)及[节点协议](docs/009-node-protocol.zh-CN.md)用于继续开发。
- [历史文档索引](docs/archive/README.md)收录旧插件阶段的方案与验收。需要上一版交接细节时，运行 `git show cc642f9:project_handoff.md`。
