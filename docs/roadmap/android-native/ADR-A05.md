# ADR-A05：Android 工程的仓库布局

> **状态**：方案 A 已获项目负责人批准用于独立本地 Spike。正式工程布局待裁决。
> **适用分支**：`feat/android-worker`（工作树 `C:/Users/Max/.codex/worktrees/android-worker/superagent`），基线 SHA `4be0a2bd2924ee17a39a3be15a91932f136373c0`
> **上位依据**：[多节点部署与离线恢复](../../026-multi-node.zh-CN.md)、[跨设备协作实施计划](../MULTI_NODE_PLAN_v1.1.md)（§2.2 模块路径与协议文件隔离表）、[节点协议](../../009-node-protocol.zh-CN.md)、[NOTICE](../../../NOTICE)、[LICENSE](../../../LICENSE)
> **本文件的效力**：本文件记录已批准的 Spike 布局及正式工程布局的备选项。Phase 1 只起草文档，Phase 2 按上方状态推进。
>
> **证据分层**：同 [ADR-A01](ADR-A01.md) §开头的表。

---

## 决定

2026-11-26，项目负责人在对话中选择 **A**。Phase 2 使用位于项目父目录的独立本地 Spike。现有 Superagent 工作树保留规划与结果，Spike 不引入上游 fork 或远程发布。正式 Android 工程的仓库布局在 Spike 后另行裁决。

## 0. 这个 ADR 与其它 ADR 的关系

本 ADR 决定**工程布局**，因此它**影响**另外三份 ADR 的落地位置，但**不裁决**它们的技术语义：

| 依赖方向 | 内容 |
| --- | --- |
| [ADR-A01](ADR-A01.md) → A05 | A01 要决定 `kind` / `backendId` / 拓扑；**「Android 代码放在哪」只影响跨仓库的协议同步成本**（同仓可同源引用），**不影响**协议版本与 Schema 的裁决——后者属于 A01（Q-1.9） |
| [ADR-A02](ADR-A02.md) → A05 | A02 的 Policy Gateway 是 Kotlin 代码，它的**模块路径**由布局决定 |
| [ADR-A04](ADR-A04.md) → A05 | A04 的待发箱目录、Keystore 集成、自动备份排除规则，都在 Android 工程里 |
| [SPIKE 准备说明](SPIKE_PREPARATION.md) → A05 | Spike 要能跑起来，需要工程骨架；骨架按 §2 的优先级建议用**独立本地工程**，**不因 A05 未批准而停摆** |

**A05 不是 A03 / A06 的前置。** 按 v1.4.1 §13 的 Just-in-Time 时序：**ADR-A03**（本地检索 / 向量、候选提交与只读下行）在 **Phase 2 / 3 Spike 完成后**起草并裁决（Phase 5 候选接入前定案）；**ADR-A06**（文档引擎与本地离线模型）在 **Phase 7 或独立本地模型 Spike 完成后**起草并裁决。**不存在**「必须先批准全部 ADR 才能开始 A03 / A06」这条前置——v1.4.1 里没有它，本 ADR 也不设它。

---

## 1. 背景与范围

### 1.1 现状 【仓库已核对】

