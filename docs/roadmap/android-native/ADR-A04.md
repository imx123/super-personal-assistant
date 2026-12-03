# ADR-A04：手机侧的状态、备份与恢复

> **状态**：2026-11-29 已确认 App 自管备份保留待发回执、本地候选、离线待提交意图。其他逐类范围与备份实现待确认或交付。
> **适用分支**：`feat/android-worker`（工作树 `C:/Users/Max/.codex/worktrees/android-worker/superagent`），基线 SHA `4be0a2bd2924ee17a39a3be15a91932f136373c0`
> **上位依据**：[Phase 5 三域记忆契约](../../023-phase5-memory-contract.zh-CN.md)（尤其 §0.2 的 D4、§1.5 五类对象、§8 ADR-2/ADR-4）、[已批准的 Phase 5 补充规范](../NEXT_PHASE5_MEMORY_SUPPLEMENT_v1.0.md) §1.2、[控制面内核](../../010-control-plane-kernel.zh-CN.md)、[节点协议](../../009-node-protocol.zh-CN.md)、[多节点部署与离线恢复](../../026-multi-node.zh-CN.md)
> **本文件的效力**：记录已批准的范围和待裁决边界。正式备份实现按 v1.4.1 留到 Phase 8。见 [Phase 4 决策](PHASE4-DECISIONS.zh-CN.md)。
>
> **证据分层**：同 [ADR-A01](ADR-A01.md) §开头的表。**【仓库已核对】**附 `路径:行号`；**【未确认】**表示尚无一手证据；**【Phase 0 已核对】**表示来自 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`，Git 忽略）。

---

## 1. 背景与范围

### 1.1 本 ADR 解决的问题

手机节点上会**存在本地状态**。本 ADR 只回答五件事：

1. **手机本地有什么、没有什么**，以及「本地状态」与「控制面状态」的分工。
2. **备份**：控制面已有 D4「同一原子快照组」硬约束；手机侧要不要有对应的东西，如果有，它是什么。
3. **令牌隔离**：控制面与手机各自的凭据分别是什么、存在哪、能不能互相顶替。
4. **候选 / 授权 / 离线意图 / 运行记录**这几类状态在手机侧要不要有，以及**过期与对账**如何确定。
5. **备份边界**：哪些本地数据进备份、备份由谁做、恢复后如何与控制面重新对账——**这是本 ADR 的裁决事项**（Q-4.2），不是别的 ADR 可以提前替它写死的结论。

**一条必须先说的口径**：**§3.1 与 §3.2 都还没有被裁决。** 因此任何把结论提前概括成「手机只存待发箱 + 凭据」的说法**不成立**：v1.4.1 §10.2 已经列出手机侧**预期存在**的多套持久化——本地权限策略状态与待同步变更日志、本地任务运行记录（若批准持久化）、本地候选暂存、已审核记忆下行副本（若 A03 获批）、本地检索索引；§8.3 又规定了 **Pull-only** 的已审核记忆下行与 **FTS5** 检索基线。这些都是**已经期待存在的本地数据**，不能一笔勾销。

本 ADR **不**回答：节点身份与拓扑（[ADR-A01](ADR-A01.md)）、手机侧授权语义（[ADR-A02](ADR-A02.md)）、工程布局（[ADR-A05](ADR-A05.md)）。

### 1.2 一条必须先说的仓库事实：控制面**没有**备份实现 【仓库已核对】

D4 那条硬约束的原话是（`docs/roadmap/NEXT_PHASE5_MEMORY_SUPPLEMENT_v1.0.md:36`）：

> 持久事件历史表（`event_history_index`）与长期记忆表族（`memory_candidates`、`long_term_memories`、`memory_maintenance_runs`）可置于不受裁剪策略影响的独立 SQLite 库（如 `SUPERAGENT_MEMORY_DB`）或控制面持久库中；**备份与回滚脚本必须将其与 `control.sqlite` 作为同一原子快照组处理**，防止回滚后记忆的来源 `ticketId` / `assignmentId` 变成悬空引用。

而 `docs/023-phase5-memory-contract.zh-CN.md:46` 明确它是**要求**不是**选项**：「D4 不是待决策项。……这条是**要求**，不是**选项**。」

**但是**：

| 检索 | 结果 |
| --- | --- |
| `src/`、`docs/`、`scripts/`、`README.md`、`SETUP.md` 里 `VACUUM INTO` / `.backup` / `sqlite3` / `wal_checkpoint` | **零命中** |
| `scripts/` 目录内容 | 只有 `scripts/dsh-superagent` 一个文件（`package.json` 的 `bin` 入口） |
| `package.json` 的 `scripts` | `build` / `prepare` / `prepack` / `typecheck` / `test` / `control` / `node` / `check`——**没有 backup / restore** |
| `tests/` | 有 `migration.spec.ts`，**没有任何 backup 形状的测试** |

也就是说：**D4 是一条挂在「尚不存在的备份与回滚脚本」上的要求。**

仓库当前的代偿是**架构性**而不是**流程性**的：ADR-4 的方案 B 把每一张记忆/历史表都放进 `control.sqlite` 这**同一个文件**，因此「朴素地复制这个文件」本身就是原子的（`docs/023-phase5-memory-contract.zh-CN.md:1005`、`:1009`；代码注释见 `src/control/control-plane.ts:2392`、`:2462`、`src/memory/memory-manager.ts:89`）。而唯一在仓库里的备份指引是**人工操作步骤**：

- `docs/015-node-deployment.zh-CN.md:253`：备份 `SUPERAGENT_CONTROL_DB`（连同同目录的 `-wal`/`-shm`，如果有）到数据库目录之外。
- `docs/015-node-deployment.zh-CN.md:257`：回滚 = 停控制面 → 恢复备份的数据库 → 切回旧提交并重建 → 启动。**没有备份就无法回滚被新版本迁移过的库。**
- `docs/006-deployment.md:251`：被新版本迁移过的库**打不开**于旧版本，因此回滚必须依赖升级前的备份。

**这条事实对本 ADR 的直接影响**：手机侧的备份**不能**建立在「控制面会有备份脚本」这个假设上，因为那个脚本现在不存在。手机侧的备份要么自己解决，要么明确不承担。

### 1.3 「canonical」这个词在本 ADR 里的意思

任务要求区分「本地任务 vs canonical」。仓库里没有名为 canonical 的概念（`src/` 里 `canonical` 的命中是「规范化」与 realpath 规范化，见 `src/node/workspace-resolver.ts:105`、`src/core/engine.ts:250`）。本 ADR **自行定义**：

> **canonical 事实** = 控制面自己库里持有的那条记录。它是唯一权威：工单、派工、报告、验收、停止、授权申请单都在控制面那里（`docs/023-phase5-memory-contract.zh-CN.md:64-72` 的域模型表清单）。
>
> **本地事实** = 手机本地持有的、关于「这台设备现在怎样」的记录。它是**派生**的，不是权威。

这条定义与仓库既有纪律一致：**控制面是唯一业务写入方；节点不能写 Ticket、Project、Assignment 或 Memory**（`docs/009-node-protocol.zh-CN.md:14`）。节点**没有自己的业务数据库**（`src/node/outbox.ts:4-7`）。

---

## 2. 原有契约（必须遵守的部分）

### 2.1 控制面侧已有的状态分层 【仓库已核对】

| 对象 | 存在哪 | 性质 |
| --- | --- | --- |
| **Live State** | **只在内存**：`overview()`、`NodeResolver.getLiveNodeSnapshots()` | 「不是记录，不进任何长期存储，不触发模型」（`docs/023-phase5-memory-contract.zh-CN.md:166`）；代码：`src/memory/live-state.ts:5-8`、`:287`（「a pure projection over the host's records: it reads them, decides what the caller may see, and hands back the facts. **It never writes, never asks the node anything and never calls a model.**」） |
| **Project Profile / Ticket / Assignment** | `control.sqlite` 的 `project` / `ticket` / `kv['control/session:*']` | 权威 |
| **Durable Event History** | `control.sqlite` 的 `event_history_index`（`src/memory/event-history.ts:79-97`） | 不按行数或天数裁剪；**未经批准不自动删除**（`docs/023-phase5-memory-contract.zh-CN.md:630`） |
| **Long-term Memory** | `control.sqlite` 的 `memory_candidates` / `long_term_memories` / `memory_conflicts`（`src/memory/memory-service.ts:148-227`） | 权威 |
| **Project Memo** | `console.sqlite` 的 `project_memory` | 手工便签，**不是**长期记忆（`docs/023-phase5-memory-contract.zh-CN.md:168`） |
| **控制台短期日志** | `console.sqlite` 的 `event_log` | **被裁剪**（20000 行 / 7 天，`src/control/console-store.ts:325`、`:327`） |

### 2.2 控制面侧已有的三类「未决状态」 【仓库已核对】

本 ADR 要在手机侧对应的，正是这三类。它们在仓库里都已经**有位置、有状态机、有过期口径**。

#### (a) 候选（memory candidates）

| 事实 | 位置 |
| --- | --- |
| 表 `memory_candidates` | `src/memory/memory-service.ts:148-177` |
| 状态词表 | `src/memory/memory-service.ts:63-73`：`queued` / `reviewing` / `active` / `duplicate` / `superseded` / `conflict_pending` / `pending_human_confirm` / `expired_candidate` / `needs_reverify` / `rejected` |
| 保留期 | `MEMORY_CANDIDATE_RETENTION_DAYS = 30`（`src/memory/memory-service.ts:106`） |
| 过期动作 | `expireStaleCandidates()` 把 `queued`/`pending_human_confirm` 且 `expires_at` 已过的行写成 `expired_candidate`，**一个事务内**（`src/memory/memory-service.ts:1185-1198`）；不删审计痕迹（`docs/023-phase5-memory-contract.zh-CN.md:627`） |
| 人工确认的不可绕过 | 等待人工确认的候选**只有人能决定**，管理器不得通过/归并/版本更替/挂起冲突（`docs/024-phase5-memory-manager.zh-CN.md:670`） |

#### (b) 授权申请单（human authorization applications）

| 事实 | 位置 |
| --- | --- |
| 表 `denial_authorization_applications` | `src/control/denial-escalator.ts:566-582` |
| 一次审查一张单 | `applicationId = 'denial-auth-' + sha256(review.noticeId).slice(0,32)`，`INSERT OR IGNORE`（`src/control/denial-escalator.ts:1610-1625`） |
| 状态 | `pending` → `acknowledged` / `declined`（`src/control/denial-escalator.ts:1637-1650`） |
| **零授权变化** | 「**The decision is a record and nothing else**: it grants no capability, widens no Mandate, changes no role's tool list and repeats no refused call.」（`src/control/denial-escalator.ts:1639-1642`；同义中文见 `docs/022-phase4-coordination-architecture.zh-CN.md:103`） |

#### (c) 离线意图（pending stop / 不可达投递）

| 事实 | 位置 |
| --- | --- |
| 权威事实（持久） | `ticket.stopPending` / `ticket.stopFailure`，写在 `ticket.value` 里，与 Assignment 结束**同一事务**（`src/core/model.ts:585-593`、`src/core/tickets.ts:380-382`） |
| 等待表 | `pending_node_stops (ticket_id, assignment_id, node_id, backend_id, session_id, requested_at)`（`src/control/pending-stops.ts:24-32`），住在 `control.sqlite` |
| 等待的语义 | 「**在节点确认之前，恢复、消息、重建、改派都拒绝**」（`docs/026-multi-node.zh-CN.md:275`）；「等待期间节点『在线但没回答』的状态**永远不算**停止」（`:280`） |
| 不可达投递 | `coordination_deliveries.status = 'blocked_node_unavailable'`，属 `REOPENABLE_STATUSES`（`src/control/delivery-outbox.ts:99`、`:427-428`） |
| 离线巡检 | `memory_maintenance_runs.state = 'skipped_offline'`，**绝不记 `succeeded`**（`src/control/control-plane.ts:11475-11477`；不变量 I12，`docs/023-phase5-memory-contract.zh-CN.md:690`） |

**已知的两处过期口径不一致**（本 ADR 要在手机侧避免重犯）：

- 投递有消息寿命：默认 7 天（`DEFAULT_DELIVERY_TTL_MS`，`src/control/delivery-outbox.ts:452`），过期是**关闭**而不是删除（`docs/023-phase5-memory-contract.zh-CN.md:81`）。
- **`pending_node_stops` 没有过期**：`src/control/pending-stops.ts` 与 `src/control/reconcile.ts` 里检索不到任何 `expire`/`expires`。一个待确认的停止会**无限期**等待。

### 2.3 节点侧已有的持久化边界 【仓库已核对】

节点**没有业务数据库**，只有自己的目录（`src/node/outbox.ts:4-7`）。它本地只持久化两样：

1. **待发箱** `<dataDir>/outbox/<32位十六进制>.json`，死信在 `dead-letter/`（`src/node/outbox.ts:171-177`、`:253-260`）；
2. **DSH 自己的会话存储**（属 DSH 宿主，不属 Superagent）。

明确**不**持久化：任何凭据（`src/node/outbox.ts:18-21`）、会话注册表（`src/node/node-sessions.ts:131-132`）、工单/派工/项目状态。

待发箱的工程性质（Android 侧要复刻的正是这些）：

| 性质 | 实现 | 位置 |
| --- | --- | --- |
| 文件是真相，不是内存 | 「**The file is the truth, not the memory.**」 | `src/node/outbox.ts:9` |
| 原子发布 | 临时文件 → `fsyncSync` → `renameSync` | `src/node/outbox.ts:555-570` |
| 投递键 = 文件名 | `sha256(JSON([nodeId,ticketId,assignmentId,callKey]))[:32]` | `src/node/outbox.ts:205-210`、`:177` |
| 名字不可能跑出目录 | 文件名是一串摘要 | `src/node/outbox.ts:11-17` |
| 无限次重试 + 有界退避 | `maxAttempts = Infinity`；2 s 起、60 s 封顶 | `src/node/outbox.ts:165-169`、`:459-462` |
| 单飞 | 每条目一把占用锁 + 整个 outbox 一把 drain 锁 | `src/node/outbox.ts:245`、`:306-318`、`:398-404` |
| 永久拒绝进死信 | 400/403/409 → `dead-letter/` 并写下原因 | `src/node/outbox-drain.ts:142-162`、`src/node/outbox.ts:481-486` |
| 条目里没有凭据 | 「**No credential is ever written down.**」 | `src/node/outbox.ts:18-21` |

### 2.4 令牌与凭据 【仓库已核对】

| 凭据 | 事实 | 位置 |
| --- | --- | --- |
| 操作员 token | **必填**环境变量 `SUPERAGENT_CONTROL_TOKEN`；**它同时就是 Session Token 的 HMAC 密钥** | `src/control/start.ts:367` → `:429`（`secret: token`）→ `src/control/control-plane.ts:706`、`:12152` |
| Session Token | HMAC-SHA256，claims `sid/pid/aid/role/backend/tv/nodeId/iat/exp`；TTL 默认 3600 s；refresh 额外接受 300 s 宽限 | `src/shared/session-token.ts:15-36`、`:80-82`；`src/control/control-plane.ts:12152-12153` |
| Session Token **不落盘** | 「token 本身不写入 `SessionRecord`（只持久化 `tokenVersion`），也不写日志」 | `docs/009-node-protocol.zh-CN.md:96`；`src/shared/protocol.ts:173-179` |
| 节点连接密钥 | 每节点一个，**不集中托管**；常量时间比较，长度不同直接拒 | `src/control/node-credential.ts:1-12`、`:29-49`；`docs/026-multi-node.zh-CN.md:47` |
| 节点密钥只在环境变量 | 「节点清单带着连接密钥，所以它**只从环境变量读**，不写进控制台的部署配置」 | `docs/026-multi-node.zh-CN.md:61-63`；`src/control/node-registry.ts:59` |
| 部署文件里的凭据 | 控制台写的部署文件含凭据，目录 `0700`、文件 `0600`、原子改名；HTTP 视图**只回「是否已设置」的布尔**，不回值 | `src/shared/deployment.ts:136-143`、`:122` |
| 浏览器侧 | 操作员密钥只在**标签页级 `sessionStorage`**，不写 `localStorage`、不进 URL | `docs/010-control-plane-kernel.zh-CN.md:178`；`src/console/api.ts:1111-1129` |
| 节点把自己的密钥用于续期 | `POST /v1/nodes/token/exchange` 只认**这台节点自己的连接密钥** | `docs/026-multi-node.zh-CN.md:222-231`；`src/control/node-token-exchange.ts:83-86` |

### 2.5 脱敏的两档 【仓库已核对】

| 函数 | 行为 | 位置 |
| --- | --- | --- |
| `redactCredentials(text)` | 抹凭据（Authorization 头、凭据形状的名字、已知 token 格式、URL userinfo）；**保留绝对路径与 query 值** | `src/infra/redact.ts:65-79` |
| `redact(text)` | `redactCredentials` **加上** query 值、`file:` URL、Windows 盘符路径、POSIX 绝对路径 | `src/infra/redact.ts:86-92` |

审计行用 `redactCredentials`（路径保留，因为路径是操作员要读的位置，`src/control/console-audit.ts:57`）；**长期记忆正文用 `redact`**（路径也要抹，因为跨项目跨机器复用的记忆里路径是泄漏面，`src/memory/memory-service.ts:53`、不变量 I10，`docs/023-phase5-memory-contract.zh-CN.md:687`）。

---

## 3. 候选方案

### 3.1 维度一：手机本地到底存什么

#### 方案 A（推荐）：手机持久化**获批的本地数据集合**，但**不持有 canonical 业务权威** 【待批准】

手机本地持久化的是下面这一组**已经期待存在**的数据（v1.4.1 §10.2、§8.3）：

| 类 | 内容 | 依据 |
| --- | --- | --- |
| **待发箱（Outbox）** | 尚未被控制面收下的 Worker 报告与终局回执。条目保存投递键、非秘密元数据及 payload 引用，引用与私有正文原子保持一致 | v1.4.1 §10.2；投递键和重试参考 `src/node/outbox.ts` |
| **本地候选暂存** | 手机产生、尚未提交审核的候选（含来源与幂等键） | v1.4.1 §10.2、§11 Phase 5 B；形状由 **ADR-A03** 定案（v1.4.1 §13） |
| **已审核记忆下行副本** | 控制面下发、Scope 允许本节点读取的**正式记忆**（Pull-only 对账所得） | v1.4.1 §8.3、§10.2；形状由 **ADR-A03** 定案（v1.4.1 §13） |
| **本地检索索引** | 上述副本的 **FTS5** 索引；**允许在恢复后从本地正式数据重建** | v1.4.1 §10.3 第 2 条；FTS5 是既定基线 |
| **本地权限策略状态 + 待同步变更日志** | 本机已生效的策略事实；待同步的权限变更记录（`change_id`、`origin_device_id`、`installation_epoch`、`base_revision`、设备内序） | v1.4.1 §6.4、§10.2；[ADR-A02](ADR-A02.md) §3.7.1 |
| **离线待提交意图** | 跨节点 / Project / Ticket 意图 + **稳定幂等键**；重连后用原键重试 | v1.4.1 §2.4 D；[ADR-A02](ADR-A02.md) §3.7.4 |
| **获批准的运行记录** | 本地任务运行记录（`localTaskId` / `localSessionId`），**若 A02 / A04 批准持久化** | v1.4.1 §10.2 |
| **Runtime Session／Event Store** | 首片使用内存方案。启用 Runtime 自带的 SQLite 会话或文件事件日志前，先裁决其独立所有权、保留期、备份和恢复序 | v1.4.1 §10.2；[Phase 4 决策](PHASE4-DECISIONS.zh-CN.md) |

**不在**手机持久化的：canonical Ticket / Assignment / Session 表、正式长期记忆的**权威副本**、授权申请单、**Live State**、任何**短期 token**。

**凭据另算**：长期凭据（节点身份密钥、远程模型凭据）按 [ADR-A01](ADR-A01.md) 的裁决由 **Keystore** 保护；短期 Session / 命令 / Node Token **一律只放内存**，不落盘（[ADR-A01](ADR-A01.md) §3.3.2）。

**因此「只存待发箱 + 凭据」不是本 ADR 的结论**，它是 Phase 1 早期版本的一个过时的概括：它漏掉了**本地候选**、**Pull-only 已审核缓存与 FTS5 索引**、**本地权限状态与待发变更**、**离线意图**与**获批准的运行记录**——这五类都在 v1.4.1 里已经期待存在。

**优点**

- **canonical 仍然单一**：业务事实只在控制面；手机侧新增的都是**派生数据**（下行的已审核副本、索引、本地派生状态），**不构成第二份权威**（`docs/009-node-protocol.zh-CN.md:14`）。
- 与桌面节点的纪律**在关键两条上一致**：「不持业务权威」与「不落凭据」（`src/node/outbox.ts:4-7`、`:18-21`、`src/node/node-sessions.ts:131-132`）。
- **索引可重建**：FTS5 索引允许在恢复后从本地正式数据重建（v1.4.1 §10.3 第 2 条），因此索引不必进备份。
- 与 [ADR-A01](ADR-A01.md) §3.1.3 的兼容回退一致：旧控制面 + Android 的组合本来就是「不支持」的，手机状态少一点，组合失败的面积也小一点。

**代价**

- **本机产生的东西，重装即丢**：本地候选与离线意图在控制面**没有对应物**，重装后要用户重新表达；已审核记忆副本可重新拉取，索引可重建，运行记录与待发箱按各自规则处理。
- 手机离线时**看不到控制面的历史工单**（本地只有已下发的已审核记忆与本地运行记录）。
- 「手机上装个 App 就能查历史工单」这类需求**首版不满足**。这是真实的产品代价，本 ADR 如实记下。
- **备份边界变复杂了**：七类本地数据各有各的生命周期与敏感度，**备份范围必须逐类裁决**（Q-4.2），不能一句「待发箱 + 凭据」了事。

#### 方案 B：手机也存一份**只读的本地镜像**（工单 / 派工 / 报告摘要） 【待批准】

手机额外缓存工单、派工与报告的**摘要**，供离线查看。

**优点**：离线可查；体验好。

**代价**

- **引入「两份状态」**。手机上的副本何时与 canonical 一致？控制面改了工单状态、手机没收到怎么办？这正是 [ADR-A02](ADR-A02.md) 要处理的因果并发问题，但它在这里也会变成**数据一致性问题**。
- 需要一套**对账**机制（手机本地副本 vs canonical），而仓库里现成的对账器（`src/control/reconcile.ts`）是**单向**的（控制面问节点「你还活着吗」，`:125-126` 明确「节点协议没有会话枚举」），反向的「手机问控制面」需要新写。
- 手机副本里的内容必须过 `redact`（路径也要抹），否则一次备份泄漏就是一次路径泄漏。

#### 方案 C：手机存一份**完整**的本地业务库 【待批准】

手机有 SQLite，与控制面对等。

**优点**：离线能力强。

**代价**

- **与「控制面是唯一业务写入方」直接冲突**（`docs/009-node-protocol.zh-CN.md:14`）。手机变成第二个写入方，两边都可能有权威。
- 备份与回滚要处理**两个**权威源，复杂度是方案 B 的数倍。
- 与 §1.2「手机 Node 在 Android 原生层独立实现，管理方式独立」中的「独立」被误读成「各自一套业务库」的风险很高。**「独立」指的是运行时不共享宿主，不是各自持有业务权威。**

#### 3.1.4 汇总

| | A：获批的本地数据集合（不持 canonical） | B：再加一层只读镜像 | C：完整本地业务库 |
| --- | --- | --- | --- |
| 与既有纪律 | **在「不持权威 / 不落凭据」上一致** | 需新增对账 | **冲突** |
| canonical 唯一 | **是** | 否（副本） | 否（两个权威） |
| 需要备份协议 | **是（逐类裁决，Q-4.2）** | 是 | 是（且难） |
| 换机/重装成本 | 低（候选与意图需重新表达） | 中 | 高 |
| 离线可查历史 | 部分（已审核记忆 + 本地运行记录） | **是** | 是 |
| 建议 | **推荐** | 延后到有产品需求时 | **不推荐** |

### 3.2 维度二：控制面 D4 原子快照与手机独立恢复

#### 3.2.1 问题的形状

D4 要求的是**控制面侧**的备份纪律：记忆表族与 `control.sqlite` 必须作为**同一原子快照组**备份与回滚（`docs/roadmap/NEXT_PHASE5_MEMORY_SUPPLEMENT_v1.0.md:36`；`docs/023-phase5-memory-contract.zh-CN.md:46`、`:997`）。ADR-4 已裁决**首版放进 `control.sqlite`**（方案 B，`docs/023-phase5-memory-contract.zh-CN.md:1009`），备选（独立库 `SUPERAGENT_MEMORY_DB`）延后但**不豁免**该约束（同文件 `:1011`、`:1019`）。

而**控制面侧今天没有备份脚本**（§1.2）。

v1.4.1 §10.1 进一步要求：若本项目为手机接入及全网权限同步在控制面新增数据（`operator_explicit` 来源登记或处置记录、记忆候选接收 / 审核所需的持久化记录、全网权限同步的收敛状态 / 变更日志 / 冲突记录、相关幂等键 / 接收游标 / 审计元数据），**必须先核对 D4 的快照边界**，并把**所有会与记忆来源、候选或业务状态互相引用的数据**纳入同一原子快照组——**不得只备份新增表而遗漏其引用目标**（v1.4.1 §10.1、§10.3 第 1 条）。

手机侧的问题因此是：**「手机独立恢复」恢复的是什么？**

#### 方案 A（推荐）：手机的「恢复」= 从控制面**重建**，而不是从本地备份**还原** 【待批准】

手机的恢复流程：

```text
手机重装 / 换机 / 进程被杀
   ├─ 待发箱：文件还在 → 补交（控制面按去重表只记一次）
   ├─ 待发箱：没了（重装）→ 那几条报告永远丢了，控制面那边显示「未送达」
   └─ 凭据：用户重输（若裁决为只放内存）
