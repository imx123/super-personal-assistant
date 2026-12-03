# Android Phase 4 决策与验收

2026-11-29 已确认首版连接方式、逐会话授权边界、三类待办的备份范围和正式 Android 工程布局。Phase 4 的前置与验收条件见[本地 v1.4.1 计划副本](../../../.artifacts/android-native-phase1/PLAN.md) §5.5、§11 Phase 4、§13。

## 已有证据

- **网络**。PJZ110（Android 16）通过私有 Tailscale 验证真实蜂窝出站。蜂窝 → Wi-Fi → 蜂窝时保持同一 `bootId` 并续接游标，重复命令与回执只产生一次有效结果。受控深度 Doze 期间和退出后均有回执，观测期间 SSE 未断。Doze 断流后的恢复尚无实测。证据目录与 APK 哈希见 [ADR-A01](ADR-A01.md) §3.2.4。
- **运行时**。候选固定为 `cc.noharry:agent-runtime:0.5.0`。Spike 的 `.artifacts/phase4-host-preflight/RUNTIME-REVIEW.md` §8 记录主机 2/2、Android AAR 校验、依赖树及 POM 许可证审查。正式 APK 的构件和 NOTICE 在集成时复核，设备侧 Runtime、Keystore 和系统能力待验收。
- **记忆**。Phase 3 真机证据覆盖本地 SQLite 和合成快照对账。同步范围与候选上行仍由 A03 裁决，正式接入排在 Phase 5。见 Spike 的 `docs/PHASE3-RESULTS.md`。

## 2026-11-29 实现进度

- **控制面**。TypeScript 已支持 `android` 类别、明确的节点及后端身份、Android 仅作次节点、按已绑定目标验证令牌，以及身份通过校验后才标在线。正式出站通道已接入启动入口，`tsc --noEmit` 和 6 个文件的 61 项主机测试通过。 [出站传输测试](../../../tests/android-outbound-transport.spec.ts) · [身份测试](../../../tests/android-node-identity.spec.ts) · [多节点测试](../../../tests/multi-node.spec.ts)
- **独立 Android App**。原生进程内 `LocalTaskController` 使用 Runtime `0.5.0` 和虚拟工作区，已有主机测试覆盖会话授权和撤销隔离。Kotlin 出站客户端已接入节点注册和心跳，设备配对凭据由 Keystore 保护。服务由用户启停，调试版提供 ADB 状态、启停和临时配对入口。
- **待完成**。完整 Kotlin Node Adapter、控制面派工映射、持久化授权、Outbox、任务回执对账和 App 自管备份按各阶段的验收条件实施。

## 2026-11-30 节点服务装机候选

- 独立 Android 工程离线执行 `:app:assembleDebug :app:testDebugUnitTest` 成功。6 个测试套件共 50 项通过。调试 APK 位于独立工程的 `app/build/outputs/apk/debug/app-debug.apk`，v2 签名已校验，SHA-256 为 `CAD79115B373F88F0DADD00DAFBE81E86436DAE793204F464A84D15C76BEAB8F`。
- ADB 验收以移动数据和私有 Tailscale 为链路，核对真实控制面 ACK，覆盖退到桌面、锁屏、锁屏时关闭 SSE 后重连、测试进程被结束后重新注册，以及手动停止。脚本在验收结束时卸载本次安装的调试包，并用 ADB 核对结果。深度 Doze 与任务级回执另有验收条件。
- **一加 13 的当前系统配置**。两轮均核对了装机哈希。手机使用移动数据和 Tailscale，正式控制面收到注册与退到桌面后的心跳 ACK，显式强停后重新启动可用 Keystore 内的原凭据重新注册。锁屏时第二轮 SSE 在约 1.4 秒处断开，随后 35 秒未重注册。系统日志将测试进程映射到 UID `10176`，`OAppNetControlService` 记录关闭该 UID 的 socket，且 `OplusHansManager` 在卸载时按 `LcdOff` 场景解冻该 UID。两个临时安装均已卸载并核对。
- **仅允许本应用后台活动的复测**。同一 APK，用户确认已开启该设置。使用移动数据和 Tailscale，切到桌面后继续回 ACK。锁屏约 1.7 秒后收到真实控制面命令的 ACK，原 SSE 连接仍在。控制面随后主动关闭连接，约 2.6 秒后手机在锁屏状态以相同 `bootId` 重连并再次回 ACK。
- **进程死亡与清理**。锁屏时对测试进程发送 `SIGKILL` 后，45 秒内未见服务自动启动或新 `bootId` 注册。系统日志在超时后记录 ADB 读取调试 Provider 时启动进程，未见节点服务重新启动。显式停止与长时间锁屏／深度 Doze 留待各自验收。测试凭据已清除，临时 APK 已卸载并核对。设备记录为 `.artifacts/android-client-claude-20261129/device/acceptance-coloros-background-20261130-214225.jsonl`。
- **同时允许本应用后台活动和自启动**。同一 APK，用户确认已开启两项。移动数据和私有 Tailscale 上，退到桌面和短时锁屏均收到真实控制面 ACK。主动断开 SSE 后，手机保持锁屏，以相同 `bootId` 重连并回 ACK。随后锁屏时对测试进程发送 `SIGKILL`，系统记录 `am_schedule_service_restart` 并在约 1 秒后启动新进程，控制面在断流后约 5.5 秒收到新 `bootId` 的节点确认。ADB 显式停止后服务停止、控制面离线。该构建在这台一加 13 的进程恢复验收通过。长时间锁屏、深度 Doze 和任务级回执仍待验收。测试凭据已清除，临时 APK 已卸载并核对。设备记录为 `.artifacts/android-client-claude-20261129/device/acceptance-coloros-autostart-20261130-214657.jsonl`。