| 事实 | 位置 |
| --- | --- |
| 本仓库是 **TypeScript / Node.js** 控制面 + 节点；构建产物 `lib/`（`tsdown.config.ts`） | `package.json`、`tsdown.config.ts` |
| Node 版本 | `engines.node = "^22.19.0 \|\| >=24.0.0"`；README 记录测试环境为 **Node.js 26.12.1**（`README.zh-CN.md:3`） |
| 包管理器 | `packageManager: "pnpm@11.7.0"`（`package.json`） |
| 包**是私有的** | `package.json` 的 `"private": true` |
| 许可证 | **GPL-3.0-or-later**（`LICENSE`、`package.json`）；上游 dsh-superagent 原型为 **MIT**（`LICENSE-MIT`、`NOTICE`，上游 commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`） |
| 仓库**没有** CI 配置 | `.github/` 目录**不存在**（本工作树核对） |
| 仓库**没有** Android / Gradle / Kotlin 任何文件 | 全目录检索无命中；`docs/roadmap/MULTI_NODE_PLAN_v1.1.md:31` 与 `docs/roadmap/PHASE3_5_EXECUTION_LOG.md:42` 只把 Android 记为「下一阶段扩展目标」「另行设计」 |
| 既有的跨分支隔离纪律 | 「严禁与 `next` 主线共用工作目录、测试 SQLite 数据库或测试 `DSH_HOME`」；模块路径、SQLite 表名、`protocol.ts` 尾部区块三张隔离表 | `docs/roadmap/MULTI_NODE_PLAN_v1.1.md:16`、`:132-139` |

### 1.2 「本地-only」约束是什么

这条约束来自两处【仓库已核对】：

1. **不 fork 上游、只本地开发**：本仓库是「an independent derivative of the dsh-superagent research prototype」，「**Changes in this repository are independently maintained by imx123**」（`NOTICE:16-19`）。它**不**向上游贡献，也**不**与上游保持同步。
2. **本仓库的产物是私有的**：`"private": true`（`package.json`），不发布到 npm。

因此「本地-only」对 Android 工程的含义是：

| 约束 | 具体含义 |
| --- | --- |
| **不 fork 上游** | Android 工程**不是**上游 dsh-superagent 的一部分，也**不**向上游提交 |
| **只本地开发** | Android 工程的代码在**本机/本团队**演进，不发布为公开包 |
| **归属清晰** | 谁维护、什么许可证、发布到哪里，都由本项目决定 |
| **可离线构建** | 构建所需的依赖需要在国内镜像可得（见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md)） |

**分发目标（v1.4.1 §1.3 已明确）**：本项目**面向个人使用**，并**计划在 GitHub 开源**；**不以 Google Play 上架为目标**，也**不把 Play 商店政策审核**作为技术选型或验收门槛。仍须遵守 Android OS 本身的 API、权限与安全机制。

**因此**：本 ADR **不**把「上架应用商店」当作布局决策的前提，也**不**把「将来一定对外分发」当作既成事实。

### 1.3 本 ADR 要回答的

> **Android 原生 Agent 的代码放在哪里？**

两个候选（任务要求至少两项）：

- **方案 A**：**隔离的独立本地工程**（独立仓库，独立 Gradle 构建，不进本仓库）。
- **方案 B**：**同仓隔离的 Android 工程**（本仓库内一个独立目录，独立 Gradle 构建，与 `src/` 完全隔离）。

本 ADR 还需要给出一个**第三选项**，因为前两者各有一个结构性问题：

- **方案 C**：**同仓但用子模块/子树**引入外部 Android 仓库。

---

## 2. 三个方案的详细对比

### 2.1 方案 A：隔离的独立本地工程

**形状**

```text
E:/projects/super personal assistant/
├── superagent/            ← 本仓库（TypeScript 控制面 + 桌面 DSH 节点）
│   └── docs/roadmap/android-native/   ← 本 ADR 与其它 ADR
└── superagent-android/    ← 独立的 Android 工程（独立仓库）
    ├── settings.gradle.kts
    ├── build.gradle.kts
    ├── gradle/libs.versions.toml
    └── app/src/main/kotlin/...
