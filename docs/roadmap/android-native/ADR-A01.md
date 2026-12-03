# ADR-A01：Android 原生节点的身份、拓扑与凭据

> **状态**：Q-1.3 真机试点证据已记录。2026-11-29 确认 Android 原生类别、升级控制面、每台手机独立身份和凭据、长期凭据由 Keystore 保护。Q-1.6 已确认用户启动的原生前台服务负责后台收命令。协议实现与验收见 [Phase 4 决策](PHASE4-DECISIONS.zh-CN.md)。
> **适用分支**：`feat/android-worker`（工作树 `C:/Users/Max/.codex/worktrees/android-worker/superagent`），基线 SHA `4be0a2bd2924ee17a39a3be15a91932f136373c0`
> **上位依据**：[节点协议](../../009-node-protocol.zh-CN.md)、[多节点部署与离线恢复](../../026-multi-node.zh-CN.md)、[控制面内核](../../010-control-plane-kernel.zh-CN.md)、[控制面 TLS 与反向代理](../../016-control-plane-tls.zh-CN.md)、[节点部署](../../015-node-deployment.zh-CN.md)
> **试点结果**：2026-11-27，PJZ110（Android 16）通过私有 Tailscale 验证真实蜂窝出站、Wi-Fi／蜂窝切网重连和回执去重。受控深度 Doze 期间及退出后均有命令回执，观测期间 SSE 保持连接，Doze 触发断流后的重连仍无真机证据。依据见 v1.4.1 §5.5／§11 Phase 4 及 Spike 的 `A01-TRANSPORT-DECISION.md`。
>
> **本文件的证据分层**：
>
> | 层 | 含义 |
> | --- | --- |
> | **【仓库已核对】** | 本工作树源码或文档可直接核对，附 `路径:行号` 或文档节号 |
> | **【Phase 0 已核对】** | 来自 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`，Git 忽略、未入库）；第三方候选的版本与许可证状态以该报告为准，仍按 §10 声明的验证边界理解 |
> | **【待批准/提案】** | 本 ADR 提出的方案，尚未获得项目负责人裁决 |
> | **【未确认】** | 尚无任何一手证据，不得当作已验证事实引用 |
>
> **本轮依据**：v1.4.1 原文（`.artifacts/android-native-phase1/PLAN.md`）与 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`）已在本工作树读取，两条路径均被 Git 忽略。**本 ADR 已按其措辞复核过一遍**，不再把「计划原文不可读」当作前提。

---

## 1. 背景与范围

### 1.1 本 ADR 解决的问题

Android 原生 Agent 要成为控制面的**一台执行节点**。本 ADR 只回答「这台节点在协议里是谁、它怎么被找到、它的身份和凭据放在哪里、它在手机上如何保持活着」这四件事：

1. **身份**：`backendId` 与 `kind` 各是什么，Android 是否新增一种后端种类。
2. **拓扑**：控制面如何触达手机（手机是服务方还是客户端），以及双向通路各是什么。
3. **凭据**：节点连接密钥、短期 Session Token、模型凭据分别放在哪、活多久。
4. **存活性**：Doze、切网、进程被杀之后，节点如何恢复，以及恢复期间的事实怎么办。

本 ADR **不**回答：手机上的工具授权语义（那是 [ADR-A02](ADR-A02.md)）、手机本地状态与备份（那是 [ADR-A04](ADR-A04.md)）、Android 工程的仓库布局（那是 [ADR-A05](ADR-A05.md)）。

### 1.2 已废弃的旧路径（不再讨论）

以下旧设想**已由项目负责人废弃**，本 ADR 不为其保留兼容路径，也不在任何方案里复用：

| 废弃项 | 处置 |
| --- | --- |
| 旧 v0.3 方案 | 不再作为任何设计的输入 |
| DSH Go 宿主 | 手机 Node **不**跑 DSH、不跑 Go |
| PRoot 方案 | 不使用 PRoot / proot 环境承载 Agent |
| 桌面插件共用方案 | 手机端**不**复用桌面 DSH 插件的运行时与 profile |

**手机 Node 在 Android 原生层独立实现，管理方式独立。** 桌面 DSH 保留桌面插件形态。双方通过**已签收语义**（现有节点协议 + 控制面契约）与**未来批准的协议扩展**接入。

### 1.3 不得冒充 `dsh`（硬约束）

Android Node **不得**以 `backendId = "dsh"` 或 `kind = "dsh"` 上线。

这条硬约束同时来自 v1.4.1 §0.5 与 §5.1：「不得为了让节点注册成功而把 Android 冒充为 `dsh`、`claude` 或 `codex`」。

理由是仓库里已有的事实【仓库已核对】：

- 节点自己公布的后端与部署配置不符时，**该节点读作离线**，事件不再转发给监听者：`src/control/node-registry.ts:446-451`。
- 节点自己收到点名别的后端的命令时**拒绝执行**（HTTP 422）：`src/node/dsh-port.ts:667-674`、`src/node/http-server.ts:90-91`。
- `token.exchange` 里配置后端与请求后端不符时是 **403 `PERMISSION_REVOKED`**：`src/control/node-token-exchange.ts:109-114`。
- 控制面在两处把**协议不认识的**后端 id 读作 `dsh`：`src/control/control-plane.ts:3453-3456`（按节点）与 `:12162-12165`（按会话记录）。

最后一条是本章最关键的一处事实：**如果 Android 用一个协议不认识的 backend id 上线，控制面会把它静默读作 `dsh`**。这正是「冒充」在今天会发生的地方，也正是本 ADR 必须先决定 `kind` 的原因。

---

## 2. 原有契约（必须遵守的部分）

### 2.1 节点协议已有的身份结构【仓库已核对】

| 事实 | 位置 |
| --- | --- |
| `BackendKind = 'dsh' \| 'claude' \| 'codex'` | `src/shared/protocol.ts:114` |
| 生产白名单 `KNOWN_NODE_BACKENDS = ['dsh','claude','codex']` | `src/control/node-registry.ts:31` |
| 节点侧命令校验白名单 `BACKENDS` | `src/node/command-validation.ts:37` |
| Session Token claims 里的后端白名单 `BACKENDS` | `src/shared/session-token.ts:64` |
| `NodeStatus.backendId` 是「节点内部的后端 id」，与 `NodeStatus.backend`（kind）**是两个字段**；`backendId` 可选，旧节点不带它 | `src/shared/protocol.ts:327-334` |
| `NodeStatus.bootId` 可选；节点重启后事件序号从 1 重新计数，靠它区分两次运行 | `src/shared/protocol.ts:337-347`、`src/shared/protocol.ts:892-913` |
| `NODE_PROTOCOL_VERSION = 1`；版本是**严格相等**校验，不做协商；新命令以**追加**方式加，不抬版本（**这是既有事实**；Android 接入后是否维持该策略由本 ADR 的版本裁决决定，见 §5.1） | `src/shared/protocol.ts:14`、`src/node/command-validation.ts:42-45`、`src/control/http-node.ts:261-262` |