## A01　节点身份与后台连接

- 手机原生节点使用 `kind = "android"`。每台已配对手机有独立 `nodeId` 和连接凭据，Android 接入升级后的控制面。首片以节点内固定 `backendId = "android-native"` 为实现约定。旧桌面协议 v1 只做兼容追加。先升级控制面，后启用 Android。回滚前停止 Android 派工，保留原绑定，并验证旧版本处理含 Android 绑定的数据库的兼容性。
- 手机主动出站，经私有 Tailscale 使用 HTTPS SSE 收命令，独立 HTTPS POST 发确认、状态、事件与回执。首版由用户启停的原生 `ForegroundService` 持有连接，通知可停止节点。切到后台和锁屏后继续收命令，断线自动重连。按 v1.4.1 §5.5、§11 Phase 4 分别验收后台收令、断线恢复和系统回收后的对账。任务回收后按协议补交已持久化回执或报告中断。
- 持久化的身份密钥、连接凭据和直连模型凭据使用 Android Keystore 保护。节点凭据与控制台凭据分离，短期令牌只存内存。重新安装或恢复旧备份后重新配对或显式重注册，并使用新的安装纪元。 [ADR-A01](ADR-A01.md)

## A02　权限只作用于目标会话

- 明确授予、扩大、缩小或撤销会话权限时，按目标会话记账并立即应用。用 `local(installation_epoch, localTaskId, localSessionId)` 标识本地会话，用 `canonical(controlSessionId)` 标识控制面会话，由控制面权威记录复核对应派工和节点。逐会话记录授权、撤销和审计。其他会话、共享角色配置、既有派工边界和共用策略保持原值。显式全局／设备策略设置沿用各自独立的作用域。
- 明确指定控制面会话时，本机立即应用该会话的权限变更。有效权限取会话授权、角色、Ticket、Mandate、设备策略与实际 Android OS 权限的交集，并独立验证协议代际。只有用户明确要求改变该派工的授权边界时，才走控制面的权威目标变更。普通会话授权不修改已签发的任务边界。
- 手机以独立 `localTaskId`／`localSessionId` 执行本地任务。显式跨节点、Project 或 Ticket 意图离线入队，对账后按原键提交，由控制面创建 canonical 对象。变更按原主体和 `change_id` 同步。`permission_revision` 与设备序表达权限因果，`generation` 管协议围栏。离线冲突由用户裁决，等待期间采用较严格的有效状态。
- 统一 Kotlin 网关执行检查。权限写入和高影响确认接口隔离在 Runtime 容器之外，高影响操作需要用户真实输入。自身 App、系统安全界面和无法判定的窗口继续按 v1.4.1 §6.6 拦截。 [ADR-A02](ADR-A02.md)