```

两个仓库**各自**构建，**各自**的 CI/本地流程，**各自**的许可证。

**优点**

1. **代码关系更清晰**：Android 工程与本仓库的**谱系关系**一眼可见。但**义务不由布局决定**：Android 侧是否构成 GPL-3.0-or-later 组合、因而是否触发源码提供义务，取决于**实际代码来源、组合方式与所用许可证**（v1.4.1 §1.4）。**独立仓库本身不解决**这个问题，需要法律判断。
2. **构建彻底解耦**：`pnpm build`（tsdown）与 `./gradlew assembleDebug` 是两个互不影响的命令链。Gradle 的 JDK 版本要求、AGP 版本、SDK 版本**不会**污染 TypeScript 那条链。
3. **依赖面独立**：Android 侧的第三方依赖（Kotlin 库、Compose 等）与 `pnpm-lock.yaml` 分开。**本仓库的 `pnpm install` 不会因为 Android 侧某个依赖挂掉而失败**——这对桌面侧是关键的保护。
4. **符合「管理方式独立」**（§1.2 的用户约束：手机 Node 在 Android 原生层独立实现，管理方式独立）。独立仓库是「管理方式独立」的最直接落地。
5. **不 fork 上游的要求天然满足**：它压根不在上游谱系里。
6. **提交历史干净**：`feat/android-worker` 分支上的提交全是控制面/节点侧的改动；Android 侧的历史在自己的仓库里，不与桌面侧交织。

**代价**

1. **协议契约要跨仓库同步**。节点协议的**尾部区块**（`src/shared/protocol.ts` 的 `MULTI-NODE & ADAPTER V1` / `COORDINATION & MEMORY V1` 区块，`docs/roadmap/MULTI_NODE_PLAN_v1.1.md:138`）是双方共同引用的东西：
   - 若 Android 侧要把协议类型**生成**成 Kotlin 代码，需要一个**跨仓库的生成步骤**（谱系文件 + 生成器 + 版本钉住）；
   - 若靠**手抄**，则必然漂移。
   - **这是方案 A 的最大成本**，不是小问题。
2. **版本协调**：Android 工程要知道「我这个版本对应控制面的哪个版本」。需要一个明确的版本对应关系（建议：Android 侧声明它实现的 `protocolVersion` 与它依赖的能力名集合）。
3. **本地操作要跨两个目录**：验收一次要开两个终端、开两个工作树。
4. **文档要跨仓库**：本 ADR 这类文档在本仓库，而实现说明在 Android 仓库。

### 2.2 方案 B：同仓隔离的 Android 工程

**形状**

```text
E:/projects/super personal assistant/superagent/     ← 一个仓库
├── src/                     ← 现有 TypeScript 控制面与节点
├── docs/roadmap/android-native/   ← 本 ADR 与其它 ADR
├── android/                 ← 新增：隔离的 Android 工程
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   └── app/src/main/kotlin/...
├── package.json             ← pnpm
├── pnpm-lock.yaml
└── gradle/                  ← Gradle wrapper
```

**注意**：Gradle 的 `settings.gradle.kts` 放在仓库根会和 `pnpm` 的 `package.json` 共处。这**可行**（Gradle 不介意同目录有 `package.json`），但要小心 `settings.gradle.kts` 的 `rootProject.name` 与 Gradle wrapper 的位置。

**优点**

1. **协议契约同源**：Android 侧可以直接引用仓库里的**权威协议来源**（`src/shared/protocol.ts`），或者从它**生成** Kotlin 类型。**这是方案 B 最大的好处**——它直接消掉方案 A 的成本 1。
2. **一次提交、一次推送、一份文档**。协议变更与 Android 实现变更在**同一个 commit** 里，评审时能看到两边的对应关系。
3. **一次 clone 就有全部**。新人不需要知道有两个仓库。
4. **分支天然对齐**：Android 的实现分支和它对应的控制面分支可以放在一起（比如都在 `feat/android-worker`）。

**代价**

1. **许可证被绑定**：Android 工程随本仓库**整体**以 GPL-3.0-or-later 分发（`LICENSE`）。这是**最实质的代价**——GPL-3.0 对分发有强制的源码提供义务，若 Android APK 要分发（哪怕只给自己），GPL 的传染性就会成为实际约束。
2. **构建工具链混在一仓**：`pnpm` 与 Gradle 两套工具链共存。Gradle 需要特定 JDK；本仓库的 `pnpm check`（typecheck + test + build）不受影响，但**仓库根多出一堆 Gradle 文件**，`pnpm pack` 的 `files` 字段需要显式排除（否则 Android 源码会被打进 npm 包——虽然 `private: true` 让 `pack` 不用于发布，但 `files` 字段仍要正确）。
3. **`pnpm install` 与 Gradle 各自下载依赖**，两者互不感知；国内镜像配置也要配两套（`~/.npmrc` 与 `gradle.properties`/`init.gradle`）。
4. **仓库体积与工具链负担**：`gradle/wrapper/gradle-wrapper.jar` 是二进制文件；本仓库 `.gitattributes` 需要处理（见下）。
5. **CI 缺失的现状下没有缓解**：本仓库**没有** CI（`.github/` 不存在），所以「同仓 = 一条 CI 流水线」这个好处目前**兑现不了**——同仓只是把两个东西放在一个目录，不自动让它们一起被验证。
6. **与「管理方式独立」的张力**：同仓意味着同一套提交规范、同一个 CODEOWNERS、同一个发布节奏。用户的约束是「管理方式独立」，同仓**弱化**了这一条。

### 2.3 方案 C：同仓，但用 Git 子模块/子树引入外部 Android 仓库

**形状**

```text
superagent/
├── src/
├── android/          ← 一个 git submodule，指向 superagent-android 仓库
└── .gitmodules
```

**优点**

1. **两仓库，但一次 clone**：`git clone --recurse-submodules`。
2. **协议契约可以跨仓库引用**：submodule 的路径在仓库内，Android 侧仍能引用仓库里的协议来源（与方案 B 一样）。
3. **许可证可以独立**：被引用的仓库保留自己的许可证；GPL 的传染性按**各仓库分别**判断。
4. **历史分开**。

**代价**

1. **子模块的管理负担是出了名的**：clone 要记得 `--recurse-submodules`；子模块的指针要手动更新；CI 里子模块拉不到就是构建失败；「我改了子模块里的代码但忘了提交」是经典事故。
2. **本地-only 约束下更别扭**：本仓库不向上游贡献，引入子模块却指向一个**本团队自己**的仓库——用子树（subtree）或干脆两个普通目录更简单。
3. **协议生成的谱系文件**仍要跨仓库同步（同方案 A 的成本 1），只是路径上更绕。

**建议**：**不推荐**。子模块的收益（一次 clone）不足以抵消它的运维负担，尤其是在只有本机开发、还没有 CI 的当下。

### 2.4 三方案对照表

| 维度 | A：独立仓库 | B：同仓隔离 | C：同仓 + 子模块 |
| --- | --- | --- | --- |
| 分发义务 | **按实际代码来源 / 组合 / 许可证判断**（布局不决定） | 同左；同仓时组合关系更直观 | 同左 |
| 协议契约同源 | **否**（需跨仓库生成/手抄） | **是** | 是（路径可达） |
| 构建链互不干扰 | **是** | 否（两套共处一仓） | 是 |
| 桌面侧依赖面隔离 | **是** | 否（Gradle 文件在仓库根） | 是 |
| 提交历史分开 | **是** | 否 | 是 |
| 管理方式独立 | **是** | 部分 | 部分 |
| 运维负担 | 低（两个目录） | 低 | **高**（子模块） |
| 一次 clone 得到全部 | 否 | **是** | 是（需 `--recurse-submodules`） |
| 本仓库 `pnpm` 流程受污染 | **否** | 轻微（`files` 字段、`.gitattributes`） | 否 |

---

## 3. 推荐

### 3.1 推荐：**Spike 阶段用独立本地工程（方案 A）**；正式工程布局**不预先裁决**

v1.4.1 §1.3 与 §11 Phase 1 给出的优先级是：「**Android Spike 应放在独立工程、独立仓库或明确隔离的实验目录中**；主 TypeScript 仓库只保存规划、ADR、执行日志和验证结论，**除非 ADR-A05 批准将 Android 工程纳入主仓库**」。据此：

**建议**：Spike 与 Phase 4 之前的工程准备**按独立本地工程（方案 A）推进**。理由：

1. Spike 只验证「能不能构建、能不能连、能不能被控制面认出来」（见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md)），**与 APK 的最终布局无关**。
2. 独立工程**不污染**桌面侧的 `pnpm` 依赖面与构建链；Spike 阶段的任何 Gradle / AGP / JDK 版本问题都不会波及 `pnpm check`。
3. v1.4.1 §11 Phase 1 把 **ADR-A05 定在「本阶段即可裁决」**，因此**正式布局可以在 Spike 拿到事实之后再定**，不必在 Spike 之前预设。

**同时保留一个待项目负责人批准的选项**：**同仓 `android/` 独立 Gradle 根 + CI**（方案 B）。它有真实优势——协议契约**同源**引用仓库里的权威协议来源（§2.2 优点 1）、一次 clone 得到全部、分支天然对齐。**但本 ADR 不预先裁决它**：布局由项目负责人在 A05 裁决时定（Q-5.1）。

**一条必须点明的口径**：**分发义务取决于实际代码来源、组合方式与许可证，不按仓库布局推断。** 「同仓 = 必然被 GPL 传染」「独立仓库 = 可以自选 MIT/Apache」这两种说法**都不成立**：

- 同仓时，若 Android 侧与本仓库构成一个**组合作品**，则随 GPL-3.0-or-later 分发；
- 独立仓库时，若 Android 侧是本仓库的**衍生作品**，GPL 的义务**依然**适用；
- 具体判断需要法律意见，本 ADR **不预判**，只确保**任何布局都不掩盖实际组合关系**。

**方案 B 的真实优势（若裁决为 B）**：协议契约**同源**是压倒性的优势。节点协议是**双方共同实现**的东西：控制面发命令，Android 节点答事件，命令与事件的形状必须**逐字**一致，而协议版本是**严格相等**校验、不做协商（`src/shared/protocol.ts:14`、`src/node/command-validation.ts:42-45`）。跨仓库手抄这种形状的契约，是**必然漂移**的；而漂移的后果是「命令被拒（400 unsupported-protocol-version）」，且只在真机上才暴露。**但这条优势不构成「必须同仓」的理由**——它可以由 §3.4 的生成器（方案 A-1）部分抵消。

### 3.2 方案 B 的前提条件（若裁决为 B，必须全部满足）

#### 前提 1：Android 工程是**独立 Gradle 构建**，不与 pnpm 构建耦合

| 要求 | 具体形态 |
| --- | --- |
| **独立的 Gradle 根** | `android/settings.gradle.kts` + `android/build.gradle.kts`；wrapper 放在 `android/gradle/wrapper/`，**不放仓库根**（避免污染根目录） |
| **独立于 `pnpm` 脚本** | `package.json` 的 `scripts` **不**加任何 `gradlew` 调用；`pnpm check` 仍只是 `typecheck && test && build` |
| **依赖互不感知** | Gradle 的依赖解析**不**经过 pnpm；`pnpm-lock.yaml` 不含 Android 侧依赖 |
| **`pnpm pack` 排除** | `package.json` 的 `files` 字段**显式不含** `android/`（当前 `files` 只列 `lib`、`cordis.patch.yml`、`locale/*.json`、`README.md`、`LICENSE`、`LICENSE-MIT`、`NOTICE`、`prompts`、`skills`、`scripts`、`examples`——**加 `android/` 前必须确认**它没被包含进去） |

#### 前提 2：**协议变更由 ADR-A01 批准**，本 ADR 不预设改法

**这一条替换了原先的「`src/shared/protocol.ts` 只在尾部区块追加」。** 原因是：那条写法把一个**协议裁决**伪装成了**布局约束**，并且跨文档地预设了「版本不动」。按 [ADR-A01](ADR-A01.md) Q-1.9，**协议变更的授权、版本策略、Schema 与兼容范围、测试同步一律由 A01 批准**，**独立于 APK 布局**。方案 B 与否都**不改变**这一条；本 ADR **不预设**「只在尾部追加」或「版本不动」。

#### 前提 3：Android 侧的**版本对应关系**是显式的

Android 工程必须声明它实现的：

- `NODE_PROTOCOL_VERSION`（当前是 **1**，`src/shared/protocol.ts:14`）；
- 它公布的**能力名**（`turn-interrupt` / `delivery-evidence` / `session-resume` / `git-review-diff` / `two-stage-receipt`，`src/shared/protocol.ts:22`、`:758`、`:818`、`:826`、`:835`）；
- 它依赖的**控制面版本**（建议用 git SHA）。

这对应 [ADR-A01](ADR-A01.md) 的兼容回退口径（§3.1.3）。

#### 前提 4：两侧的**文档与验收记录**各自归档，但**互相引用**

- Android 侧的实现说明放 `android/docs/`（或本仓库的 `docs/roadmap/android-native/`）；
- 控制面侧的 ADR 与验收记录在本仓库；
- 双方**互链**。

#### 3.2.2 方案 B 下的目录建议（草案，待批准）

```text
superagent/                            ← 一个仓库，GPL-3.0-or-later
├── src/                               ← 现有 TypeScript（不因 Android 改动）
├── docs/roadmap/android-native/      ← 本 ADR 与其它 ADR（本阶段已交付）
├── android/                           ← 隔离的 Android 工程
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   ├── gradle.properties              ← 国内镜像配置
│   ├── gradle/wrapper/
│   ├── gradle/libs.versions.toml      ← 版本钉住（见 SPIKE_PREPARATION）
│   └── app/
│       ├── build.gradle.kts
│       └── src/main/
│           ├── AndroidManifest.xml
│           └── kotlin/...             ← Policy Gateway、待发箱、节点 HTTP 面
└── package.json                       ← pnpm，不含 android/
```

**注意**：`android/` 目录里的 Kotlin 包名建议用与本项目一致的 `dev.superagent` 之类的前缀，与上游 `dsh-superagent` 命名**明确区分**（`NOTICE:12-15` 要求不得暗示与 DeepSeek 有从属关系）。

### 3.3 什么情况下应当改选方案 A

以下任一条成立，就应当**推翻本推荐**、采用方案 A：

| 触发条件 | 理由 |
| --- | --- |
| **APK 要分发给他人** | 分发**义务**按**实际代码来源 / 组合 / 许可证**判断（需要法律意见）；**布局不是决定因素**，但同仓会让「组合关系」更难切割，因此更值得单独评估 |
| Android 工程要**闭源** | 同仓下仓库级 `LICENSE` 覆盖全仓，闭源需另行处理（法律判断）；**独立仓库也不自动允许闭源**——若构成衍生作品，GPL 义务依然适用 |
| Android 工程要**单独开源**并接受外部贡献 | 同仓会让外部贡献者同时被 GPL 约束 |
| Android 与控制面要**独立发布节奏**（不同版本号、不同维护者） | 同仓把它们绑在一起 |
| 项目负责人认为「管理方式独立」**必须**体现在仓库层面 | 同仓弱化了这一条 |

### 3.4 方案 A 下的协议同步（若改选 A，必须先解决这个）

若最终选 A，**协议契约的同步方式**必须作为 ADR-A01 的一部分先定下来。三个候选：

| 候选 | 形状 | 代价 |
| --- | --- | --- |
| **A-1：谱系文件 + 代码生成** | `src/shared/protocol.ts` 或其 JSON 谱系 → 生成 Kotlin 类型 | 需要一个生成器与一次跨仓库的生成步骤；生成物**必须提交**（不能构建时拉取，因为本地-only） |
| **A-2：手抄 + 契约测试** | Kotlin 侧手抄类型，靠一组**共享的契约夹具**（JSON 文件）做一致性测试 | 需要维护一份跨仓库的夹具；漂移时靠测试发现 |
| **A-3：只抄线上格式** | Kotlin 侧只定义自己用到的字段，格式以文档为准 | 最省事，**最容易漂移**；只适合极窄的协议面 |

**推荐 A-1**，因为协议形状**逐字**一致是硬要求（§3.1 理由 1）。但 A-1 需要一个生成器——这本身是**新的维护面**，也是方案 A 真实成本的一部分。

---

## 4. 对各端的影响

### 4.1 控制面（桌面）

| 方案 | 影响 |
| --- | --- |
| **A** | 桌面侧**零改动**；但需要一份「与 Android 工程的版本对应关系」的约定，以及（若选 A-1）一个生成器 |
| **B** | 桌面侧**代码零改动**；但仓库多出 `android/`，需要：`package.json` 的 `files` 确认排除、`.gitattributes` 处理 `gradle-wrapper.jar`、`.gitignore` 加 Android 构建产物（`android/.gradle/`、`android/build/`、`android/app/build/`、`local.properties`） |
| **C** | 桌面侧**零改动**；额外引入子模块运维 |

### 4.2 Android 工程

| 方案 | 影响 |
| --- | --- |
| **A** | 独立仓库、独立许可证、独立 CI；**协议契约要跨仓库同步**（§3.4） |
| **B** | 在本仓库内，但**独立 Gradle 构建**；协议契约可同源引用 |
| **C** | 指针式引用，跨仓库同步仍在 |

### 4.3 桌面 DSH 节点

**零影响。** 三种布局都不改变 DSH 节点的代码、部署或运行时（`docs/015-node-deployment.zh-CN.md`）。桌面节点的 profile 安装方式、`DSH_HOME` 约定、模型凭据约定**全部不变**。

---

## 5. 迁移、兼容与回滚

### 5.1 迁移步骤（若方案 B 获批）【待批准】

1. 在 `feat/android-worker` 分支上**新增** `android/` 目录，**不修改**任何现有文件。
2. **不修改** `src/`、不修改 `package.json` 的 `scripts`、不修改 `package.json` 的 `dependencies`。
3. `package.json` 的 `files` 字段**确认**不含 `android/`（当前就不含——但实施时要**核实**而不是假设）。
4. `.gitignore` 追加 Android 构建产物路径。
5. `.gitattributes` 处理 `gradle/wrapper/gradle-wrapper.jar`（二进制，不做行尾转换）。

### 5.2 兼容矩阵

| 场景 | 结果 |
| --- | --- |
| 桌面侧任何版本 | **完全不受影响**——`android/` 对 TypeScript 构建是惰性的 |
| Android 侧旧版本 + 新控制面 | 由 [ADR-A01](ADR-A01.md) §3.1.3 的兼容口径决定；Android 侧**必须**声明它实现的 `protocolVersion` 与能力名（前提 3） |
| `pnpm check` | **不变**：`typecheck && test && build`（`package.json`）。Gradle **不**参与 |

### 5.3 回滚

| 回滚动作 | 后果 |
| --- | --- |
| 删掉 `android/` 目录 | 桌面侧**零影响**。这是方案 B 相对方案 A 的一个实实在在的好处：**回滚成本几乎为零** |
| 移动到独立仓库（从 B 迁到 A） | 一次性成本：移动文件 + 建立版本对应关系 +（若选 A-1）搭生成器。**不是零成本**，但**可控** |
| 从 A 迁回 B | 把 Android 仓库的目录搬进来即可，代价更小 |

**「从 B 迁到 A」是可能发生的**——这正是本 ADR 把「APK 要不要分发」列为触发条件的原因。

---

## 6. 验证矩阵（Phase 1 只列草案，不执行）

> 这些用例验证的是**布局约束**，不是功能。

| 编号 | 用例 | 断言 | 依据 |
| --- | --- | --- | --- |
| V-5.1 | **桌面构建不受影响** | `android/` 存在时，`pnpm typecheck` / `pnpm test` / `pnpm build` 的结果与 `android/` 存在前**逐项一致** | §3.2.1 前提 1 |
| V-5.2 | **`pnpm pack` 不含 Android 源码** | `pnpm pack` 产出的 tarball 里**没有** `android/` 下的任何文件 | `package.json` 的 `files` 字段 |
| V-5.3 | Gradle 构建**独立** | `./gradlew` 在 `android/` 目录下可独立运行；仓库根**没有** Gradle 文件 | §3.2.1 前提 1 |
| V-5.4 | **`pnpm check` 不含 Gradle** | `package.json` 的 `scripts` 里**没有** `gradlew` 调用 | §3.2.1 前提 1 |
| V-5.5 | **协议变更的授权归属** | 任何协议面改动都在 [ADR-A01](ADR-A01.md) 的批准范围内（版本策略 / Schema / 兼容与回滚 / 测试同步）；**本 ADR 不预设**「只在尾部追加」或「版本不动」 | [ADR-A01](ADR-A01.md) Q-1.9 |
| V-5.6 | 许可证与归属声明如实记录 | 布局与**实际组合关系**确定后，许可证结论**如实记录**（不按布局推断）；`NOTICE` 的上游归属声明**未被改动**，也不因布局选择而被删改 | `NOTICE:12-19`；`LICENSE`；v1.4.1 §1.4 |
| V-5.7 | 命名不暗示从属 | Android 侧的包名/产物名**不含** `dsh`/`deepseek` 等可能暗示官方从属的字样 | `NOTICE:12-15` |
| V-5.8 | 版本对应关系显式 | Android 工程声明了它实现的 `protocolVersion` 与能力名集合 | §3.2.1 前提 3 |
| V-5.9 | 构建产物不入库 | `.gitignore` 覆盖 Android 的构建输出；`git status` 干净 | §5.1 |
| V-5.10 | 仓库根不被污染 | 仓库根**没有** `build.gradle.kts` / `settings.gradle.kts` / `gradle/` | §3.2.2 |

---

## 7. 许可证与维护成本

### 7.1 许可证

| 方案 | Android 侧许可证 | 义务 |
| --- | --- | --- |
| **A** | **按实际代码来源 / 组合 / 许可证判断**；独立仓库**不自动**获得自选许可 | 独立承担（具体判断需法律意见） |
| **B** | 若与本仓库构成**组合作品**，则随 GPL-3.0-or-later | 分发时须提供对应源码；不分发则不触发 |
| **C** | 独立（按仓库分别判断） | 独立承担 |

**本仓库自身的许可状态**【仓库已核对】：

- `LICENSE`：**GPL-3.0-or-later**（`package.json` 的 `"license": "GPL-3.0-or-later"`）。
- `LICENSE-MIT`：上游 dsh-superagent 原型的 **MIT**，版权属 DeepSeek Harness Team。
- `NOTICE`：明确本仓库是「an independent derivative」，上游 commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`，「**This repository is not an official DeepSeek product and is not endorsed by DeepSeek**」，且「Changes in this repository are independently maintained by imx123」。
- `package.json`：`"private": true`。

**一条必须点明的边界**：上游是 MIT，本仓库是 GPL-3.0-or-later——**这不是矛盾**，而是「衍生作品按更严格的许可分发」的常规结果，`LICENSE-MIT` 与 `NOTICE` 保留了上游的版权与声明（`NOTICE:16-19`）。Android 工程无论放哪，都**不得**去掉 `NOTICE` 里的上游归属。

**【Phase 0 已核对 / 未确认】**：Phase 0 差异报告确认 FTS5 是既定基线，Compose / WorkManager / 外部 MCP **仍是候选方向**，AndroidX、MCP、向量依赖**未锁定**，**未做 SBOM**；本阶段仍未联网核对具体版本的许可证状态。见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md)。

### 7.2 维护成本

| 成本项 | A | B | C |
| --- | --- | --- | --- |
| 协议契约同步 | **高**（生成器或手抄） | **无** | 中（生成器） |
| 桌面构建受污染 | 无 | **轻微**（`files`、`.gitignore`、`.gitattributes`） | 无 |
| 依赖面隔离 | **完全** | 部分 | 完全 |
| 一次 clone | 否 | **是** | 是（需 `--recurse-submodules`） |
| 跨仓库操作 | **每次** | 无 | 每次 |
| 子模块运维 | — | — | **高** |
| 未来改选另一方案的成本 | 中（建生成器） | **低**（搬目录） | 低 |

---

## 8. 待项目负责人裁决的事项

| 编号 | 事项 | 本 ADR 的建议 |
| --- | --- | --- |
| **Q-5.1** | Android 工程的布局 | **Spike 采用已批准的独立本地工程（方案 A）**；**正式布局待裁决**，**同仓 `android/` 独立 Gradle 根 + CI** 作为**待批准选项**保留（§3.1） |
| **Q-5.2** | **APK 将来会不会分发？分发给谁？** | **分发义务取决于实际代码来源 / 组合 / 许可证，不按仓库布局推断**（§3.1）。本 ADR **不预判**，需要法律意见 |
| **Q-5.3** | 协议变更的授权与范围 | **由 [ADR-A01](ADR-A01.md) 批准**（版本策略、Schema、兼容与回滚、测试同步），**独立于 APK 布局**；本 ADR **不预设**「只在尾部追加」。布局只影响跨仓库同步成本（§3.2 前提 2、§3.4） |
| **Q-5.4** | Gradle 根的位置 | 若裁决为方案 B：放在 **`android/` 下**，仓库根**不**放 Gradle 文件（§3.2.2、V-5.10） |
| **Q-5.5** | 是否接受同仓带来的**组合关系** | 由项目负责人与法律判断决定（§3.1 的口径）；**不**用「布局 = 许可证结论」的简化说法 |
| **Q-5.6** | 是否引入子模块 | **不引入**（§2.3） |
| **Q-5.7** | CI 策略 | 本仓库**当前没有** CI（`.github/` 不存在，§1.1）；若裁决为方案 B，需要**另外**决定是否引入 CI 及其流水线范围（桌面侧 `pnpm check`、Android 侧 Gradle 任务、两者是否同一条流水线）——**待批准** |

---

## 9. 本 ADR 明确未做的事

- **没有创建** `android/` 目录、没有写任何 Gradle 文件、没有写任何 Kotlin 源码。
- 没有添加任何依赖、没有修改 `package.json`、没有修改 `.gitignore` / `.gitattributes`。
- 没有运行构建或测试、没有下载任何 SDK 或 Gradle 发行物。
- 没有修改主目录 `next` 或任何全局配置。
- 没有 git add / commit / push，没有改动 Git 引用。
- **没有**把工作树里那两个外部读取的临时文件（`tmp-read-external.mjs`、`tmp-x.md`）留在仓库里——它们不是本次交付的一部分，见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md) §6。

### 9.1 本阶段的证据边界（如实记录）

与 [ADR-A01](ADR-A01.md) §10 相同：v1.4.1 原文（`.artifacts/android-native-phase1/PLAN.md`）与 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`）已在本工作树读取；两条路径均被 Git 忽略，**不在本次交付物里**。

**因此**：本 ADR 的仓库事实逐条附了 `路径:行号`；v1.4.1 §1.3 的**分发目标**（个人使用、计划 GitHub 开源、不以 Google Play 为目标）与 §11 Phase 1 的** Spike 优先级**已逐条复核并在本轮改写（§1.2、§3.1）。

**仍未做的核验**：

- **没有联网**核对 Android 依赖的许可证状态与最新版本；第三方结论只采用 Phase 0 差异报告已记录的那几条（见 [SPIKE_PREPARATION](SPIKE_PREPARATION.md)）；
- **没有**做法律判断——**分发义务的最终结论需要法律意见**，本 ADR 只给出口径；
- **没有**创建任何目录或 Gradle 文件、**没有**构建、**没有**操作设备。

---

## 10. 相关文档

- [ADR-A01：Android 原生节点的身份、拓扑与凭据](ADR-A01.md)
- [ADR-A02：手机侧授权与本地任务边界](ADR-A02.md)
- [ADR-A04：手机侧状态、备份与恢复](ADR-A04.md)
- [SPIKE 准备说明](SPIKE_PREPARATION.md)
- [跨设备协作实施计划](../MULTI_NODE_PLAN_v1.1.md)（§2.2 隔离表）· [节点协议](../../009-node-protocol.zh-CN.md) · [NOTICE](../../../NOTICE)