`docs/009-node-protocol.zh-CN.md:16` 已经写明当前的意图：「现在只实现 DSH；`BackendKind` 已为 Claude Code / Codex 预留，但不改变契约。」**Android 是第四个种类，不在原预留名单里。**

### 2.2 节点传输面已有的形状【仓库已核对】

节点 HTTP 服务器只有四条路径（`src/node/http-server.ts:156-190`）：

| 路径 | 方法 | 鉴权 | 语义 |
| --- | --- | --- | --- |
| `/health` | GET | **公开** | `{"ok":true,"service":"superagent-node"}` |
| `/commands` | POST | Bearer | 一条 `NodeCommand` 进，`{"ok":true}` 出 |
| `/events` | GET | Bearer | SSE 事件流 |
| `/outbox` | GET | Bearer | **只回答两个计数**（待发、死信），不带正文、路径或凭据 |

其余路径一律 **404**；鉴权在路径白名单**之后**（`:163-166`）。命令体上限 256 KiB，超出是 **413**（`:26`）。

控制面一侧则有三扇**只认节点连接密钥**的窄门（`src/control/server.ts:630-638`，路由在操作员 token 检查**之前**分流）：

| 路由 | 用途 |
| --- | --- |
| `POST /v1/nodes/token/exchange` | 断网后换一个新的 Worker Token |
| `POST /v1/nodes/reports/confirm` | 问一次「这份报告你收下了吗」（只读，不写任何东西） |
| `POST /v1/nodes/receipts` | 提交 Worker 终局回执 |

**注册不是一条 HTTP 路由**：`node.register` 是一条**命令**，节点通过 `/events` 上的 `node.status` 事件作答（`src/node/dsh-port.ts:280-282`）。

### 2.3 节点本地已有的持久化边界【仓库已核对】

节点**没有业务数据库**，只有一个目录（`src/node/outbox.ts:4-7`）。它本地只持久化两样东西：

1. **待发箱** `<dataDir>/outbox/<32位十六进制>.json` 与 `dead-letter/`（`src/node/outbox.ts:171-177`、`:253-260`）；
2. **DSH 自己的会话存储**（`$DSH_HOME/sessions/...`，属 DSH 宿主，不属 Superagent）。

明确**不**持久化的：任何凭据（`src/node/outbox.ts:18-21`）、会话注册表（`src/node/node-sessions.ts:131-132`）、工单/派工/项目状态。

投递键是 `sha256(JSON([nodeId, ticketId, assignmentId, callKey]))` 的前 32 位（`src/node/outbox.ts:205-210`），**文件名就是投递键**，所以名字不可能跑出目录。写入是先临时文件再 `rename` 的原子发布（`src/node/outbox.ts:555-570`）。重试**没有次数上限**（`DEFAULT_OUTBOX_MAX_ATTEMPTS = Infinity`，`src/node/outbox.ts:165`），退避 2 s 起、60 s 封顶（`:167-169`、`:459-462`）。

### 2.4 凭据与令牌【仓库已核对】

| 凭据 | 形态 | 位置 |
| --- | --- | --- |
| 节点连接密钥 | 至少 32 字节随机值，两侧一致；常量时间比较 | `docs/015-node-deployment.zh-CN.md:38`、`src/control/node-credential.ts:29-49` |
| 操作员 token | bearer，只认 `/v1/*`（`/v1/tools/*` 例外） | `docs/015-node-deployment.zh-CN.md:44` |
| 只读 viewer token | 可选，必须与 operator 不同 | `docs/016-control-plane-tls.zh-CN.md:17`、`:23` |
| Session Token | HMAC-SHA256 短期令牌，claims 含 `sid/pid/aid/role/backend/tv/nodeId/iat/exp` | `src/shared/session-token.ts:15-36` |
| Token TTL / 刷新宽限 | 默认 TTL 3600 s；refresh 路由额外接受 300 s 宽限，普通路由始终严格 | `src/control/control-plane.ts:12153`、`docs/016-control-plane-tls.zh-CN.md:43-45` |
| 模型凭据 | 节点自己的能力，放在 `$DSH_HOME/.credentials.yaml` 或同名环境变量 | `docs/015-node-deployment.zh-CN.md:91-92` |

**节点端口不暴露**：控制面与节点都只绑 `127.0.0.1`，远程访问走 SSH 隧道 / WireGuard / 反向代理（`docs/016-control-plane-tls.zh-CN.md:80`、`:145-146`）。

---

## 3. 候选方案

### 3.1 维度一：Android 的 `kind` 与 `backendId`

#### 方案 A：新增 `kind = "android"` 【已确认】

把 Android 作为**第四种后端种类**正式登记。

- `BackendKind` 增加 `'android'`（`src/shared/protocol.ts:114`）；
- `KNOWN_NODE_BACKENDS` 增加 `'android'`（`src/control/node-registry.ts:31`）；
- 节点侧 `BACKENDS` 增加 `'android'`（`src/node/command-validation.ts:37`）；
- Token claims 白名单同步（`src/shared/session-token.ts:64`）；
- `backendId` 用 `android-native`，与 `kind` 分开填写（`NodeStatus.backendId` 与 `NodeStatus.backend` 本就是两个字段，`src/shared/protocol.ts:327-334`）。

**为什么 `kind` 与 `backendId` 要分开**：`kind` 决定「令牌认不认、控制面按哪套语义读」，`backendId` 决定「这个节点里跑的是哪一个后端实例」。两者分开，Android 才能在同一个节点里与将来的其它后端共存，也才能让 `backendId` 在将来做兼容回退时有回旋余地（见 §3.1.3）。

**优点**

- Android 在协议层**有名字**。控制面不会把它读作 `dsh`（`src/control/control-plane.ts:3455`、`:12164` 的静默回退不会命中）。
- 令牌 claims 里带 `backend: "android"`，一个 Android 令牌开不了 DSH 的门，反过来也一样——边界由 `src/shared/session-token.ts:92` 那一行判定。
- 控制台与审计能如实显示「跑在 Android 上」，不会因为回退而显示成 `dsh`。
- 能力矩阵天然可用：`turn-interrupt` / `two-stage-receipt` / `session-resume` / `git-review-diff` 四个名字（`src/shared/protocol.ts:22`、`:758`、`:818`、`:826`、`:835`），Android 不支持哪个就不公布哪个，控制面按 `backendCapabilitiesOf` 诚实降级（`src/shared/protocol.ts:882-890`）。