## A04　App 自管备份

- 手机私有存储保存获批任务运行所需的队列、策略和变更日志，控制面保有 canonical 权威及独立的 D4 原子快照。用户主动导出 App 自管备份时，纳入待发回执及所需 payload、本地候选和离线待提交意图。恢复后先隔离待办，完成重新认证、使用新安装纪元和对账，再按原键重试仍有效的项。恢复前展示备份时间和历史内容风险。
- Outbox 条目保存非秘密元数据、投递键和 payload 引用，引用和正文须一致。备份排除短期令牌、明文凭据、Live State 和可重建 FTS5 索引。恢复时重新拉取当前权限，旧权限或旧序号不得自动生效。已审核记忆副本、其他报告正文、本地权限日志和运行历史的具体导出范围按 A04 逐类确定。候选接入仍需 A03。
- 首片使用 `AgentRuntimeBuilder.create()` 且不配置 `workspaceRoot`，会话与事件只留在内存。`AndroidAgentRuntime.builder(context)` 会配置 SQLite 会话和文件事件日志，启用前应在 A04 补齐单独的数据边界。协议要求的中断和回执检查点按 Outbox 规则处理。正式备份实现与恢复验收留到 Phase 8。 [ADR-A04](ADR-A04.md)

## A05　正式工程

正式 Android 工程采用独立本地目录 `superagent-android/`，与已有 `superagent-android-spike/` 并列。正式工程独立 Gradle 构建，使用控制面工作树的共享契约夹具及明确同步入口。上游 fork、远程仓库、CI 和分发安排不在本次裁决范围。 [ADR-A05](ADR-A05.md)

## 正式出站传输（2026-11-29 控制面实现）

手机主动连接控制面的命令流，随后通过独立的 HTTPS 请求回传确认和事件。两个入口使用节点自身的连接凭据，部署启动时检查 Android 节点凭据与 operator／viewer 凭据各自独立。

- **命令流**。`GET /v1/nodes/<nodeId>/commands` 返回 SSE，响应头带每流独立的 `X-Superagent-Connection-Id`。每条命令包含 `event: command`、`id: <serverEpoch>:<序号>` 和完整 `NodeCommand` JSON。`Last-Event-ID` 记录看到的命令。过期或不同 epoch 的游标返回 409 `CURSOR_GAP` 与 `resumeFrom`。重新注册后可能收到低于已见游标的待确认命令，客户端仍需按原 `idempotencyKey` 接收和去重。
- **上行观察**。`POST /v1/nodes/<nodeId>/observations` 用同一节点 Bearer 加当前 `X-Superagent-Connection-Id`。正文三选一：`{kind:'ack',commandId,ok:true}`、`{kind:'ack',commandId,ok:false,error:{code,message}}`、`{kind:'event',event}`。接受或重复的同一事实回 204；不明命令 ID、冲突 ACK、过期连接回 409；未知／越界事件与无效外形回 400。读正文后重检当前租约，旧 POST 不关闭新流也不影响新租约。
- **确认语义**。连接未建时 `send` 直接回 `NodeUnconfirmedError`，不假装确认；只有手机明确 ACK 才算成功，NACK 映射现有 `NodeRefusalError` 并保留 reason code；超时、断流与应答不明都是 `NodeUnconfirmedError`。
- **租约与重播**。新流取代旧流时节点立即离线。每条新流先发 `node.register`，等到身份匹配且序号有效的新 `node.status` 才标在线并放行业务。重复状态只作幂等确认。同一 boot 下改用新流重播仍待确认的命令，保留原命令 ID 和 `idempotencyKey`。新 boot 将旧命令的结果保留为未确认，由内核对账。连接期内固定 bootId。
- **承载的事件**。`node.status`、`session.status`、`session.event`。**不承载** `review.diff`（仅主桌面）、`schedule.run`（控制面自有）、未实现的请求关联 `session.inspected`／`delivery.evidence`，本批也不承载 `tool.fact`。Worker 终局必须带完整终局回执：回执逐字段校验后走内核既有的 durable 检查与同一条持久化路径，不带回执的 Worker 终局状态被拒绝；Android 侧终局回执仍可用既有 `/v1/nodes/receipts` 上报，本批不新增孤立回执库。
- **桌面不变**。桌面节点仍走既有 `HttpNodePort`，本通道不改变其行为。