控制面侧：工单 / 派工 / 记忆 / 审计 **一条不少**
```

**优点**

- **不需要定义任何跨设备的备份协议**。手机恢复 = 「重新注册 + 重新拉取」，而这两件事在节点协议里已经存在（注册是 `node.register` 命令 + `node.status` 事件，事实问一次是 `session.inspect`）。
- 与 D4 **不冲突**：D4 是**控制面**的备份纪律，手机不持有 canonical，所以手机不需要参与那个原子快照组。
- **明确说清楚丢了什么**：重装丢待发箱 = 那几条报告丢了。这与桌面节点待发箱在磁盘损坏时丢条目是同一类损失，仓库已经有对应机制（死信目录保留原因，`src/node/outbox.ts:481-486`）。

**代价**

- 重装后手机**看不到**历史（方案 A 的代价，§3.1.4）。
- 「手机丢了待发箱」这件事**没有自动补交的可能**——因为它没有副本。控制面会看到「工单 started 但没有 report」的状态。这是**如实呈现**，不是 bug。

#### 方案 B：手机有**自己的**备份（本地快照），恢复时回灌 【待批准】

手机定期把自己的本地文件打包成一个备份，恢复时解回。

**优点**：重装后待发箱可恢复。

**代价**

- **备份里含什么**需要逐一裁决。如果待发箱里有报告正文，那备份里就有报告正文——需要明确它是否过 `redact`。
- 备份**落在哪里**？应用私有目录（重装就没了，**白做**）还是外部存储（需要权限、需要考虑别的 App 能读）。
- **凭据绝不能进备份**：短期令牌**一律不落盘**（[ADR-A01](ADR-A01.md) §3.3.2）；长期凭据由 Keystore 保护，**不得**以明文进入备份。**必须写成一条可测的断言**（§6 V-4.4、V-4.17）。
- 这套东西**没有对应的桌面等价物**，是纯 Android 侧的新增维护面。

#### 方案 C：手机把备份**交给控制面**存 【待批准】

手机把快照 POST 给控制面，控制面代存。

**优点**：重装可恢复；备份位置统一。

**代价**

- **这会把手机从「无业务库」变成「有业务库」**——控制面里会多出一份手机状态的副本，等于绕回方案 B/C 的问题。
- 需要新增一条上传路由与一份新的存储位置，而控制面**今天连自己的备份都没有**（§1.2）——在一个没有备份能力的系统里加第二个被备份对象，是顺序颠倒。

#### 3.2.4 汇总与建议

| | A：从控制面重建 | B：手机本地备份（自管） | C：交给控制面存 |
| --- | --- | --- | --- |
| 需要新协议 | **否** | 否（可纯本地） | 是 |
| 与 D4 的关系 | **不参与**（手机不持 canonical） | 不参与 | **冲突**（手机副本进控制面备份组） |
| 重装可恢复本地候选 / 离线意图 | 否 | **是**（若这两类进备份） | 是 |
| 新增维护面 | **无** | 中 | 大 |
| 与 v1.4.1 §10.3 的关系 | **不满足**「Android 本地备份单独保证本机数据库、待同步队列和索引之间的一致性」 | **满足** | 满足（但引入新耦合） |
| 建议 | 仅适用于「不持任何本机生成数据」的极简形态 | **推荐**（作为待裁决方案） | **不推荐** |

App 自管备份采用 B，已确认范围及其余待决数据见 §3.2.5。

**一条必须说清的事实**：**备份目前不是当前源码已交付的东西。**

- **控制面侧没有备份实现**（§1.2 已核对：没有 `VACUUM INTO` / `.backup` / `sqlite3` 脚本，`package.json` 没有 backup / restore 脚本，没有 backup 形状的测试）。因此 D4 的原子快照组约束**目前尚无载体**。
- **手机侧同样没有**：本阶段不建库、不写备份脚本，本 ADR 只**裁决边界**。
- v1.4.1 §10.3 对 Android 的要求是「**单独**保证本机一致性」——它**不**要求与控制面组成跨设备原子快照；跨设备恢复通过 `change_id`、同步游标、`memory_id` 与 `installation_epoch` **重新对账**。

#### 3.2.5 备份范围逐类裁决（Q-4.2）

用户明确恢复 App 自管备份时，先隔离待发条目，重新认证并使用新 `installation_epoch` 或走重新注册，完成对账后才允许合规待办按原键重试。旧权限与旧代际不作为当前授权。

| 本地数据类 | 是否进备份 | 理由 | 恢复后怎么处理 |
| --- | --- | --- | --- |
| 待发箱（报告 / 终局回执） | **已确认纳入待发回执及所需 payload**，其他报告范围另行确认 | 备份保持投递键、引用和 payload 一致，排除凭据 | 对账后以原投递键补交，控制面去重（`src/control/inbound-report-dedup.ts:24`） |
| 本地候选暂存 | **已确认纳入** | 保留候选内容、可验证来源与原幂等键 | 对账后按 A03 的候选资格和原键重试，走现有审核 |
| 已审核记忆下行副本 | **待裁决** | 可从控制面重新拉取 | 重连后按 `memory_id` 清单**重新对账**；本地多出的 ID **物理删除**（v1.4.1 §8.3） |
| **FTS5 索引** | **不进** | 索引**允许在恢复后从本地正式数据重建**（v1.4.1 §10.3 第 2 条） | 重建 |
| 本地权限策略状态 + 待同步变更日志 | **待裁决** | 权限事实是**用户操作**的证据 | 恢复后**必须**按 `installation_epoch` 走**全量对账**，不得用旧状态覆盖其他设备的新操作（v1.4.1 §6.4 第 8 条） |
| 离线待提交意图 | **已确认纳入** | 保留显式用户意图及原幂等键 | 对账后仅对仍有效的意图用**原幂等键**重试 |
| 获批准的运行记录 | **待裁决** | 本机执行历史 | 按各自保留期处理 |
| Runtime Session／Event Store | **首片仅内存** | 如需持久化，先明确边界 | 启用前另行裁决 |
| **任何短期 token / 明文凭据** | **绝不进** | v1.4.1 §10.3 第 8 条、§0.19 | — |

**必须在文档里说清的一条**：**D4 的原子快照组约束覆盖控制面侧的全部引用对象，但不覆盖手机。** 它的原文针对的是「记忆表族与 `control.sqlite`」，两者都在控制面侧（`docs/roadmap/NEXT_PHASE5_MEMORY_SUPPLEMENT_v1.0.md:36`）。因此**控制面侧新增的权限同步数据、来源登记与候选记录，连同它们引用的对象，都必须纳入同一个控制面原子快照组**；手机若不持 canonical，就不在这个快照组里。**这不是对 D4 的放宽，而是 D4 本来就管不到它。**

### 3.3 维度三：令牌隔离

#### 3.3.1 控制面侧已经确立的隔离形状 【仓库已核对】

| 隔离 | 机制 | 位置 |
| --- | --- | --- |
| 操作员 token ≠ 节点凭据 | 「the operator's console token **is not a node credential at all**: the two live in different worlds and never stand in for one another」 | `src/control/node-credential.ts:8-11` |
| 节点 A 的密钥 ≠ 节点 B 的密钥 | 每节点自己的 token；一台泄露不打开其他节点 | `src/control/node-registry.ts:15-17`、`docs/026-multi-node.zh-CN.md:47` |
| viewer ≠ operator | 相同时**构造期直接抛错** | `src/control/server.ts:568-586`、`docs/016-control-plane-tls.zh-CN.md:23` |
| Session Token ≠ 操作员 token | `/v1/tools/*` **只**认 Session Token，操作员 token 在那里是 401 | `docs/010-control-plane-kernel.zh-CN.md:50` |
| Session Token 之间按角色隔离 | claims 带 `role` / `pid` / `aid`，工具上下文**只**从验证后的 token 取 | `docs/009-node-protocol.zh-CN.md:96`、`:102` |
| 令牌按代际 | `tv` 必须等于当前 `tokenVersion`；被取代的旧 token 401 | `docs/009-node-protocol.zh-CN.md:98`；`src/shared/session-token.ts:19-22` |
| 常量时间比较 | `timingSafeEqual`，长度不同直接拒 | `src/control/node-credential.ts:43-49`、`src/control/server.ts:127-131` |

#### 3.3.2 候选方案

**方案 A（推荐）：手机侧的令牌与控制面侧的令牌**完全分离**，且手机只持两类令牌 【待批准】

手机持有的令牌**只有两类**：

| 令牌 | 作用 | 存放 | 生命周期 |
| --- | --- | --- | --- |
| **节点连接密钥** | 证明「我是我这台节点」；用于 `/v1/nodes/token/exchange`、`/v1/nodes/reports/confirm`、`/v1/nodes/receipts` | **按 [ADR-A01](ADR-A01.md) Q-1.4 的裁决**（建议 Keystore 保护；若裁决为只放内存则进程存活期间有效） | 用户可随时轮换 |
| **Session Token** | 证明「我是我这个角色、这张工单」；用于 `/v1/tools/*` | **只放内存** | 默认 TTL 3600 s；靠 refresh 或 `token.exchange` 续期 |

**手机侧不持有、也不需要**：

- 控制面的**操作员 token**（它同时是 Session Token 的 HMAC 密钥，`src/control/start.ts:367`→`:429`）——**这是最重要的一条隔离**：手机拿到操作员 token 就能签发任意角色的 Session Token，等于拿到控制面的全部业务写权限。**因此操作员 token 绝不能出现在手机上。**
- 其它节点的连接密钥。
- viewer token。

**「令牌隔离」在手机侧的具体含义**：

1. 手机上的任何一个令牌**都不能**在控制面侧打开「操作员」身份或「另一个节点」的身份。
2. 手机上的令牌**不能落盘**：**短期令牌一律只放内存**（[ADR-A01](ADR-A01.md) §3.3.2），长期凭据按 [ADR-A01](ADR-A01.md) 的裁决由 **Keystore** 保护、**不得明文**。因此**手机备份里必然没有令牌**——这可以直接写成一条断言（§6 V-4.4）。
3. 节点的连接密钥与 Session Token **不共用**：节点密钥换 Session Token 走 `token.exchange`，那扇门**只认节点自己的密钥**（`src/control/node-token-exchange.ts:83-86`），且要逐项核对三个代际（同文件 `:168-193`）。
4. 控制面发来的 Session Token 是**不透明串**：节点不解析、不记录、不本地验签（节点没有 secret，`docs/009-node-protocol.zh-CN.md:22`）。Android 侧同理。

**方案 B：手机持有一台「手机专用控制面」的操作员 token 【待批准，不推荐】**

给手机一个受限的操作员 token，让它能直接调 `/v1/*`。

**代价**：这**彻底破坏**令牌隔离。操作员 token 就是 Session Token 的 HMAC 密钥（`src/control/start.ts:367`→`:429`），谁持有它谁就能签发任意角色的 Session Token，进而获得任意工单的写权限。仓库现有纪律里没有任何「受限操作员」这种东西——viewer 是唯一的只读降级（`docs/016-control-plane-tls.zh-CN.md:17`）。

**明确不推荐。**

**方案 C：手机持有一个「手机作用域的节点密钥」，控制面按节点粒度授权 【待批准】**

这其实就是方案 A——节点密钥**天然**是节点粒度的。区别只在 §3.2 的令牌是否共用。本 ADR 记一笔：节点密钥已经是「一台机器一个」的粒度，**不需要**再发明一套手机专属的凭据体系。

#### 3.3.3 「不备份 AI 临时权限或 Live State」

这两条要分开看。

**Live State：本来就不在任何备份里。**

它是**只在内存**的投影：「it is written to no store, it triggers no model, it starts no Session and it sends no command to the node」（`src/memory/live-state.ts:5-8`；`src/control/live-state.ts:287` 同义）。不变量 I16（`docs/023-phase5-memory-contract.zh-CN.md:694`）。所以「不备份 Live State」在控制面侧**已经是事实**，不需要新增纪律；在手机侧同样成立——手机若持方案 A 的状态，本来就没有 Live State 可备份。

**「AI 临时权限」：这个词在本仓库没有直接对应物 【未确认】**

最接近的三样东西：

| 候选 | 是什么 | 是不是「临时权限」 | 位置 |
| --- | --- | --- | --- |
| **Session Token** | 短期工具凭据 | 是——短期、可轮换、不持久 | `src/shared/session-token.ts:15-36` |
| **`tokenVersion`** | 凭据代际；refresh 时自增并持久化 | 是它的**元数据**，不是权限本身 | `src/shared/protocol.ts:173-179` |
| **`permission.set` 命令 / `RoleProfile.permission`** | 角色档案里的权限档（`read-only` / `workspace-write`） | **不是临时的**——它是角色的既定能力集 | `src/control/roles.ts:72`、`:107`、`:237` |
| **人工授权申请单** | 一条**记录**，不授予任何权限 | 不是权限 | `src/control/denial-escalator.ts:1639-1642` |

**因此本 ADR 的裁决口径是**：

1. **Session Token 绝不进任何备份**。理由现成：仓库已经规定 token 不写 `SessionRecord`、不写日志（`docs/009-node-protocol.zh-CN.md:96`）。备份是另一种「写下来」，所以同一条纪律延伸过去。
2. **`tokenVersion` 可以进备份**。它不是权限，是代际计数；控制面侧它本来就在 `control.sqlite` 里（`src/shared/protocol.ts:173-179`），且它是**撤销**的载体（revoke 时 `tokenVersion += 2`，`src/control/control-plane.ts:9890`）——**丢掉它会让一次撤销失效**，所以它必须保留。
3. **角色的权限档（`RoleProfile.permission`）不是临时权限**，它由控制面在每次 ensure 时下发（`docs/009-node-protocol.zh-CN.md:25`），手机侧不持久化它；**即使持久化了，它也不是「AI 的临时权限」**。
4. **人工授权申请单的状态**（`pending` / `acknowledged` / `declined`）**属于 canonical**，在控制面侧；手机侧不持有。

**一条必须点明的边界**：控制面在 `revokeSession` 时把 `tokenVersion` **+2**（不是 +1），并且**先记撤销再停会话**（`src/control/control-plane.ts:9890-9905`）。手机侧若缓存了「我上次拿到的 token 的 tv」，**不得**用这个缓存去判断「我现在还有权限」——权限的判断必须回到控制面。这是 [ADR-A02](ADR-A02.md) 要处理的撤权语义的一部分。

### 3.4 维度四：候选 / 授权 / 离线意图状态与过期对账

本节要回答三件事：**手机侧要不要有这三类状态**、**如果有，过期口径是什么**、**对账怎么做**。

#### 3.4.1 手机侧要不要有？——**要有「暂存与队列」，不要「权威」**

三类状态的**权威全在控制面**；但这**不等于**手机侧一样都不存。手机侧存的是**本机产生的、尚未被控制面接收的暂存与队列**（v1.4.1 §10.2）：

| 状态 | 权威位置 | 手机侧 |
| --- | --- | --- |
| 记忆候选 | `control.sqlite` 的 `memory_candidates`（`src/memory/memory-service.ts:148-177`） | **有本地候选暂存**（待提交，含来源与幂等键）；**不持有**任何已落库候选的权威副本 |
| 授权申请单 | `control.sqlite` 的 `denial_authorization_applications`（`src/control/denial-escalator.ts:566-582`） | **不持有**（可显示「有一条申请单在等人」，但那是 UI 读控制面的投影） |
| 离线意图（待确认停止） | `control.sqlite` 的 `pending_node_stops`（`src/control/pending-stops.ts:24-32`）+ `ticket.stopPending`（`src/core/model.ts:588-593`） | **只持有一个「我这边还有一条没确认的停止」的提示**（见下） |
| 离线意图（**跨节点任务**） | 控制面创建的 canonical Ticket / Assignment | **有本地待提交意图**（带**稳定幂等键**），是**队列**不是权威（[ADR-A02](ADR-A02.md) §3.7.4） |
| 本地权限状态与待同步变更 | 控制面的权限同步收敛状态（`change_id` 幂等记录） | **有**：本机已生效的策略事实 + 待同步的变更记录 |
| 已审核记忆下行副本 | `control.sqlite` 的 `long_term_memories`（`src/memory/memory-service.ts:148-227`） | **有**（Pull-only 对账所得的副本 + FTS5 索引），**不是**权威副本 |

**唯一需要在手机侧保留的「待确认停止」提示**：一条「我上报过停止、但还没收到确认」的本地标记。理由是 `pending_node_stops` 这张表**住在控制面**（`src/control/pending-stops.ts:63-66` 用的就是控制面的 `Store` 句柄），手机自己并不知道停没停成功。

但这条提示**不是授权状态**，它只是一个**待确认的提示**，因此：

- 它必须能被**丢弃**而不产生任何授权后果（手机丢了它，只意味着 UI 上少显示一条提示）；
- 它**绝不能**被用来判断「我可以继续跑」。

**跨节点待提交意图是另一回事**：它**必须**持久化（否则断网时用户表达的意图会丢），并且它带**稳定幂等键**，重连后用**原键**重试；它**不得**被当作 canonical 对象，也**不得**用来判断任何权限（[ADR-A02](ADR-A02.md) §3.7.4）。

#### 3.4.2 过期口径：三套口径必须对齐，不得各写一套

仓库里现在已经有**三套**不同的过期口径，且它们**互相不一致**：

| 状态 | 过期口径 | 位置 |
| --- | --- | --- |
| 记忆候选 | 保留 30 天；过期 → `expired_candidate`（**关闭，不删**） | `src/memory/memory-service.ts:106`、`:1185-1198` |
| 协调投递 | 消息寿命默认 7 天；过期 → **关闭**不删 | `src/control/delivery-outbox.ts:452`；`docs/023-phase5-memory-contract.zh-CN.md:81` |
| 待确认停止 | **没有过期**——无限期等待 | `src/control/pending-stops.ts`（无 `expire` 字段） |

**本 ADR 的裁决**【待批准】：**手机侧不引入第四套口径。** 手机侧若持有任何本地待确认状态，其过期规则**必须从控制面下发的事实推导**，不得自己写一个本地 TTL。具体地：

- 手机侧的「待确认停止」提示**没有自己的 TTL**——它只在控制面确认时消失，或者在控制面把该等待**关闭**时消失。控制面关闭等待的唯一途径是节点确认（`src/control/control-plane.ts:6778`）或等待被判定失效（派工被换、节点已确认、Ticket 不存在，`:6816-6852`）。
- 因此**手机侧的提示可能永久存在**——这与控制面侧 `pending_node_stops` 无过期的事实一致（`docs/026-multi-node.zh-CN.md:276`：「控制面重启也不丢」）。**宁可永久提示，不可假装已停。**
- 同理，手机侧的**本地候选暂存**、**待提交意图**与**待同步权限变更**都**不引入第四套本地 TTL**：候选按既有保留期口径从控制面事实推导；意图与权限变更按**幂等键与因果序**收敛（[ADR-A02](ADR-A02.md) §3.7.2、§3.7.4）。**不得**用本地超时偷偷丢弃一条用户还没确认的意图。

#### 3.4.3 对账：两个方向，两套机制

| 方向 | 谁问谁 | 已有机制 | 手机侧要不要新做 |
| --- | --- | --- | --- |
| 控制面 → 手机 | 控制面问「你还活着吗」「那份报告你收下了吗」「那个停止确认了吗」 | 心跳（默认 10 s，`src/control/control-plane.ts:3122-3136`）、`/v1/nodes/reports/confirm`（**只读不写**，`docs/026-multi-node.zh-CN.md:251-265`）、`retryPendingStops`（`:6816-6852`） | **否**（复用） |
| 手机 → 控制面 | 手机问「我上次的停止确认了吗」「我这张工单现在什么状态」 | **没有**。节点协议**没有**会话枚举（`src/control/reconcile.ts:125-126`：`RECONCILE_BOUNDARY` 明写「节点协议没有会话枚举：本次对账只覆盖本控制面自己创建并记录的会话」） | **是**（若采纳拓扑 A，手机需要一条拉取通道） |

**手机 → 控制面这条通道正是 [ADR-A01](ADR-A01.md) §3.2 拓扑 A 的一部分。** 因此本 ADR 不重新设计它，只规定它**能问什么、不能问什么**：

**能问（只读）**

| 问题 | 走哪条路 | 依据 |
| --- | --- | --- |
| 我那条停止确认了吗 | 控制面 `pending_node_stops` 里有没有我这条 + `ticket.stopPending` 是否清掉 | `src/control/pending-stops.ts:74-92`、`src/core/model.ts:588-593` |
| 我那张工单现在什么状态 | 工单是 canonical，手机读它的**投影** | `src/core/stage.ts:42`（`PmTicketStatus`） |
| 我那份报告收下了吗 | `POST /v1/nodes/reports/confirm`（**这扇门只读不写、不发令牌**） | `docs/026-multi-node.zh-CN.md:257-259` |

**不能问（越权）**

- 「替我把这条授权批了」——授权申请单的**决定权只在人**（`docs/024-phase5-memory-manager.zh-CN.md:670`）；而且那条决定**本身也不授予权限**（`src/control/denial-escalator.ts:1639-1642`）。
- 「替我把这条记忆落库」——记忆的写入只有 `Memory Service` 一处（`docs/023-phase5-memory-contract.zh-CN.md:1084`）。
- 「替我换个派工」——工单目标**不可改**（`docs/026-multi-node.zh-CN.md:117-128`）。
- 「告诉我别的工单」——作用域从会话自己证明的身份推导，**不从请求推导**（`docs/025-phase5-context-and-governance.zh-CN.md:51-59`）。

#### 3.4.4 「候选/授权/离线意图」的对照表 【待批准】

| 类别 | 手机侧存什么 | 过期口径 | 对账方向 |
| --- | --- | --- | --- |
| **候选（待提交）** | 本地候选暂存（正文 + 来源 + 幂等键）；**未审核候选不入索引** | **不引入本地 TTL**：按既有候选保留期口径（30 天，`src/memory/memory-service.ts:106`）从控制面事实推导 | 手机 → 控制面（提交）+ 控制面 → 手机（审核状态，只读） |
| **授权** | **无**（可显示「有一条申请单在等人」，但那是 UI 读控制面的投影） | 不适用 | 手机**只读**控制面的申请单列表 |
| **离线意图（跨节点任务）** | 待提交意图 + **稳定幂等键** | **无本地 TTL**；由幂等键与控制面的收敛事实决定，重连后**用原键重试** | 手机 → 控制面（提交）+ 控制面 → 手机（收敛状态） |
| **离线意图（待确认停止）** | 一条「待确认停止」的提示标记 | **无本地 TTL**；只随控制面的关闭而消失 | 手机 → 控制面（只读） |
| **本地权限状态 + 待同步变更** | 已生效策略事实 + 变更记录（`change_id` / `installation_epoch` / `base_revision` 等） | **不引入本地 TTL**；由**因果序**与控制面收敛版本判定（[ADR-A02](ADR-A02.md) §3.7.2） | 双向：全量对账 + 全网分发 |
| **已审核记忆副本 + FTS5 索引** | 下行副本 + 索引 | **不引入第四套口径**；以控制面的有效 `memory_id` 清单为准，本地多出的 ID **物理删除**（v1.4.1 §8.3） | 控制面 → 手机（Pull-only 对账） |

---

## 4. 对各端的影响

### 4.1 控制面（桌面）

| 影响项 | 内容 |
| --- | --- |
| D4 | **不变**。D4 是控制面侧的硬约束（`docs/023-phase5-memory-contract.zh-CN.md:46`）；手机若不持 canonical，就不在那个原子快照组里 |
| 新增表 | **无**。`pending_node_stops` / `memory_candidates` / `denial_authorization_applications` 已有 `node_id` / `backend_id` 列，Android 不需要新表（`src/control/pending-stops.ts:24-32`、`src/memory/memory-service.ts:171-172`、`src/control/denial-escalator.ts:566-582`） |
| 新的读路由 | 若采纳拓扑 A 的「手机 → 控制面」只读查询，需要**一条**新路由（建议挂在既有 `/v1/nodes/*` 命名空间下，用**节点自己的连接密钥**鉴权，与 `token/exchange`、`reports/confirm`、`receipts` 同级，`src/control/server.ts:630-638`） |
| 备份 | **本 ADR 不新增备份义务**，但如实记录：控制面侧今天**没有**备份实现（§1.2），D4 的约束因此**尚无载体**。这是**已知的缺口**，本 ADR 不掩盖它 |
| 审计 | 不需要新的 `AuditKind`；机器身份由 `node_id`/`backend_id` 承担（`src/control/console-audit.ts:14-15`） |

### 4.2 Android 节点（手机）

| 影响项 | 内容 |
| --- | --- |
| 本地存储 | 方案 A：**获批的本地数据集合**——待发箱、本地候选暂存、已审核记忆下行副本 + FTS5 索引、本地权限状态 + 待同步变更日志、离线待提交意图、获批准的运行记录（§3.1 方案 A）。待发箱的目录结构、原子发布、投递键、死信目录、单飞、无限重试 + 有界退避，全部对齐 `src/node/outbox.ts` |
| 不做的事 | 不建 canonical 的工单 / 派工 / 会话表；不建授权申请单表；不建平行 canonical 记忆库 |
| 备份 | **边界由本 ADR 裁决**（Q-4.2、§3.2.5）：逐类决定进 / 不进；FTS5 索引**不进**（可重建）；**任何短期 token / 明文凭据绝不进**。**备份实现本身当前源码尚未交付**（§1.2、§3.2.4） |
| 凭据 | 长期凭据按 [ADR-A01](ADR-A01.md) Q-1.4/Q-1.5 由 Keystore 保护；**短期令牌只放内存**；**绝不进备份** |
| 权限判断 | **不回本地**。任何「我还有权限吗」的判断都回控制面；本地缓存的 `tv` 不得用于授权判断（§3.3.3） |

### 4.3 桌面 DSH 节点

**零影响。** 桌面节点本来就是「只有待发箱」的形状（`src/node/outbox.ts:4-7`）。方案 A 只是让 Android 与它**同形**，不引入任何新概念。

**唯一要注意的**：桌面节点的 `dataDir` 默认 `<nodeRoot>/data`（`src/node/plugin.ts:103`），受 `SUPERAGENT_NODE_DATA_DIR` 覆盖；Android 侧的对应物是**应用私有目录**。两者的**安全性质相同**（应用私有目录在 Android 上是沙箱内的，其它 App 读不到），但**备份语义不同**——桌面节点的 `dataDir` 通常在**用户的备份范围之外**（节点根目录是专用服务账号目录），Android 的应用私有目录则**可能被系统云备份**。这是一个**必须处理的真实差异**，见 §5.3。

---

## 5. 迁移、兼容与回滚

### 5.1 迁移步骤（若获批）【待批准】

1. **不改任何现有表**。Android 的所有状态要么在既有表的既有列里（`node_id`/`backend_id`），要么在手机自己的待发箱里。
2. **新增的唯一东西**是「手机 → 控制面」的只读查询路由（§3.4.3），挂在 `/v1/nodes/*` 下，用节点自己的连接密钥鉴权。
3. **协议版本不动**（`NODE_PROTOCOL_VERSION = 1`，`src/shared/protocol.ts:14`）。新路由是 HTTP 路由不是协议命令，不影响节点协议。

### 5.2 兼容矩阵

| 场景 | 结果 |
| --- | --- |
| 新控制面 + Android 节点 | 正常（拓扑 A 的拉取通道 + 待发箱补交） |
| 新控制面 + 桌面 DSH 节点 | **完全不变** |
| 旧控制面 + Android 节点 | 不支持（[ADR-A01](ADR-A01.md) §3.1.3 方案 ii）。若将来推翻该裁决，则手机侧必须退回「不持任何状态」的形态以免出现两边都不认的状态 |
| 桌面节点回滚到旧版 | 不影响 Android（Android 的状态在手机本地；控制面侧的表结构没变） |

### 5.3 一个必须显式处理的差异：Android 的应用私有目录可能被系统云备份 【未确认 / 待批准】

Android 应用私有目录（`/data/data/<pkg>/`）默认**可能被系统的自动备份机制**纳入云备份。这与桌面节点根目录不同——桌面节点根目录是**专用服务账号目录**，通常不在任何备份策略里（`docs/015-node-deployment.zh-CN.md:76`）。

因此 Android 侧有一条**额外的硬要求**：

> **Android 节点必须把「系统自动备份」与「本 ADR 裁决的备份」分开处理**：要么关闭自身数据的自动备份（`android:allowBackup="false"` 或等价配置），由 App **自管**备份范围（§3.2.5）；要么保留自动备份，但用 `BackupAgent` / 数据提取规则**逐类排除**敏感数据。**两者都不允许**让系统把整包本地数据无差别搬走。

理由链：

1. 待发箱里有**报告正文**与**工单/派工标识**（`src/node/outbox.ts:56-95`）；本地候选暂存里有**候选正文**；待同步权限变更里有**用户操作的证据**。
2. 仓库对记忆正文的纪律是**连路径都要抹**（`redact`，`src/infra/redact.ts:86-92`）——即仓库认为「报告正文 + 路径」是敏感面。
3. 待发箱的纪律是「**不写凭据**」（`src/node/outbox.ts:18-21`）——所以凭据本身安全，但**正文**会进云备份。

**默认排除清单**（除非 Q-4.2 逐类裁决另有结论）：**本地候选暂存**、**待同步权限变更日志**、**本地运行记录**默认排除在系统自动备份之外；**已审核记忆副本**是否排除由 A03 的 Scope 结论决定（v1.4.1 §8.3 只同步当前节点 Scope 允许读取的内容）。

**代价**：关掉自动备份意味着「换机后本地数据不随系统迁移」——此时**是否**有 App 自管的备份，就是 Q-4.2 的裁决内容。**本 ADR 不预设「不备份」。**

**这是本 ADR 里唯一一条「因为平台差异而必须偏离桌面节点做法」的要求**，所以必须写出来。**具体 API 与行为属【未确认】**（本阶段无 Android 工程，也未能联网核对官方文档），需在实施阶段核对。

### 5.4 回滚

| 回滚动作 | 后果 |
| --- | --- |
| 控制面回滚 | Android 的待发箱条目仍在手机本地；补交时可能被新版本接受或被旧版本拒绝。**死信保留原因**（`src/node/outbox.ts:481-486`） |
| 手机重装 | 待发箱丢失 → 那些报告**永远**丢了；控制面如实显示「未送达」。**不补造** |
| 撤销「手机→控制面」只读路由 | 退回桌面节点同形；手机侧不再能主动问状态，只能等控制面问它 |

---

## 6. 验证矩阵（Phase 1 只列草案，不执行）

| 编号 | 用例 | 断言 | 依据 |
| --- | --- | --- | --- |
| V-4.1 | 手机不持业务权威 | 手机本地**搜不到** canonical 的工单号 / 派工号 / 会话表 / 授权申请单表；本地只有 §3.1 方案 A 列出的那几类**派生与队列**数据 | `src/node/outbox.ts:4-7`；`docs/009-node-protocol.zh-CN.md:14`；v1.4.1 §10.2 |
| V-4.2 | 待发箱原子性 | 写入中途杀进程 → 要么旧条目要么新条目，**没有半个** | `src/node/outbox.ts:555-570` |
| V-4.3 | 补交只记一次 | 断网期间产出的报告，重连后**只产生一次**可见状态流转 | `src/control/inbound-report-dedup.ts:24`；`docs/026-multi-node.zh-CN.md:168` |
| V-4.4 | **备份无令牌** | 任何备份产物里搜不到 Session Token、节点密钥、模型 key | `src/node/outbox.ts:18-21`；`docs/009-node-protocol.zh-CN.md:96` |
| V-4.5 | **自动备份排除** | 应用的数据提取规则**排除**待发箱目录；`allowBackup` 的取值符合裁决 | §5.3（**平台行为【未确认】**，实施阶段核对） |
| V-4.6 | 操作员 token 不在手机 | 手机上的任何凭据都不能在控制面侧打开 `/v1/*` | `src/control/start.ts:367`→`:429`（operator 即 HMAC 密钥）；`docs/010-control-plane-kernel.zh-CN.md:50` |
| V-4.7 | 节点密钥隔离 | 手机密钥开不了桌面节点的 `/commands` | `src/control/node-credential.ts:29-49` |
| V-4.8 | 令牌代际 | 刷新后的旧 token 401；refresh 路由在宽限内可自续一次 | `src/shared/session-token.ts:19-22`、`:183-185`；`docs/009-node-protocol.zh-CN.md:98` |
| V-4.9 | 撤权即时 | 控制面 revoke 后，手机手上的旧 token **立刻**失效（`tokenVersion += 2`） | `src/control/control-plane.ts:9890`；`docs/010-control-plane-kernel.zh-CN.md:216` |
| V-4.10 | 待确认停止的持久性 | 节点离线时点停止 → 停止被接受并持久化、控制面如实说没停成；恢复/消息/改派被拒 | `src/control/pending-stops.ts:24-32`；`docs/026-multi-node.zh-CN.md:269-280` |
| V-4.11 | **停止提示无本地 TTL** | 手机上的「待确认停止」提示在控制面未确认时**一直存在**；不因本地超时消失 | §3.4.2；`src/control/pending-stops.ts`（无过期字段） |
| V-4.12 | 只读对账 | 手机查询「停止确认了吗」→ 控制面只读回答，**不写任何东西**、不发令牌 | `docs/026-multi-node.zh-CN.md:257-259` |
| V-4.13 | Live State 不落盘 | 手机侧**没有** Live State 的持久副本 | `src/memory/live-state.ts:5-8`、`:287`（不变量 I16） |
| V-4.14 | 候选暂存不等于候选权威 | 手机本地**有**待提交的候选暂存，但**没有** `memory_candidates` 这样的已落库候选表；候选的权威在控制面 | `src/memory/memory-service.ts:148-177`；v1.4.1 §10.2 |
| V-4.15 | 授权不在手机 | 手机本地没有授权申请单表；「人已决定的记录」不授予权限 | `src/control/denial-escalator.ts:566-582`、`:1639-1642` |
| V-4.16 | **离线意图可恢复且幂等** | 断网期间产生的跨节点意图在恢复后**用原幂等键**重试，控制面**只创建一次** canonical；手机本地**没有**平行的 Ticket / Assignment | [ADR-A02](ADR-A02.md) §3.7.4；v1.4.1 §2.4 D |
| V-4.17 | **短期令牌不落盘** | 手机的文件、数据库、备份与待发箱条目里**搜不到** Session / 命令 / 短期 Node Token；长期凭据不以明文存在 | [ADR-A01](ADR-A01.md) §3.3；v1.4.1 §0.19、§10.3 第 8 条 |
| V-4.18 | **备份范围逐类裁决** | 每类本地数据在备份清单里都有**明确的一行**（进 / 不进 / 理由）；**FTS5 索引不进**且可在恢复后**重建** | §3.2.5；v1.4.1 §10.3 第 2 条 |
| V-4.19 | **恢复后重新对账** | 恢复后按 `change_id` / 同步游标 / `memory_id` / `installation_epoch` **重新对账**；**不**用旧备份里的权限覆盖其他设备上更新的用户操作 | v1.4.1 §10.3 第 3、7 条 |

---

## 7. 许可证与维护成本

### 7.1 许可证

| 项 | 结论 |
| --- | --- |
| 本仓库 | **GPL-3.0-or-later**（`LICENSE`、`package.json`） |
| 上游原型 | **MIT**，保留在 `LICENSE-MIT`（`NOTICE`，上游 commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`） |
| Android 侧新增依赖（加密存储、SQLite、HTTP 客户端） | **【Phase 0 已核对】**——Phase 0 确认 FTS5 是既定基线，Compose / WorkManager / 外部 MCP 仍是候选方向，AndroidX、MCP、向量依赖未锁定，未做 SBOM；本阶段仍未联网核对具体版本。见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md) |
| 方案 A 是否引入新许可证义务 | **否**。方案 A 只用平台自带的文件 API 与 HTTP，**不引入**新的第三方运行时依赖 |

### 7.2 维护成本

| 成本项 | 量级 | 说明 |
| --- | --- | --- |
| 手机待发箱实现 | **中** | 复刻 `src/node/outbox.ts` 的原子发布、投递键、无限重试 + 有界退避、单飞、死信。这是 Android 侧最大的一块 |
| 「手机→控制面」只读路由 | **小–中** | 一条路由 + 一套鉴权（复用节点凭据匹配） |
| 备份 | **中**（若裁决为方案 B） | 逐类裁决备份范围（§3.2.5）+ 实现一致性备份；**必须**处理 Android 自动备份的区分与排除（§5.3），这是**平台耦合**——将来换 ROM/换厂商可能要看官方文档重新核对 |
| 与桌面节点的差异维护 | **小** | 两者同形，差异只在「待发箱目录的备份语义」 |
| 控制面侧 | **零新增表** | Android 不需要新表 |

**成本上的关键提示**：方案 A 的最大好处不是「省了备份」，而是**手机侧不需要第二个权威**。一旦手机持有业务事实，「哪个是真的」这个问题就会跟着每一次同步、每一个断网、每一次重装出现——而仓库花了 Phase 4、Phase 5 两个阶段才把「控制面是唯一业务写入方」这条纪律稳定下来（`docs/009-node-protocol.zh-CN.md:14`、`docs/022-phase4-coordination-architecture.zh-CN.md`）。**Android 不应重新发明这个问题。**

---

## 8. 待项目负责人裁决的事项

| 编号 | 事项 | 本 ADR 的建议 |
| --- | --- | --- |
| **Q-4.1** | 手机本地存什么 | 方案 A 的**七类数据集合**：待发箱、本地候选暂存、已审核记忆下行副本 + FTS5 索引、本地权限状态 + 待同步变更日志、离线待提交意图、获批准的运行记录；**不持 canonical 权威**（§3.1 方案 A）。**注意**：这不是「只存待发箱 + 凭据」——那五类已期待存在的数据不能省 |
| **Q-4.2** | **备份边界**（本 ADR 的裁决事项） | 已确认 App 自管备份纳入待发回执、本地候选和离线待提交意图，保留原投递键并在恢复后对账。其他数据按 §3.2.5 逐类裁决。FTS5 索引、短期令牌和明文凭据不进备份。实施留到 Phase 8 |
| **Q-4.3** | D4 覆盖什么 | **覆盖控制面侧的引用对象**（记忆表族 + `control.sqlite` + 新增的权限同步收敛状态 / 变更日志 / 冲突记录 + 来源登记 / 候选接收记录，及其引用目标）；**不覆盖手机**（手机不持 canonical）。手机独立恢复后**重新对账**（§3.2.4、§3.2.5） |
| **Q-4.4** | 手机令牌种类 | 手机的**连接凭据 / 身份凭据**与控制台**操作员凭据完全独立**（操作员 token 绝不在手机上，`src/control/node-credential.ts:8-11`）；短期令牌**只放内存**；长期凭据按 [ADR-A01](ADR-A01.md) 由 Keystore 保护（§3.3.2） |
| **Q-4.5** | 「不备份 AI 临时权限或 Live State」 | Session Token **绝不进备份**；`tokenVersion` **必须保留**（撤销的载体）；角色权限档不持久化；**Live State 不落盘**（它本来就只在内存）——手机侧同样没有可备份的 Live State（§3.3.3） |
| **Q-4.6** | 候选/授权/离线意图在手机侧 | 候选**有暂存**（非权威）、授权**无**、跨节点离线意图**有队列**（带幂等键）、待确认停止**只留一条无 TTL 的提示**（§3.4.4） |
| **Q-4.7** | 过期口径 | **不引入第四套口径**；手机侧不写本地 TTL，过期只从控制面事实、幂等键或因果序推导（§3.4.2） |
| **Q-4.8** | 对账方向 | 控制面→手机**复用现有机制**；手机→控制面**只读**，只许问「停止确认了吗 / 工单现在什么状态 / 报告收下了吗」（§3.4.3） |
| **Q-4.9** | Android 自动备份 | **必须与「自管备份」分开处理**：关闭系统自动备份并由 App 自管，或用数据提取规则**逐类排除**敏感数据；两者都不允许整包无差别搬运（§5.3） |

---

## 9. 本 ADR 明确未做的事

- 没有建任何表、没有写任何 Kotlin/SQLite 代码、没有写备份脚本。
- 没有修改 `protocol.ts`、没有修改任何白名单、没有加依赖。
- 没有运行构建或测试、没有操作手机。
- 没有修改主目录 `next` 或任何全局配置。
- 没有 git add / commit / push，没有改动 Git 引用。
- **没有为控制面补上备份脚本**——D4 的载体缺失是**如实记录的已知缺口**（§1.2），不是本 ADR 顺手修掉的东西。

### 9.1 本阶段的证据边界（如实记录）

与 [ADR-A01](ADR-A01.md) §10 相同：v1.4.1 原文（`.artifacts/android-native-phase1/PLAN.md`）与 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`）已在本工作树读取；两条路径均被 Git 忽略，**不在本次交付物里**。

**因此**：

- 本 ADR 的仓库事实逐条附了 `路径:行号`，可独立复核；
- v1.4.1 §10.2 / §10.3 的本地持久化与备份要求已逐条复核并在本轮改写（§3.1、§3.2）；**Android 平台的自动备份 / Keystore 具体行为仍标为【未确认】**，**没有**凭空补写；
- **仍未做的核验**：**没有联网**核对 Android 平台 API 的版本行为；**没有**建库、**没有**写备份脚本、**没有**编译、**没有**跑测试、**没有**操作设备；
- **备份本身不是当前源码已交付的东西**：控制面侧没有备份实现（§1.2 已核对），手机侧本阶段也没有——本 ADR 只裁决**边界**（Q-4.2）。

---

## 10. 相关文档

- [ADR-A01：Android 原生节点的身份、拓扑与凭据](ADR-A01.md)
- [ADR-A02：手机侧授权与本地任务边界](ADR-A02.md)
- [ADR-A05：Android 工程的仓库布局](ADR-A05.md)
- [SPIKE 准备说明](SPIKE_PREPARATION.md)
- [Phase 5 三域记忆契约](../../023-phase5-memory-contract.zh-CN.md) · [记忆管理员与每日巡检](../../024-phase5-memory-manager.zh-CN.md) · [有界上下文与治理](../../025-phase5-context-and-governance.zh-CN.md) · [多节点部署与离线恢复](../../026-multi-node.zh-CN.md) · [节点协议](../../009-node-protocol.zh-CN.md) · [Phase 4 协作架构](../../022-phase4-coordination-architecture.zh-CN.md)