**代价**

- 要改 4 处白名单 + 类型。属于**协议面**改动，因此必须走 §5 的兼容与回滚。
- 现有测试里凡是硬编码三值的断言都要更新（`tests/` 下与 `BackendKind` 相关的用例）。

#### 方案 B：Android 节点**真正运行**一个既有后端，把 Android OS 工具作为该后端的能力扩展 【对照项，不作可选回退】

这是 v1.4.1 §5.2 列出的方案 B，定义是「Android 节点实际运行一个既有 `dsh` / `claude` / `codex` 后端，再将 Android OS 工具作为该后端的能力扩展」。**它的前提是真实部署并维护那个后端**（不是只改 `backendId`）。

**它在本 ADR 里只作对照**，理由有两条：

1. **与当前产品方向不符**。v1.4.1 §1.2/§3.1/§5.3 的方向是「手机 Node 在 Android 原生层独立实现，不跑 DSH、不跑 Go、不用 PRoot」，Android Agent Runtime 作为**内部执行引擎**接入既有 `BackendAdapter` 接缝（v1.4.1 §5.3）。方案 B 把手机变成「跑桌面后端的宿主」，与这条方向相反。
2. **不能被选择来冒充 `dsh`**。方案 B 与「把 `backendId` 写成 `dsh`、让控制面静默回退」是**两件不同的事**：方案 B 需要真的把 `dsh` 跑起来，因而**不违反** §1.3；但它**绝不能**被简化成「换个 id 就当 dsh」——那正是 §1.3 禁止的冒充，且方案 A 的代价分析里已逐条列出冒充带来的语义塌陷（令牌层不可区分、能力矩阵混行、审计失真）。

**结论**：方案 B **不作为本 ADR 的可选回退**；它在本节保留的唯一作用，是把「不新增 `BackendKind`」这条路的真实成本摆在明面上：**手机上要装、养、升级一个桌面后端**，并且它带来的收益（复用后端）远小于「不新增协议面」的收益。

#### 方案 C：先不接协议，只做「受控试验通道」 【待批准，作为 A 的子选项】

Android 第一版**不注册成节点**，而是通过一个**独立的、窄的、明确标注为试验**的入口与控制面交互（例如只读地接受派发，只回一条结构化结果）。

**优点**：完全不碰 `BackendKind` 与四份白名单；协议面零风险。

**代价**：拿不到节点协议带来的全部语义——节点本地 Outbox、`token.exchange`、终局回执、事件补交、`logicalWorkspaceKey` 工作区解析、产物引用（`ArtifactRef`）全部用不上；等于把 Android 的核心价值（离线自治）暂时放弃。

**定位**：A 的**降级路径**。若 A01 未获批准，A03/A06 阶段可先走 C 拿事实，但正式形态仍应回到 A。

#### 3.1.3 兼容回退的形状（与 A/B 无关，两者都需要）【待批准】

无论 A 还是 B，都需要回答「控制面遇到一个它不认识的 Android 标识时怎么办」。仓库现有两处回退形状一致【仓库已核对】：

- 部署期：`parseNodeList` 在**启动就失败**，不认识的 backend id 直接报错，不半生效（`src/control/node-registry.ts:116-119`、`:53`）。
- 运行期：控制面把不认识的 backend id **读作 `dsh`**（`src/control/control-plane.ts:3455`、`:12164`）。

Android 落地时，这两处的口径必须**显式决定**，不能靠默认：

| 场景 | 建议口径 【待批准】 | 理由 |
| --- | --- | --- |
| 控制面**新版** + Android **新节点** | 正常注册，`kind = android` | 主路径 |
| 控制面**旧版** + Android **新节点** | **旧控制面根本不认 `android`**，启动即拒绝（`src/control/node-registry.ts:116-119`）。Android 节点接入前先升级控制面 | Q-1.2 |
| 控制面**新版** + 缺失或错误 Android 身份的节点 | 拒绝标为在线。已识别的 Android 节点必须同时报告匹配的类别和 `backendId` | 新增 Android 严格边界，既有桌面节点可省略 ID |

「旧控制面能懂的说法」在 §1.3 之下**只剩一种可能**：

- **不支持旧控制面 + Android 组合**：Android 节点要求控制面 ≥ 某一版本；旧控制面启动失败并明确提示升级。

**为什么没有第二种**：允许旧控制面把 Android 当 `dsh`（旧控制面读作 `dsh`、Android 节点照常注册）**正是 §1.3 禁止的冒充**，代价是控制面显示与令牌语义都失真。它**已被排除**，不再是一个需要裁决的备选，也不出现在本 ADR 的任何选项汇总里。若项目负责人要推翻这一点，需要**显式推翻 §1.3**，而不是默默绕过。

**推荐上述唯一口径**。理由：Android 节点与桌面 DSH 节点是**两台不同的机器**，它们本来就不在同一个 `SUPERAGENT_NODES` 清单里并存使用；一个跑旧控制面的部署根本不该指望它的清单里有手机。**代价**：Android 首发必须与控制面升级同批交付。

### 3.2 维度二：双向拓扑

手机作为节点有一个桌面节点没有的根本困难：**它不是一个稳定的服务器**。它会 Doze、会被系统杀进程、会切 Wi-Fi/蜂窝网络、地址会变、可能根本不在同一个局域网。

现有协议的拓扑是【仓库已核对】：**控制面是客户端，节点是 SSE 服务方**——控制面 `POST {baseUrl}/commands`，并 `GET {baseUrl}/events` 收流（`src/control/http-node.ts:211-213`、`:471-480`）；节点只暴露那四条路径（`src/node/http-server.ts:156-190`）。桌面节点和控制面同机或同私网（`docs/015-node-deployment.zh-CN.md:1-27`、`:80`），这个假设在手机上不成立。

下列拓扑用于比较。本次试点采用方案 A。

#### 方案 A：手机主动出站，控制面提供命令流和观察上行入口 【试点已选】