控制面主机复验通过 TypeScript 类型检查和 6 个文件的 61 项测试，覆盖混合启动、节点凭据隔离、旧流及旧状态、同 boot 重播与新 boot 对账边界。Kotlin 客户端使用 SSE 帧 `id` 确认命令，正式 epoch 作为不透明字符串处理，跨 epoch 续接使用控制面返回的 `resumeFrom`。 [出站传输测试](../../../tests/android-outbound-transport.spec.ts)

## 实现差异与验收顺序

1. **前置证据**。按选定拓扑签收最小真机 Doze／切网验收与 Runtime 审查。现有证据覆盖 Doze 前后可达性及切网恢复。若需验证 Doze 期间断流，可在受控深度 IDLE 时由服务端关闭流，退出后观察续接和回执去重，记录断流来源。
2. **控制面接入**。正式出站服务通过主机回归，包含类别与适配器 ID 分离、Android 身份校验和既有桌面兼容。真机重新认证和注册纳入下一步 Android 侧验收。 [Registry](../../../src/control/node-registry.ts#L100) · [Token 交换](../../../src/control/node-token-exchange.ts#L80)
3. **Android 节点服务**。真机通过私有 Tailscale 下发正式协议命令，验证注册、在后台及锁屏时确认命令、断流后重连和显式停止。另记系统回收后服务能否重建。独立试点的网络证据与正式 APK 的结果分别记录。
4. **Phase 4 余项**。完成完整 Adapter 与共享契约夹具、控制面和本地任务 ID 隔离、模型凭据、私有 Outbox 和 `token.exchange`，覆盖三层代际、取消／中断、离线待确认停止、进程回收后的任务回执以及网关对抗场景。全网权限同步和候选上行排在 Phase 5，完整权限 UI 排在 Phase 6。

## 2026-11-30 任务与权限验收

- **本地会话隔离通过主机验收**。`SessionIsolationTest` 本轮重新执行通过，覆盖 7 项检查。两个本地任务使用独立任务 ID 与会话 ID，未知会话拒绝运行和修改权限。授权 A 不会授予 B，撤销 A 后其下一次工具调用被拒绝，B 保留自身授权。测试通过真实 Kotlin Agent Runtime 和进程内 Hook，模型及工具输入使用夹具。
- **控制面与现有节点回执链路通过主机回归**。`android-outbound-transport`、`multi-node`、`node-terminal-receipt` 和 `node-outbox` 共 68 项通过，分别覆盖 Android 出站协议、节点令牌交换与代际、现有节点的终局回执持久化及重投。Android 出站测试中控制面拒绝缺少回执的终局状态。持久化重投测试使用现有节点实现。
- **Android Worker 端到端验收受阻**。`NodeCommandProcessor` 目前执行 `node.register` 和 `node.heartbeat`，收到 `worker.create` 等工作命令时返回 `unsupported-capability`。最先缺少的实现是 Kotlin Adapter 接受真实派工、将 canonical 会话映射到 Android Runtime，并把派工和本地任务的两条授权路径隔离。跨路径撤权、共享 Worker 协议夹具、Android Outbox 和短期令牌排除、取消／中断、终局回执重投及系统安全界面拦截均需各自取证。Phase 4 尚未满足进入 Phase 5 的条件。

## 2026-12-01 Android Worker 派工首片

- 原生节点已接入 `worker.create` 和 `session.message`。真实 Kotlin Agent Runtime 按 canonical 绑定创建独立 backend thread，在 JVM 夹具验证派工与本地任务分离、重复消息去重、输入 ID 与回合事件、模型路由校验和真实拒绝。模型路由由设备显式配置，模型凭据采用独立 Keystore 密钥，调试包提供仅 ADB shell 可用的 stdin 配置入口。
- 主机验证 `:app:assembleDebug :app:testDebugUnitTest` 通过，8 个套件共 102 项。调试 APK v2 签名通过，SHA-256 为 `666D9B8A1192643FD8B25FC1C4D0727BDB64E099F763373919E957B98371C9F0`。其中 25 项验证 Android Worker 终局回执文件的编码、重开、幂等、冲突与拒绝处理。此时 Outbox 存储尚未接入线上终局提交。
- Android 派工还需真机经正式控制面和模型连接验收。下一项实现是让真实的 Worker 停止生成持久回执并可靠送达控制面。

## 2026-12-01 Android Worker 停止与终局回执

- 已接入 `session.cancel`。Android Worker 停止接收新消息，取消并确认正在运行的回合退出，将终局回执写入应用私有 Outbox 后才确认停止。回执通过 `POST /v1/nodes/receipts` 使用节点凭据提交。临时失败保留原回执，明确的永久拒绝进入死信。
- 主机 `:app:assembleDebug :app:testDebugUnitTest` 通过，10 个套件共 136 项。覆盖真实 Runtime 取消、落盘先于停止 ACK、待发回执重投，以及与 TypeScript 一致的整数事件 ID 和回执摘要。调试 APK v2 签名通过，SHA-256 为 `04E8E81C2D8D66DD9D64F67C2B29A4ECF5F5EE736F80D0170DDAEECF017AB989`。
- 另以本机 HTTPS 联调真实 TypeScript 控制面、Kotlin 节点传输和 Agent Runtime。Android 节点注册后，通过控制台指派独立工单，发送消息并完成一轮，再停止正在运行的第二轮。模型使用确定性夹具。代理对第一份停止回执返回 503，随后收到字节一致的重投并返回 200。控制面 SQLite 只保存并应用一条终局回执，Android 待发回执清空。联调记录在本地 `.artifacts/android-worker-phase4-claude-20261130/interop/verification-20261201-04`。
- 真机蜂窝网络经 Tailscale 的派工与回执、进程被杀时运行中任务的恢复、逐授权撤回、`session.interrupt`、Token Exchange 和系统安全界面网关仍待完成或验收。

## 2026-12-01 回合中断与 Worker 凭据交换

- Android Worker 通过 `turn-interrupt` 申报能力。控制面下发 `session.interrupt` 时，节点核对当前回合号，等待该回合退出后回复。后续回合仍在同一个会话执行。中断不生成 Worker 终局回执。
- 节点重新注册后，为已过期的驻留 Worker 调用同源 HTTPS `/v1/nodes/token/exchange`。请求使用节点凭据和派工、会话生命周期、凭据三个代际。接收应答时复核派工和会话绑定，并确认返回的凭据代际更新。短期令牌留在进程内，停止时清除。
- 本机 HTTPS 使用真实控制面和 Kotlin 节点，模型使用确定性夹具。测试断线超过初始令牌有效期后重连，控制面实际发出下一代令牌。随后控制台拒绝中断错误回合，确认正确回合已中断，并收到同一 Worker 下一轮成功的事件。最终停止后复验回执 `503 → 200`、只应用一次和 Android 待发队列清空。
- `:app:assembleDebug :app:testDebugUnitTest` 通过，14 个套件共 154 项，含上述 HTTPS 联调。本地联调记录在 `.artifacts/android-worker-phase4-claude-20261201/interop/verification-20261201-03`。
- Worker 报告工具尚未接入。待验证项包括蜂窝网络经 Tailscale 的真机联调、进程回收后的在途任务对账、逐会话撤权和系统安全界面网关。

## 2026-12-02 进程回收后的 Worker 对账

- **共享协议**。新增能力常量 `session-inspect`（`NODE_CAPABILITY_SESSION_INSPECT`）。会话检查沿用已有的 `session.inspect` 命令与 `session.inspected` 事件，协议版本不变。
- **Android 观察解码**。`session.inspected` 进入严格解码：信封与 `inspection.sessionId` 必须一致，角色必须是 `worker`，状态必须是协议已知的工作会话状态，回合号必须是大于零的安全整数，未知字段一律丢弃不转发。`found:false` 只保留 `sessionId` 与 `found`。
- **传输层绑定**。每次检查都登记一条未决问题，绑定「命令幂等键 + 规范 sessionId + 当前租约」。未被问过的应答、跨会话的应答、租约已失效的应答一律在发布或改动会话记录之前被拒；同一应答重复到达按同一事实处理，只发布一次。问题有界存活，命令被拒、流断开、节点换 boot 或等待超时都按「结果未知」结算，绝不当作 Worker 已消失。
- 控制面持久记录 Android 节点的 `bootId` 和未完成对账标记。收到新进程注册才启动恢复对账。检查超时保留待办，节点下次报告在线时重查；同一进程普通断线保留原回合。已发往新进程的派工跳过旧进程对账。
- 控制面收到匹配租约、请求和会话的缺失结果后，复核派工和会话代际，将丢失的 Worker 标记失败并记录工单投递错误，清除回合状态。旧会话的消息及令牌交换被拒，工单可通过显式重试开始新派工。离线停止经检查确认后清除 `stopPending`、`stopFailure` 和待确认停止记录，并保留操作者的手工停止。
- 本机 HTTPS 联调使用真实控制面和两个独立的 Kotlin JVM 进程，模型使用测试夹具。网络断开再重连时，原回合仍在运行。强制结束第一个进程后，新进程确认旧任务缺失，控制台标记失败，离线停止得到确认。新进程原样重投旧进程已落盘的回执，HTTP 从 503 恢复为 200，控制面只持有一条回执，待确认停止为零。联调记录在 `.artifacts/android-worker-recovery-20261201/interop/verification-03`。
- TypeScript 类型检查与 6 个文件中的 61 项回归通过。Android `:app:assembleDebug :app:testDebugUnitTest` 通过，16 个套件共 168 项，含双进程联调。调试 APK v2 签名通过，SHA-256 为 `2E07A1F9F862E0DF1FD5EC6144874E36CBDE70ABE2121094224EFD40852439CD`。
- ADB 未检测到手机。蜂窝网络经 Tailscale 的整机任务恢复、Android 前台服务限额触发，以及真实模型仍待物理设备验收。

## 2026-12-02 可安装验收包与原生 Worker 补全

- 已连接 `control_report` 的持久待发箱、同内容确认和凭据重新交换。稳定调用键来自 Runtime 实际回合和工具调用，短期凭据只留在内存。本机逐会话撤权在接收派工、开始回合、执行报告工具和重投时检查。归档先写终局回执再确认，控制面运行时权限变更可收窄当前 Worker 的权限。
- 本地任务调试入口使用应用私有的持久策略存储。预授权触发器仅从受信规则读取输入与授权，系统定时接线尚未接入。已实现包名、UID、签名和窗口层级守卫及对抗用例，首版依照 ADR-A02 未注册无障碍操作服务。
- r2 的 Android 调试构建与 30 个 JVM 套件通过，共 344 项。TypeScript 类型检查和 6 个定向文件的 61 项回归通过。另用真实控制面、Kotlin 出站传输和 Kotlin Agent Runtime 执行本机 TLS 回放，注册、派工、报告确认、中断后继续、同实例重连、停止回执重投六步全部通过。模型为测试夹具，联机记录见 `.artifacts/android-phase4-completion-20261202/interop/verification-04`。
- 验收 APK 的独立包名为 `superagent.android.acceptance`，r2 版只有「节点验收」一个可用启动入口，重试时显示连接细节。APK v2 签名通过，SHA-256 `7743530FA07B7A0883DFFE457E45DEEA9C9AB95CF79F2234054CFF184200F776`。Windows 在 Tailnet 地址启动隔离验收服务，主机经该地址查询 HTTPS 状态返回 200。连接同一 Tailnet 的一加可回 Tailscale ping，已有 8443 规则对该手机与监听进程生效。手机首次尝试报告主机状态不可达，控制面还未收到节点注册。实际切网、长时锁屏、Doze、系统回收、前台服务配额及真实模型另验。 [手机验收说明](../../../tooling/android-native/TAILNET-ACCEPTANCE.zh-CN.md)

## 2026-12-03 手机网络排查

手机验收页报告 `SocketTimeoutException`，同一移动网络下手机浏览器也无法访问验收端口。Windows 侧 Tailscale TSMP 能到该手机，35 秒 Tailscale 抓包未观察到该手机发往主机 8443 的 TCP SYN。另以普通 Windows 进程启动同地址验收服务，主机验证 HTTPS 状态响应为 200。新增首个外部 Tailnet TCP 连接及首个成功鉴权状态查询的记录点，等待手机重新接入取证。 [手机验收说明](../../../tooling/android-native/TAILNET-ACCEPTANCE.zh-CN.md)

## 2026-12-03 一加真机验收

- r3 在一加 13 上通过覆盖升级、通知授权、验收页面截图，以及点「停止验收」后使用新码重开。两轮之间未清除应用数据。调试验收只清理本轮写入的节点和测试模型，保留无关配置。
- 蜂窝数据经 Tailscale 已观察到真机注册、派工、真实 Kotlin Runtime 完成回合和 `control_report`。首次中断测试与设备的回合启动事件相撞，已调整验收步骤等待控制面收到启动事件。后续蜂窝复验在首个模型请求已收到主机 HTTP 200 后失去状态查询，电脑到该手机的 Tailnet ping 同时超时，故蜂窝链路还未跑完六项。
- 同一台真机使用独立的 ADB USB 回环，控制面和 Kotlin 节点与模型夹具跑完注册、派工、报告、中断第 3 回合后执行第 4 回合、断流重连和停止回执重投。控制面记录一条业务报告、一条终局回执，待确认停止为零。记录见 `.artifacts/android-phase4-completion-20261202/usb-device-r3/run-o2FAeY/evidence.jsonl`。
- r4 复验完成。以一加 13、关闭 Wi-Fi、开启移动数据及 Tailscale 跑完相同六步。控制面记录一条业务报告、一条终局回执，待确认停止为零。设备端节点已停止，本轮节点和模型配置均已清理。Android 346 项回归通过。结果取证后经 ADB 卸载临时验收包并确认包已移除、USB 转发已清空。记录与手机截图见 `.artifacts/android-phase4-completion-20261202/tailnet-device-r4-final/run-V3YQ06`。使用测试模型，实际切网、长时锁屏、系统回收、前台服务限额和真实模型继续单独验收。

## 2026-12-03 本地定时触发与恢复验收准备

- 原生 `JobScheduler` 接入无界面的本地任务入口。应用预先提供固定规则，系统任务只传执行编号和规则版本。执行前持久认领，规则变更或撤回后拒绝旧任务，已认领任务因进程中断丢失时记录结果未知。用已配置模型的任务等待网络条件，调试入口使用离线测试模型。调试测试可以通过 ADB 的 `trigger-schedule`、`trigger-status` 和 `trigger-cancel` 重复运行。
- 主机恢复回放使用真实控制面、两次独立 JVM 进程启动和 Kotlin HTTPS 模型客户端。活动回合同进程断流后仍存在。杀掉第一个 JVM 后，新进程确认丢失的 Worker，离线停止完成对账，旧进程回执字节一致且只入库一次，HTTP 503 后重投得到 200。回放记录见 `.artifacts/android-phase4-device-recovery-20261203/host-verification-02`。
- 已准备 USB 真机恢复驱动，见 `.artifacts/android-phase4-device-recovery-20261203/interop/README.md`。本轮依用户要求仅在电脑验证，Android 定时器实际触发与系统自动拉起仍待真机取证。定时触发配置的完整用户界面按计划排在 Phase 6。
- r5 `versionCode=5` 的 Android 构建和 352 项常规 JVM 回归通过。独立 APK v2 签名核验通过，SHA-256 为 `EF40042E490A48DD300D183E40AD21DF55CE45B8904A2C5A11CB4B5A3F29C03B`。

## 2026-12-03 真机恢复驱动的主机复验

- 恢复驱动在发起进程终止前，要求进程名与验收包完全一致。若等待窗口内没有出现新 PID，驱动返回状态 `3`，控制面测试提前收工。手动启动有独立结果。已在模拟 ADB 下核对自动重建、未观察到重建、手动重建、端口冲突、PID 指向其它包和连接被拒六种路径，验证测试只回收自己创建的转发和配置。
- 控制面与 Kotlin 节点复跑了两个主机用例。出现新进程时对账通过，旧回执仍以原字节在 `503 → 200` 后入库一次。模拟驱动未发现新进程时，控制面按预期退出。依据见 `.artifacts/android-phase4-device-recovery-20261203/heartbeat-host-success` 与 `heartbeat-host-no-restart`。r5 APK 已复核散列。Android 系统自动拉起和定时任务实际触发仍需真机验收。
