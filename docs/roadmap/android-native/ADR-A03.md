# ADR-A03　Android 记忆候选与已审核记忆下行

**状态**　2026-12-03 用户选定专用节点接收入口，Android 节点身份与用户确认凭据分别核验，继续复用现有审核。依据 Android 实施计划 v1.4.1 §4.2–4.4、§8.3、§10.1 和 §11 Phase 5 B。长期记忆、范围与审核遵循[三域记忆契约](../../023-phase5-memory-contract.zh-CN.md)。

## 现有入口

- 控制台的 `POST /v1/console/memory/candidates` 以操作员身份提交，可供人直接提候选。其控制台凭据有更广的管理权限。 [控制台路由](../../../src/control/server.ts#L958) · [提交实现](../../../src/control/control-plane.ts#L10883)
- `POST /v1/tools/memory/propose` 需要真实的 Router 或 PM Session。引用操作员的话时，服务端会查已有来源并核对原话。 [工具路由](../../../src/control/server.ts#L2246) · [来源校验](../../../src/memory/memory-scope.ts#L338)
- 节点连接凭据只证明设备归属。现有记忆读取从操作员或实际 Session 推导范围。属于某一节点的凭据与能够读取某一 Project 的 Session 权限需要分别核对。 [节点鉴权](../../../src/control/server.ts#L1815) · [范围推导](../../../src/memory/memory-scope.ts#L145)

## 候选上行的三种接入方式

| 方式 | 可以复用 | 需要解决 |
| --- | --- | --- |
| 手机以操作员身份走现有控制台入口 | HTTP 请求和操作员候选提交 | 手机需要单独的操作员授权。通用控制台凭据的权限大于提交候选所需。外部观察仍要按其来源分类。 |
| 由真实 Router／PM Session 代理提交 | Session 鉴权、来源校验和既有审核 | 必须先持久记录可验证的真实用户操作，且重连还要关联代理 Session 的任务和范围。 |
| 专用节点接收入口 | 既有节点认证、MemoryService、来源枚举和审核 | 控制面需要为每条候选核验来源。对手机确认的声明，还要核验与节点身份独立的用户操作证据。 |

采用专用节点接收入口。Android 的受信 UI 在用户确认最终文本和 Scope 时生成稳定意图 ID 和绑定该内容的操作证据。设备重连时提交原意图。控制面核验设备、安装和操作证据后，从服务端事实推导来源与提交资格。声明签发只在受信 UI 内开放。按 [ADR-A04](ADR-A04.md) 恢复的待发候选先隔离，重新认证后用原意图 ID 对账。已受理的意图恢复其提交状态，未受理的意图在证据核验通过后才可提交。必要时由用户重新确认。

- 用户声明可以用闭合枚举中的 `operator_message` 引用，由控制面登记并校验内容与真实输入的绑定。登记记录与候选同事务提交。条目重试使用原意图 ID，候选仍按现有来源、内容 fingerprint 与 Scope 计算幂等键。 `user_global` 仍需 `pending_human_confirm`。
- 外部观察只有控制面已登记的处置记录才可作为 `external_event` 引用。候选的来源仍为 `external_tainted`，服务端对不可验证的来源沿用现有降级规则。Android 和控制面均只保存契约允许的派生字段或引用。
- 来源登记、接收幂等记录和候选审核引用放在 `control.sqlite` 的同一 D4 快照组。删除正式记忆时，随记忆清除只为其去重或检索服务的内容和指纹。具有独立保留规则的来源记录沿用[三域记忆契约的永久删除规则](../../023-phase5-memory-contract.zh-CN.md)。

### 控制面接口

| 接口 | 凭据与结果 |
| --- | --- |
| `POST /v1/console/nodes/{nodeId}/memory/keys` | 操作员登记 `installationId`、`keyId` 和 P-256 公钥，公钥使用 SPKI DER 和无填充 Base64URL |
| `POST /v1/console/nodes/{nodeId}/memory/keys/revoke` | 操作员撤销指定安装与密钥的登记 |
| `POST /v1/nodes/{nodeId}/memory/candidates` | Android 节点用自有连接凭据提交，首次接受返回 `201`，重投返回原回执 |
| `GET /v1/nodes/{nodeId}/memory/candidates/{intentId}` | Android 节点按原意图 ID 查询自己的回执 |

用户声明采用 `source.kind=user_statement`。签名前先展示并确认去除首尾空白的正文，发出的正文必须与签名一致。签名输入为 UTF-8 编码的紧凑 JSON 数组 `[1, "superagent.memory.user-statement.v1", nodeId, installationId, keyId, intentId, scopeType, scopeId, content]`。签名为 SHA256withECDSA DER，使用无填充 Base64URL。正文和作用域取请求中的 `content` 与 `scope: { type, id }`。

已送达的外部观察采用 `source: { kind: "external_event", dispositionId }`，控制面核对当前安装和送达时记录的节点与 Project。缺少历史归属的旧记录需要重新取得可核验的处置记录。删除一条正式记忆时清除来源及内容关联。原传输 ID 关闭，重放返回 `410 intent_closed`。用户重新确认同样的话时使用新的意图 ID。

Android 原生「记忆」页展示最终正文和 Scope，用户确认后调用 Android Keystore 签名，并将原意图与签名一并写入待发队列。节点服务负责重连和重试。发送前记录尝试状态，重试先按原意图 ID 查回执。控制面接收后，本机结算记录只保留状态和引用，清除待发正文与签名。外部观察入口只接收控制面处置记录 ID 和 Scope。

登记入口位于控制台「记忆 → 长期记忆 → 登记 Android 公钥」，也可从 Android 节点详情打开。手机复制安装级公开 JSON，操作员登记或撤销对应的公钥。APK 调试版支持截图，并提供 `memory-status` 与 `memory-refresh` 两个 ADB 方法。

## 已审核记忆下行

由节点拉取有效 `memory_id` 和既有 fingerprint。控制面从已认证设备及权威授权推导 Scope，只返回当前可读且生效的正式记录。Android 请求本地缺失和指纹已改变的正文。其他已下载记录在同一份完整清单对账成功后保留，清单中缺失的 ID 同时从本地数据和检索索引物理删除。

清单和对应的正文批次使用同一快照视图。如果控制面在分页过程中发生删除、权限变化或正文变化，客户端保留上一次完整提交的视图并重新获取清单。只有完整、有效的一轮能触发删除。同步尚未完成和通信失败是单独的状态。候选以及 `provisional_same_session` 内容仅在原有审核和单会话边界内使用。

控制面根据节点身份计算可读 Scope，包括用户全局、本机和有当前任务绑定的 Project。读取清单与读取正文时都核对控制面已有的会话、工单或派工绑定。数据库查询限定生效的长期记忆，按 `memory_id` 固定排序。

| 接口 | 请求与结果 |
| --- | --- |
| `GET /v1/nodes/{nodeId}/memory/manifest` | Android 节点用自有凭据请求。每页最多 256 条，条目包含 `memoryId`、`fingerprint`、`scopeType` 和 `scopeId`。后续页同时携带上页的 `nextAfter`（查询参数 `after`）及该轮 `snapshot`。末页省略 `nextAfter`。 |
| `POST /v1/nodes/{nodeId}/memory/bodies` | 携带 `snapshot` 和 `memoryIds`，每批最多 64 条。响应为同一快照和含正文的 `records`。ID 不在授权清单中时，整批返回 404。空批可用于重新核对快照。 |

快照标识绑定设备、可读 Scope、有序的记忆 ID、fingerprint 与确切正文。控制面在同一事务内重新核对视图，遇到变化返回 HTTP 409 `snapshot_changed`。客户端从第一页重拉，等全量清单与所需正文核验成功后再更新本地数据和检索索引。

Android 使用经 Phase 3 Spike 验证的 AndroidX bundled SQLite 2.6.0。每个控制面节点账号有自己的本地数据库。正文与 FTS5 索引在同一事务更新，启用 SQLite 和 FTS5 的安全删除选项。中文按相邻汉字建关键词索引，作用域先过滤再排序。用户可在「已审核记忆」页面离线检索。日常本机任务的读取范围为用户全局和本设备，Project 读取需明确授权。首版提供关键词检索，向量选型延后。

## 主机验收

1. 用两个设备身份验证跨设备、跨 Project 的授权边界，覆盖伪造、篡改的操作证据，以及按原意图 ID 对账的重装恢复。
2. 模拟离线确认、回复丢失和服务端重启，验证原意图重投只生成一条待审核候选。
3. 验证外部观察仍为外部来源，未审核候选对正式检索和设备下载不可见。
4. 在清单和正文读取之间更改记忆或撤回范围，验证客户端重拉且不会误删。验证完整对账成功后的物理删除与重建索引都遵循原 `memory_id`。
5. 在插入来源之后、提交候选之前注入失败，验证回滚和恢复后来源、候选及幂等记录一致。