- **下行**：手机发起经鉴权的 HTTPS GET，控制面通过 SSE 单向发送命令。
- **上行**：手机另行发起经鉴权的 HTTPS POST，提交命令确认、节点状态、执行事件与回执。
- **路由**：手机通过私有 Tailscale 连接控制面。控制面需要独立的 Android 出站节点传输分支。桌面 `HttpNodePort` 继续负责桌面节点入站连接；Android 节点配置不通过把桌面端口的 `url` 指回控制面来实现。
- **恢复**：重连时携带命令游标，按有界历史重放，超出范围时报告缺口。重复命令按原 `idempotencyKey` 去重，上行重试复用同一投递标识。控制面正式路由、上行外形及主机验收见 [Phase 4 决策与验收](PHASE4-DECISIONS.zh-CN.md#正式出站传输2026-11-29-控制面实现)。

#### 方案 B：手机做**长轮询**客户端，命令与事件分两条短连接 【历史备选】

手机周期性地（以及被唤醒时）`POST /v1/nodes/:id/poll` 取命令，`POST /v1/nodes/:id/events` 交事件。

**优点**：以短请求取命令，游标随请求携带。在 App 恢复运行且网络可用时继续轮询。

**代价**

- **延迟变差**：命令到达时间受轮询间隔限制。对「用户点停止」这类交互是明显的体验损失。
- Android 的后台限制会推迟轮询，Doze 期间的命令送达需要单独验证。
- 事件交回变成「攒一批再交」，不是实时。

#### 方案 C：手机做 **本地服务方**，控制面反向连接（与桌面节点同形）【历史备选】

手机在 `0.0.0.0:<port>` 上起 HTTP 服务，控制面像现在对待 DSH 节点那样 POST 过去。

**优点**：**协议面零改动**。四条路径（`/health`、`/commands`、`/events`、`/outbox`）原样复用，控制面 `HttpNodePort` 一行不改。这是唯一一个「不改控制面」的形状。

**代价**

- **手机必须可达**。在蜂窝网后面、在家庭路由器后面、在 Doze 下——都不可达或极不可靠。
- 与 §1.2 的「不 fork 上游、只本地开发、双方独立管理」冲突：这一形状要求控制面知道手机的实时地址。
- **因此它不能作为主形态**，只能作为**局域网内的调试形态**（见 §4.3）。

#### 3.2.4 三者的取舍小结

| | A：手机 SSE 客户端 | B：长轮询 | C：手机服务方 |
| --- | --- | --- | --- |
| 需改控制面 | 是（新增一条传输路径） | 是（新增两条路由） | **否** |
| 手机在 NAT 后 | 手机主动出站，要求控制面可达 | 手机主动出站，受轮询间隔影响 | 依赖控制面能主动访问手机 |
| Doze 恢复 | 受控深度 IDLE 期间和退出后有命令回执，当次 SSE 保持连接 | 待验证 | 待验证 |
| 事件实时性 | 好 | 差 | 好 |
| 与桌面节点同形 | 否 | 否 | **是** |
| 首版工作量 | 中 | 小 | **极小** |

按 v1.4.1 §5.5／§11 Phase 4，方案 A 的最小真机验证属于正式编码前置条件。2026-11-27 在 PJZ110（Android 16）安装签名探针 APK，SHA-256 为 `58BA176F7F4F987FBCD539B7C37D6431BFDDED76C43B1F574B7F478C45393BCD`。Spike 证据目录为 `.artifacts/android-device-a01-20261127-014404/outside-sandbox-015855/`，包含 `verified-summary.json`、`acceptance.jsonl` 和 `server.jsonl`。

- 关闭 Wi-Fi 后，经真实蜂窝数据和私有 Tailnet 成功送达命令并收到回执。服务端用新 SSE ID 重发同一命令键后，收到两次 ACK，执行计数和回执应用计数均为 1。
- 物理网络经过蜂窝 → Wi-Fi → 蜂窝，SSE 后续三次连接使用游标 `6`、`6`、`8`，保持同一 `bootId`。回执 `seq=16` 原样重试，服务端只应用一次。
- 受控深度 Doze 达到 `IDLE`，在该状态和恢复 `ACTIVE` 后均有命令回执。观测期间 SSE 未断开，因此本次验证覆盖 Doze 状态下及退出后的可达性，Doze 断流重连仍待验证。测试后恢复手机初始状态。

### 3.3 维度三：凭据分层——长期凭据（Keystore 保护）与短期令牌（只放内存）

v1.4.1 对凭据的要求是**两层**的，不可混用：

| 层 | 内容 | 计划的硬要求 | 位置 |
| --- | --- | --- | --- |
| **长期凭据** | 节点身份密钥、确需持久保存的长期节点/设备凭据、远程模型凭据 | **不得明文存储**；按 **Android Keystore** 保护 | v1.4.1 §0.19、§2.4 C、§10.2 |
| **短期令牌** | Session Token、命令 Token、短期 Node Token、任何 bearer token | **绝不落盘**——文件、数据库、备份、Outbox 条目一律不行 | v1.4.1 §0.19、§10.2、§15 |

**一条必须点明的口径**：v1.4.1 约束的是长期凭据的**保护方式**与短期令牌的**零落盘**，**没有**要求长期凭据「只放内存」。把节点身份密钥做成「每次重启都要用户重输」是一个**体验取舍**，可以作为一个候选，但**不得**被表述成计划约束，也**不得**被用来推出「长期凭据可以明文落盘」。

#### 3.3.1 长期凭据的三个候选 【待批准】

| | 方案 A：Keystore 保护后落盘 | 方案 B：只放内存 | 方案 C：每次会话一次性派生 |
| --- | --- | --- | --- |
| 形态 | 密钥材料由 Keystore 里的非导出密钥加密，密文落盘（EncryptedSharedPreferences / Keystore AES key） | 进程存活期间由用户**当场输入**读出，进程被杀即丢，下次由用户再输入 | 控制面发一次性挑战，手机用用户口令派生短期密钥，挑战用过即废 |
| 与计划的关系 | **符合** §0.19 / §10.2 点名的 Keystore 保护 | 不违反「不得明文落盘」，但**放弃**了计划点名的 Keystore 保护；是**取舍**不是约束 | 需新增一条协议命令与一套口令派生约定 |
| 体验 | 重启后**自动恢复**，用户不必再输入 | Doze 或系统回收后用户要重新输入一次，频率取决于保活策略（见 §3.4） | 用户输入的是口令而不是密钥，心智负担更大 |
| 泄密面 | 密文落盘；设备解锁状态决定能不能读 | 最小 | 长期密钥不落在设备上 |
| 新增维护面 | 需要 Keystore 集成与轮换策略（其存放边界由 [ADR-A04](ADR-A04.md) 决定） | 无 | 最高 |

**推荐方案 A**，理由：它是计划唯一点名的方式（Keystore），且重启后自动恢复不牺牲节点可用性。**方案 B 保留为「用户宁愿每次重输」时的可选形态**——它不是计划的默认要求。**方案 C 本阶段不推荐**，但记为可选项。

**方案 A 需要显式承认的一点**：密钥**落盘了**（虽然是密文）。仓库「不写进……数据库或日志」的纪律针对的是**明文**与**短期令牌**（`src/node/outbox.ts:18-21`、`docs/015-node-deployment.zh-CN.md:77`），Keystore 保护的密文正是 v1.4.1 §10.2 指定的落地方式。因此这**不是**纪律的放宽，而是纪律在 Android 上的具体实现。

#### 3.3.2 短期令牌：只放内存，永不落盘 【计划约束，无备选】

Session Token（HMAC-SHA256 短期令牌，`src/shared/session-token.ts:15-36`）在**控制面签发、手机内存持有**，用于 `/v1/tools/*`。它：

- **只放内存**：进程退出即失效。控制面侧由 `tokenVersion` 持久化的是「版本号」，**不是 token 本身**（`src/shared/protocol.ts:173-179`、`docs/009-node-protocol.zh-CN.md:96`）。
- 过期后靠 `POST /v1/tools/token/refresh` 续期，普通路由严格拒绝过期 token（`docs/009-node-protocol.zh-CN.md:98`）。
- 断网太久导致连刷新都做不到时，节点用 `token.exchange` 换一个新的，**用节点自己的连接密钥**作鉴权（`docs/026-multi-node.zh-CN.md:222-231`）。

**这一层没有选择**：短期令牌、命令 Token、短期 Node Token 与任何 bearer token **一律只放内存**。理由是它们没有等价的长期凭据可换，手机随时可能被锁屏或被杀进程。仓库既有的对应纪律是「节点不持久化任何凭据」（`src/node/outbox.ts:18-21`）与 v1.4.1 §0.19 的「Outbox Token 不得落盘」。

**因此**：无论 §3.3.1 选 A 还是 B，**短期令牌都只放内存**；待发箱条目里**不含任何 token**，可以安心放事实（`src/node/outbox.ts:18-21`、`docs/026-multi-node.zh-CN.md:191`）。

### 3.4 维度四：Doze 与切网

#### 3.4.1 事实与未知 【未确认】

仓库里**没有**任何 Android / Doze / 电池 / 网络切换相关的代码或文档（对 `src/`、`docs/` 全目录检索 `Android`/`Doze`/`battery` 无命中；`docs/roadmap/MULTI_NODE_PLAN_v1.1.md:31` 与 `docs/roadmap/PHASE3_5_EXECUTION_LOG.md:42` 只把 Android 记为「下一阶段扩展目标」「另行设计」）。

因此本节的所有 Android 平台行为**均为待验证假设**，不是已核对的事实。

#### 3.4.2 三个待验证的问题 【未确认】

| 问题 | 为什么必须问清 | 影响哪个决策 |
| --- | --- | --- |
| **Doze 下长连接能活多久？** | Doze 会限制网络与 wakelock | 决定是否需要前台服务；决定 §3.3.1 方案 B 的「用户重输密钥」频率 |
| **切网（Wi-Fi ↔ 蜂窝）时 SSE 怎么断？** | 换网会让底层 socket 作废 | 决定重连退避与「事件不丢」的保证边界 |
| **系统回收进程后，待发箱还在吗？** | 待发箱是**文件**，只要在应用私有目录就还在 | 决定「进程被杀」是不是「节点离线」 |

**第三问的答案是有利的**：待发箱是**文件**、原子发布、文件名是投递键（`src/node/outbox.ts:555-570`、`:205-210`、`:171-177`），所以**进程被杀不丢事实**。这与桌面节点一致。Android 上的对应物应当是**应用私有目录**里的同样结构——这个对应关系本身就是一条**待验证的实现约束**（见 §6 V-1.3）。

#### 3.4.3 节点服务的生命周期

| | 方案 A：前台服务 | 方案 B：WorkManager 周期任务 | 方案 C：纯被动（只在前台时在线） |
| --- | --- | --- | --- |
| 长时间在线 | 好（但有通知与耗电代价） | 中（最短周期受 Android 限制，通常 ≥ 15 min） | 差 |
| 命令延迟 | 低 | 高 | 不可用 |
| 用户可感知 | 有常驻通知 | 通常无感 | 无感 |
| 可持续接收控制面命令 | 是 | 否 | 否 |

**首版已选** A（前台服务）。用户开启节点后，由原生 `ForegroundService` 持有 §3.2 的出站连接，并通过通知提供停止入口。锁屏、回到桌面和切换应用都应继续接收控制面命令，网络恢复后自动重连。Activity 负责配置、启停和展示状态。

验收时要在 Activity 不可见和锁屏时分别下发真实协议命令并核对确认，再让服务端关闭流，观察重新注册和后续命令能否收到确认。系统暂停或杀死进程时，按 v1.4.1 §5.5、§11 Phase 4 验证恢复和失败语义，包括重认证、补交已持久化回执或报告中断。深度 Doze 和系统回收要分别取证。

§3.2.4 的真机结果来自独立传输试点。正式 APK 的节点服务、系统回收后的任务对账与回执各自需要验收证据。

### 3.5 维度五：模型凭据

#### 3.5.1 既有形状 【仓库已核对】

- 模型是**节点自己的能力，不是控制面的**：`docs/015-node-deployment.zh-CN.md:89`。
- 节点 profile 要同时挂 `agent-default-model`（provider/model/reasoningEffort）与一个 provider 行（通过 `apiKeyEnv` 指定环境变量）：同文件 `:91`。
- 凭据放**专用的** `$DSH_HOME/.credentials.yaml`（`refs.<apiKeyEnv 指定的变量名>`）或同名环境变量；文件属主/ACL 只给服务账号；**不要复制进 profile 目录、仓库或示例**：同文件 `:92`。
- 缺模型行时节点仍能启动，但第一次模型回合会以 `agent ... has no provider/model` 失败：同文件 `:94`。
- 控制面 `PM_PROFILE`/`WORKER_PROFILE` **不填 `model`**，路由由节点 profile 的默认值决定：同文件 `:95`。
- 控制面侧的模型选择（Router）走 console preferences 的 `provider`/`model`（`src/control/server.ts:102-105`、`src/control/control-plane.ts:1996-1999`），**那是控制面的模型，不是节点的**。

#### 3.5.2 Android 上的三个候选 【待批准】

| | A：用户每次输入 API Key，只放内存 | B：Keystore 加密后落盘 | C：手机不持有模型凭据，模型推理在别处 |
| --- | --- | --- | --- |
| 与计划的贴合度 | 符合「不得明文落盘」，但**放弃了** §2.4 C / §10.2 点名的 Keystore 保护——是取舍不是约束 | **符合** v1.4.1 §2.4 C 与 §10.2 的**明确要求** | 不适用 |
| 体验 | 差（每次输入） | 好 | 取决于拓扑 |
| 泄密面 | 最小 | 中 | — |
| 离线可用 | 是 | 是 | 否 |

**推荐 B（Keystore 保护）**，理由是 v1.4.1 §2.4 C 与 §10.2 的**明确要求**：若采用设备直连模型服务，凭据**必须**由 Android Keystore 保护，**禁止**明文写入普通配置、日志或 Room。**方案 A（每次输入、只放内存）保留为「用户宁愿每次重输」时的可选形态**，但它**不是**计划的默认要求，也不得被表述成计划约束。

**方案 C 的适用场景值得记一笔**：如果 §3.2 最终选 A 拓扑（手机只做客户端），而模型推理仍然发生在**桌面 DSH**（即手机只是一个终端/显示器，而不是执行宿主），那么手机**根本不需要模型凭据**。这是一个真实存在的架构选项，但**本 ADR 不推荐**，因为它把「Android 原生 Agent」降级成了一个远程终端，与 §1.2 的「手机 Node 在 Android 原生层独立实现」冲突。

### 3.6 各维选项汇总

| 维度 | 推荐 | 备选 |
| --- | --- | --- |
| 身份 | **方案 A**：新增 `kind = "android"`，`backendId = "android-native"` | B（**真正运行**既有后端；与当前产品方向不符，**不作可选回退**）／ C（先走试验通道） |
| 兼容回退 | **不支持旧控制面 + Android 组合** | 无——「让旧控制面把 Android 当 `dsh`」已被 §1.3 排除，**不再是备选** |
| 拓扑 | **试点已选方案 A**：手机主动 HTTPS 出站，SSE 收命令，POST 交观察；真机已验证私有 Tailscale 上的实际蜂窝数据接入和切网恢复 | 历史备选 B（长轮询）／ C（手机服务方） |
| 长期凭据 | **方案 A**：Keystore 保护后落盘（§3.3.1） | B（只放内存，用户重输）／ C（挑战应答） |
| 短期令牌 | **只放内存、永不落盘**（计划约束） | 无 |
| 存活性 | 用户启停原生前台服务，锁屏和切应用后继续接令，断线自动重连 | 系统回收的恢复与任务对账须独立验证 |
| 模型凭据 | **方案 B：Keystore 保护**（§3.5.2） | A（只放内存）／ C（推理不在手机） |
| 协议变更 | **由本 ADR 批准**：版本策略、Schema、兼容与回滚、测试同步 | 无——**独立于 APK 布局**，不预设「版本不动」或「只在文件尾部追加」 |

---

## 4. 对各端的影响

### 4.1 控制面（桌面）

| 影响项 | 内容 |
| --- | --- |
| 白名单 | `BackendKind`、`KNOWN_NODE_BACKENDS`、节点侧 `BACKENDS`、Token `BACKENDS` 四处同步加 `'android'` |
| 传输 | 方案 A 由控制面提供 Android 出站节点的命令流和观察上行入口。正式配置字段待批准，桌面 `HttpNodePort` 的 `url` 保持桌面节点地址语义 |
| 兼容回退 | §3.1.3 的两处口径（部署期 fail-fast、运行期读作 `dsh`）需要为 Android **显式写清**，不能靠默认 |
| 选路 | `@node:<nodeId>` 与 `targetNodeQuote` 复核**天然可用**，无需改动：既有实现见 `src/control/fast-router.ts:689`（`@node:([A-Za-z0-9._-]*)`）与 `src/control/router-handoff.ts:378-402`（逐字摘录必须来自本人这条请求，且不能同时点名另一台节点） |
| 能力矩阵 | Android 公布哪些能力由它自己决定；控制面按 `backendCapabilitiesOf` 读回（`src/shared/protocol.ts:882-890`），不支持的按钮禁用 |
| 事实落库 | `node_bindings` / `ticket_targets` / `assignment_targets` 三张表已带 `node_id`/`backend_id`，**Android 不需要新表**（`src/control/node-bindings.ts:32-50`） |
| 审计 | `AuditKind` 需要新增 `'android'`？**不需要**——`AuditKind` 记的是「对什么种类的东西做了动作」，机器身份由 `node_id`/`backend_id` 承担（`src/control/console-audit.ts:14-15`、`:24-32`） |

### 4.2 Android 节点（手机）

| 影响项 | 内容 |
| --- | --- |
| 协议面 | 要实现节点协议的一侧：`node.register` 的应答（`node.status` 事件）、`/commands` 的等价入口、`/events` 的等价出口、待发箱 |
| 待发箱 | 必须复刻：原子发布、投递键 = `sha256([nodeId,ticketId,assignmentId,callKey])[:32]`、文件名即键、`dead-letter/`、无限次重试 + 有界退避、单飞锁（`src/node/outbox.ts:165-177`、`:205-210`、`:398-462`、`:555-570`） |
| 工作区 | 若手机跑工单，必须实现逻辑工作区键解析与越界拒绝（`src/node/workspace-resolver.ts:127-166`）——**首版建议不实现**：手机不跑 Git 工作区 |
| 能力 | 首版建议只公布 `session-resume` 之外的最小集合；**不公布** `git-review-diff`（手机没有 Git 工作区语义） |
| 凭据 | §3.3（长期凭据）与 §3.5（模型凭据）的裁决落地 |
| 凭据落盘 | **长期凭据按裁决由 Keystore 保护**（§3.3.1）；**短期令牌一律只放内存**（§3.3.2）→ 待发箱条目里**不含任何凭据**（与桌面节点一致，`src/node/outbox.ts:18-21`） |

### 4.3 桌面 DSH 节点

**零影响。** DSH 节点继续跑 `dsh` profile、继续用 `kind = 'dsh'`、继续用 `SUPERAGENT_NODE_TOKEN` 环境变量（`docs/015-node-deployment.zh-CN.md:89-95`）。`SUPERAGENT_NODES` 清单里多一项或多一项，互不影响：每台节点**各自**的 token，一台泄露不打开其他节点（`docs/026-multi-node.zh-CN.md:47`）。

**唯一的交叉点**：如果桌面控制面同时挂着桌面节点与 Android 节点，**Router 只能活在一台机器上**（`src/control/node-registry.ts:131-135`：恰好一台 `isPrimary: true`）。Android 节点**不能**是主节点（Router 是 DSH 角色，`docs/009-node-protocol.zh-CN.md:25`；节点只 ensure PM/Worker/Router/manager，`src/node/adapter.ts:36-41`）。**Android 必须配 `isPrimary: false`。**

---

## 5. 迁移、兼容与回滚

### 5.1 迁移步骤（若 A01 获批）【待批准】

1. **协议变更在本 ADR 内批准**：对 `protocol.ts`、`BackendKind` 与四处白名单、能力矩阵、Schema 的任何改动，须在本 ADR 获批时一并决定**版本策略、兼容范围、升级顺序、回滚方式与测试同步**。**这与 APK 放在哪个仓库无关**（布局见 [ADR-A05](ADR-A05.md)），因此本 ADR **不预设**「版本号不动」或「只在文件尾部追加」——那属于其它文档的跨文档臆断，本 ADR 不继承。
2. **四处白名单同步**（若新增 `kind = "android"`）：`src/shared/protocol.ts:114`、`src/control/node-registry.ts:31`、`src/node/command-validation.ts:37`、`src/shared/session-token.ts:64`。
3. **版本策略裁决**：若裁决维持 `NODE_PROTOCOL_VERSION = 1` 且以**追加**方式扩展命令，则必须同时确认控制面、节点命令校验、Session Token、能力矩阵、文档与测试**全部同步**（`src/shared/protocol.ts:14`、`src/node/command-validation.ts:42-45`、`src/control/http-node.ts:261-262`）；若裁决升版本或引入新 Schema，则一并给出**升级顺序与旧节点兼容结论**（旧节点拒绝新命令、旧控制面从不发它，是既有纪律：`src/shared/protocol.ts:400-402`、`:415-417`、`:439-442`、`:459-461`）。
4. **桌面 DSH 节点不升级也能继续工作**：它不带 `backendId` 时不触发 mismatch 判定（`src/control/node-registry.ts:446-451` 的条件是 `advertised !== undefined && advertised !== '' && advertised !== entry.config.backendId`）。
5. **Android 节点上线**：`SUPERAGENT_NODES` 增加一项，`isPrimary: false`，`backendId: "android-native"`。

### 5.2 兼容矩阵

| 控制面 | Android 节点 | 结果 |
| --- | --- | --- |
| 新 | 新 | 正常（主路径） |
| 新 | 旧（无 `backendId`） | Android 拒绝标为在线。桌面节点继续按既有逻辑兼容省略值 |
| 旧 | 新 | 旧控制面不认 `kind = android`：**启动失败**并指出是哪一条（`src/control/node-registry.ts:116-119`）。Android 节点要求控制面 ≥ 某一版本；**不允许**用 `kind = dsh` 上线来「迁就」旧控制面（§1.3） |
| 旧 | 旧 | 不变 |

### 5.3 回滚

| 回滚动作 | 后果 |
| --- | --- |
| 控制面回滚到旧版 | 先在新版停用 Android 派工并保留原绑定。若旧版未验证可安全打开含 Android 绑定的库，使用启用 Android 前的快照回滚，记录快照后数据的保留方案 |
| Android 节点停用 | 从 `SUPERAGENT_NODES` 移除该节点。**该节点上正在跑的工单不会自动改派**——工单固定在原节点上，重试、换派工、控制面重启都不会把它带回别处（`docs/026-multi-node.zh-CN.md:117-128`）。这是**既有语义**，不是 Android 引入的新问题 |
| 回滚后遗留的 Android 待发箱 | 条目留在手机本地 `outbox/`，进 `dead-letter/` 的保留原因（`src/node/outbox.ts:481-486`）。**条目里没有凭据**，所以旧控制面看得到也不会误用 |
| 协议变更被回滚 | 回滚范围由本 ADR 批准时的**版本策略与回滚方案**决定；已发布的新命令在旧代码路径上必须完全不受影响（`src/shared/protocol.ts:400-402`、`:415-417`、`:439-442`、`:459-461`） |

---

## 6. 验证矩阵（Phase 1 只列草案，不执行）

> 下列用例**本阶段不执行**。它们是 Phase 1 之后实施阶段的验收草案，形式对齐仓库既有的验收口径。

| 编号 | 用例 | 断言 | 依据 |
| --- | --- | --- | --- |
| V-1.1 | Android 节点注册 | `node.register` 被接受；`node.status` 上报 `backend: "android"`、`backendId: "android-native"`、`bootId` 非空 | `src/shared/protocol.ts:327-345` |
| V-1.2 | **不冒充** | 控制面把 Android 节点的 `kind` 读作 `android` 而**不是** `dsh`；控制台显示为 Android | `src/control/control-plane.ts:3455`（回退不得命中） |
| V-1.3 | 进程被杀后的事实 | 手机进程被杀 → 重启 → 待发箱条目仍在 → 补交后控制面**只记一次** | `src/node/outbox.ts:555-570`、`:205-210`、`src/control/inbound-report-dedup.ts:24` |
| V-1.4 | 后端不匹配 | 配置 `backendId: "android-native"`、节点报 `"dsh"` → 节点读作离线 | `src/control/node-registry.ts:446-451` |
| V-1.5 | 令牌隔离 | `backend: "android"` 的令牌开不了 `dsh` 路由，反之亦然 | `src/shared/session-token.ts:92` |
| V-1.6 | 身份隔离 | Android 节点的连接密钥开不了桌面节点的门 | `src/control/node-credential.ts:29-49` |
| V-1.7 | 断网续期 | 断网超 TTL 后，`token.exchange` 用**节点自己的密钥**换新令牌成功；错后端/错节点/已撤权 → 403 | `src/control/node-token-exchange.ts:80-193` |
| V-1.8 | 凭据不落盘 | 待发箱条目与手机本地文件里**搜不到**任何 token；节点日志不含凭据 | `src/node/outbox.ts:18-21` |
| V-1.9 | 选路 | 控制台 `@node:<androidNodeId>` → 工单落在 Android 节点；节点离线时**拒绝且不回退主节点** | `src/control/fast-router.ts:689`、`docs/026-multi-node.zh-CN.md:88-93` |
| V-1.10 | 能力诚实降级 | Android 不公布 `git-review-diff` → 控制台不显示该能力；不公布 `turn-interrupt` → 回合打断按钮禁用并返回 `UNSUPPORTED_CAPABILITY` | `src/shared/protocol.ts:882-890`、`docs/roadmap/MULTI_NODE_PLAN_v1.1.md:153-154` |
| V-1.11 | 主节点约束 | 清单里出现第二个 `isPrimary: true` → **启动失败并说明是哪一条** | `src/control/node-registry.ts:131-135` |
| V-1.12 | 离线停止对账 | Android 节点离线时点停止 → 停止被接受并持久化、控制面如实说没停成、恢复/改派被拒；节点回来后只向**那台**节点再问一次 | `src/control/pending-stops.ts:24-32`、`docs/026-multi-node.zh-CN.md:269-280` |

---

## 7. 许可证与维护成本

### 7.1 许可证

| 项 | 结论 | 依据 |
| --- | --- | --- |
| 本仓库 | **GPL-3.0-or-later** | `LICENSE`、`package.json` 的 `"license": "GPL-3.0-or-later"` |
| 上游 dsh-superagent 原型 | **MIT**，版权与声明保留在 `LICENSE-MIT` | `NOTICE`（上游 commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`） |
| Android 节点代码的归属 | **待 A05 裁决**，但**义务不由仓库布局决定**：Android 侧代码是否构成 GPL-3.0-or-later 组合、因而是否触发源码提供义务，取决于**实际代码来源、组合方式与所用许可证**，需要法律判断 | v1.4.1 §1.3/§1.4；本 ADR 不下结论，见 [ADR-A05](ADR-A05.md) |
| Android 平台依赖（SDK / Kotlin / Gradle / AndroidX） | **【Phase 0 已核对】**——Phase 0 差异报告已确认：FTS5 是既定基线；Compose、WorkManager、外部 MCP **仍是候选方向**；AndroidX、MCP、向量依赖**未锁定**，**未做 SBOM**。本 ADR 仍未联网核对具体版本与许可证，**不得假定任何具体版本的许可证状态** | Phase 0 差异报告「第三方初查」节；见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md) |

### 7.2 维护成本

| 成本项 | 量级 | 说明 |
| --- | --- | --- |
| 控制面白名单改动 | **小**（4 处，每处一行） | 但属协议面，改动需要回归 |
| 控制面反向传输路径 | **中–大** | 拓扑 A 需要新的传输实现；拓扑 C 为零 |
| Android 节点实现 | **中–大** | 要复刻待发箱的原子发布、投递键、重试、单飞（`src/node/outbox.ts`） |
| 协议变更（版本 / Schema / 测试） | **中** | 4 处白名单 + 类型 + 能力矩阵 + 文档 + 测试；**版本策略与兼容范围由本 ADR 批准决定**，不预设为「不动版本号」 |
| 双端联调 | **中** | 需要一台真机 + 一台桌面控制面 |
| 长期维护 | **高**（若采纳拓扑 A） | 手机的系统更新、厂商 ROM 的后台限制、Doze 策略都会影响节点存活；桌面节点没有这一类维护负担 |

**成本上的关键提示**：Android 侧真正贵的不是协议，而是**平台生命周期**。桌面节点跑在用户自己维护的机器上；手机节点的可用性由厂商 ROM 决定。因此本 ADR 建议**首版把「长时间在线」排除在范围外**（§3.4.3），把不确定性关在门外。

---

## 8. 待项目负责人裁决的事项

| 编号 | 事项 | 本 ADR 的建议 |
| --- | --- | --- |
| **Q-1.1** | Android 身份 | 已确认原生 `kind = "android"`，每台手机独立 `nodeId` 和凭据。首片采用节点内固定 `backendId = "android-native"` 作为实现约定（§3.1） |
| **Q-1.2** | 是否支持「旧控制面 + Android 节点」 | 已确认 Android 接入需要升级控制面。现有桌面节点兼容与迁移按 §5 的实现计划验收 |
| **Q-1.3** | 双向拓扑及试点 | **已选方案 A**。手机经私有 Tailscale 主动出站，SSE 接收命令，独立 HTTPS POST 上行观察。真机确认蜂窝数据、切网重连和回执去重，并记录受控 Doze 期间及退出后的可达性。Doze 触发断流后的重连仍待验证（§3.2.4） |
| **Q-1.4** | 长期身份/设备凭据的存放 | 已确认由 Android Keystore 保护（§3.3.1）。短期令牌只放内存 |
| **Q-1.5** | 模型凭据的存放 | **Keystore 保护**（§3.5.2 方案 B），不得明文写入配置、日志或 Room |
| **Q-1.6** | 首版连接和恢复 | 已确认由原生前台服务持有连接。切后台和锁屏后继续收命令，断线时自动重连。按 §3.4.3 验收 |
| **Q-1.7** | 首版是否要求 Android 跑工单工作区 | **不要求**；不公布 `git-review-diff`（§4.2） |
| **Q-1.8** | Android 工程放本仓库还是独立仓库 | 交 [ADR-A05](ADR-A05.md) 裁决，本 ADR 不预判 |
| **Q-1.9** | 协议变更的授权与范围（版本策略、Schema、兼容与回滚、测试同步） | **在本 ADR 内批准**，**独立于 APK 布局**；不预设「版本不动」或「只在文件尾部追加」 |

---

## 9. 本 ADR 明确未做的事

- 没有创建 Android 工程、Gradle 配置或任何 Kotlin 源码。
- 没有修改 `protocol.ts` 或任何白名单。
- 没有添加依赖、没有运行构建或测试、没有操作手机。
- 没有修改主目录 `next` 或任何全局配置。
- 没有 git add / commit / push，没有改动 Git 引用。
- **没有修改**协议、白名单、Schema、文档或任何既有测试——协议变更的授权与范围由本 ADR 批准（Q-1.9），本阶段只提出方案。

---

## 10. 本阶段的证据边界（如实记录）

本 ADR 的两类外部依据已在本工作树读取：

| 依据 | 位置 | 状态 |
| --- | --- | --- |
| v1.4.1 原文 | `.artifacts/android-native-phase1/PLAN.md` | **已读取**——§1–2、§5–6、§8、§11、§13、§16 已逐条复核 |
| Phase 0 差异报告 | `.artifacts/android-native-phase1/GAP.md` | **已读取** |

**两条路径都在本工作树内但被 Git 忽略**，因此它们**不在本次交付物里**；引用它们的结论在入库前须由项目负责人复核。

**仍未做的核验（如实声明）**：

- **没有联网**核对第三方库的最新版本、发布渠道或许可证文本——第三方结论只采用 Phase 0 差异报告已记录的那几条（见 §7.1 与 [SPIKE_PREPARATION](SPIKE_PREPARATION.md)）；
- **没有**下载 AAR / Native 产物、**没有**解析 POM、**没有**编译、**没有**做 SBOM；
- Doze 与切网的真机观测见 §3.2.4。Doze 断流重连、Keystore、自动备份与 `AccessibilityWindowInfo` 命中校验仍待真机验证。

---

## 11. 相关文档

- [ADR-A02：手机侧授权与本地任务边界](ADR-A02.md)
- [ADR-A04：手机侧状态、备份与恢复](ADR-A04.md)
- [ADR-A05：Android 工程的仓库布局](ADR-A05.md)
- [SPIKE 准备说明](SPIKE_PREPARATION.md)
- [节点协议](../../009-node-protocol.zh-CN.md) · [多节点部署与离线恢复](../../026-multi-node.zh-CN.md) · [控制面 TLS](../../016-control-plane-tls.zh-CN.md) · [节点部署](../../015-node-deployment.zh-CN.md)
