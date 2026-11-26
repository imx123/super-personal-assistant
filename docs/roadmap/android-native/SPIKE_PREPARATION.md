# SPIKE 准备说明（Android 原生 Agent，Phase 1）

> **状态**：待批准（Phase 1 交付物，仅文档）
> **适用分支**：`feat/android-worker`
> **上位依据**：[ADR-A01](ADR-A01.md) · [ADR-A02](ADR-A02.md) · [ADR-A04](ADR-A04.md) · [ADR-A05](ADR-A05.md)
> **本文件的效力**：这是一份**准备说明**，不是实施记录。它描述**接下来要做什么**与**怎么验证**，但**本阶段一件事都没做**——没有创建工程、没有下载发行物、没有安装 SDK、没有构建、没有跑测试、没有操作手机。

---

## 0. 三条前置

### 0.1 A05 决定正式布局，但不阻塞 Spike

**[ADR-A05](ADR-A05.md) 决定 Android 工程的正式仓库布局**，理由见该文件 §0：

| 为什么布局重要 | 后果 |
| --- | --- |
| 布局决定 Android 代码在哪 | 影响模块路径与国内镜像配置写在哪个 `gradle.properties` |
| 布局决定协议契约怎么同步 | 方案 A 需要跨仓库生成器；方案 B 可以同源引用仓库里的权威协议来源 |
| 布局决定 CI 的挂载点 | 本仓库当前**没有** CI（`.github/` 不存在）；是否引入、流水线范围是 A05 的裁决项（Q-5.7） |
| 布局影响**组合关系**，但**不决定分发义务** | 分发义务按实际代码来源 / 组合 / 许可证判断，需法律意见（[ADR-A05](ADR-A05.md) §3.1） |

**但它不阻塞 Spike。** v1.4.1 §11 Phase 1 的优先级是「Android Spike 应放在独立工程、独立仓库或明确隔离的实验目录中」，且把 ADR-A05 定在「**本阶段即可裁决**」。因此：

- **建议 Spike 用独立本地工程**（方案 A）推进——它与 APK 的最终布局**无关**，且不污染桌面侧的 `pnpm` 依赖面；
- **同时保留**「同仓 `android/` 独立 Gradle 根 + CI」作为**待项目负责人批准的选项**；
- **正式布局不预先裁决**。

**并且**：按 v1.4.1 §13 的 Just-in-Time 时序，**ADR-A03** 在 Phase 2/3 Spike 完成后起草并裁决，**ADR-A06** 在 Phase 7 或独立本地模型 Spike 完成后起草并裁决——**不需要**「先批准全部 ADR 才能开始 A03/A06」这条前置。

### 0.2 本阶段的证据边界（如实记录）

本文件的两类外部依据**已在本工作树读取**：

| 文件 | 位置 | 状态 |
| --- | --- | --- |
| v1.4.1 实施计划原文 | `.artifacts/android-native-phase1/PLAN.md` | **已读取**——§1–2、§5–6、§8、§11、§13、§16 已逐条复核 |
| Phase 0 差异报告 | `.artifacts/android-native-phase1/GAP.md` | **已读取**——第三方初查结论已并入本文件 §3.7 |

**两条路径都在工作树内但被 Git 忽略**（`.artifacts/` 已被 `.gitignore` 忽略），因此它们**不在本次交付物里**；引用它们的结论在入库前须由项目负责人复核。

**因此本文件的处置**：

- 仓库侧的事实**逐条**附 `路径:行号`，可独立复核；
- 第三方候选的版本与许可证状态改标为【Phase 0 已核对】，并明确**未核验的产物**；
- **没有**把计划或 gap report 的内容凭空补写；
- **仍未做**：没有联网核对第三方库的最新发布渠道、**没有**下载 AAR / Native 产物、**没有**解析 POM、**没有**编译、**没有**做 SBOM。

### 0.3 「已验证」与「未验证」的证据分层

本文件用三档标注，**不混用**：

| 标记 | 含义 | 可否当作事实引用 |
| --- | --- | --- |
| **【仓库已核对】** | 本工作树源码/文档可直接核对，附 `路径:行号` | **可以** |
| **【Phase 0 已核对】** | 来自 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`，Git 忽略）的只读复核结论 | **可以**，但**未核验的产物**仍按【未确认】对待 |
| **【未确认】** | 尚无任何一手证据 | **不可以** |

**一条硬纪律**：**本文件不假定任何下载、安装或构建已经成功。** §4 的命令全是**草案**，标注为待执行；§3 的版本全是**候选**，没有任何一条被声称已在本机跑过。

---

## 1. 工作树与分支基线 【仓库已核对】

### 1.1 状态

| 项 | 值 | 核对方式 |
| --- | --- | --- |
| 工作树路径 | `C:/Users/Max/.codex/worktrees/android-worker/superagent` | — |
| 分支 | `feat/android-worker` | `git rev-parse --abbrev-ref HEAD` |
| **HEAD SHA** | **`4be0a2bd2924ee17a39a3be15a91932f136373c0`** | `git rev-parse HEAD` |
| HEAD 提交标题 | `feat: persist worker terminal receipts across disconnects` | `git log --oneline -1` |
| 工作区状态 | 本阶段结束时**只有** `docs/roadmap/android-native/` 是新增未跟踪目录；其余无改动 | `git status --porcelain` |
| 主目录 | `E:/projects/super personal assistant/superagent`，分支 `next`，同为 `4be0a2b` | `git worktree list` |
| 远端 | `origin https://github.com/imx123/super-personal-assistant.git` | `git remote -v` |

### 1.2 基线一致性的意义

主目录 `next`、`origin/next` 与本独立工作树 `feat/android-worker` 三者同为 `4be0a2b`【仓库已核对】。这意味着：

- 本阶段的 ADR **没有**引入任何代码改动，因此**基线不会漂移**；
- 后续实施阶段从 `4be0a2b` 切出时，Android 侧与控制面侧的协议改动**有同一个起点**；
- [ADR-A05](ADR-A05.md) 前提 3 要求的「版本对应关系」可以把 `4be0a2b` 作为控制面侧的锚点。

### 1.3 复现这条基线的命令（草案）

```bash
git -C "C:/Users/Max/.codex/worktrees/android-worker/superagent" rev-parse HEAD
# 期望：4be0a2bd2924ee17a39a3be15a91932f136373c0
git -C "C:/Users/Max/.codex/worktrees/android-worker/superagent" status --porcelain
# 期望：只有 ?? docs/roadmap/android-native/
```

### 1.4 不触碰的东西

| 项 | 状态 |
| --- | --- |
| 主目录 `docs/P2_AUDIT.zh-CN.md` 与 `docs/roadmap/PHASE3_BASELINE.md` | **未接触**（已按 SHA-256 验证保留，无需接触） |
| 主目录 `next` 分支 | **未修改** |
| Git 引用 / `git add` / `commit` / `push` | **一律未做**；交付与审查由 Codex 负责 |
| 任何全局配置（Hermes config、model aliases 等） | **未修改** |
| 系统 Python | **未触碰** |

---

## 2. 本地工程的两种布局准备

[ADR-A05](ADR-A05.md) 给出三个方案，并**建议 Spike 阶段用独立本地工程（方案 A）**；正式工程布局**不预先裁决**，同仓 `android/` 作为**待项目负责人批准的选项**保留（[ADR-A05](ADR-A05.md) §3.1、Q-5.1）。本节把两种布局的准备都写成**可执行的前置清单**。

**为什么 Spike 可以不等 A05**：Spike 验证的是「能不能构建、能不能连、能不能被控制面认出来」，与 APK 的最终布局无关；独立工程不污染桌面侧的 `pnpm` 依赖面与构建链（v1.4.1 §11 Phase 1 的优先级）。

### 2.1 方案 B（同仓隔离）——**待项目负责人批准的选项**

**要准备的东西**

| # | 项 | 具体形态 | 归属 |
| --- | --- | --- | --- |
| B-1 | Gradle 根 | `android/settings.gradle.kts`、`android/build.gradle.kts`；wrapper 在 `android/gradle/wrapper/` | 新建，**不**动仓库根 |
| B-2 | 仓库根**不**放 Gradle 文件 | 仓库根**没有** `build.gradle.kts` / `settings.gradle.kts` / `gradle/` | 断言（V-5.10） |
| B-3 | `package.json` 的 `files` **确认**不含 `android/` | 当前 `files` 只列 `lib`、`cordis.patch.yml`、`locale/*.json`、`README.md`、`LICENSE`、`LICENSE-MIT`、`NOTICE`、`prompts`、`skills`、`scripts`、`examples`【仓库已核对】——实施时**核实**而非假设 | 断言（V-5.2） |
| B-4 | `package.json` 的 `scripts` **不**加 Gradle 调用 | `pnpm check` 仍是 `typecheck && test && build`【仓库已核对】 | 断言（V-5.4） |
| B-5 | `.gitignore` 追加 | `android/.gradle/`、`android/build/`、`android/app/build/`、`android/local.properties`、`*.apk`、`*.aab` | 新增行 |
| B-6 | `.gitattributes` 处理 | `android/gradle/wrapper/gradle-wrapper.jar` 视为二进制（不换行转换） | 检查 |
| B-7 | 版本钉住文件 | `android/gradle/libs.versions.toml` | 新建 |
| B-8 | 协议契约来源 | 仓库内 `src/shared/protocol.ts` 是权威来源；**任何协议面改动都须在 [ADR-A01](ADR-A01.md) 内获批**（版本策略、Schema、兼容与回滚、测试同步）——本 ADR **不预设**「只在尾部追加」或「版本不动」【仓库已核对：`src/shared/protocol.ts:14`】 | 不动既有字段，直到 A01 批准 |
| B-9 | 命名不暗示从属 | Android 包名/产物名不含 `dsh` / `deepseek` 等字样（`NOTICE:12-15` 要求不暗示官方从属） | 新建时定 |
| B-10 | 版本对应关系 | Android 侧声明 `protocolVersion` + 能力名集合 + 依赖的控制面 SHA（`4be0a2b` 为锚） | 新建时定 |

### 2.2 方案 A（隔离的独立本地工程）——**Spike 建议路径**

**要准备的东西**

| # | 项 | 具体形态 |
| --- | --- | --- |
| A-1 | 新仓库位置 | `E:/projects/super personal assistant/superagent-android`（**注意**：这个路径在 `E:/projects/super personal assistant/` 下，**不是**本仓库的 registered worktree） |
| A-2 | 独立 Gradle 根 | `settings.gradle.kts` / `build.gradle.kts` / `gradle/wrapper/` 在**新仓库根** |
| A-3 | **协议契约同步机制**（关键） | 三个候选见 [ADR-A05](ADR-A05.md) §3.4：<br>**A-1 谱系 + 代码生成**（推荐）/ A-2 手抄 + 契约夹具测试 / A-3 只抄线上格式<br>**A-1 需要一个生成器**——这是方案 A 的主要成本 |
| A-4 | 谱系文件位置 | 若选 A-1：谱系放**控制面仓库**（权威），生成物放 Android 仓库且**必须提交**（不能构建时拉取——本地-only 约束下构建必须离线可复现） |
| A-5 | 独立许可证 | Android 仓库自选（建议 Apache-2.0 或 MIT，与上游原型的 MIT 相容）；**不得**去掉 `NOTICE` 里的上游归属 |
| A-6 | 版本对应关系 | 同 B-10，另加「谱系文件版本 ↔ Android 版本」的对应 |

### 2.3 两种布局的共同准备项

| # | 项 | 说明 |
| --- | --- | --- |
| C-1 | Android Manifest | `AndroidManifest.xml`；**首版不申请** `AccessibilityService`、**不**声明 `SYSTEM_ALERT_WINDOW`（[ADR-A02](ADR-A02.md) §3.5.1、§3.5.5）。**复杂 Phone Use 延后（v1.4.1 §2.5），但禁令永久**——以后若实现对其他 App 的 Phone Use，仍须经 Policy Gateway 的身份校验与窗口命中校验 |
| C-2 | 目录划分 | 至少分出：节点传输面、待发箱、Policy Gateway、授权事实缓存、设备权限读取 |
| C-3 | 测试骨架 | 与桌面侧对齐：单元测试 + 一个「协议形状」测试（命令/事件的 JSON 形状） |
| C-4 | **不写**功能代码 | Spike 阶段只验证「能不能构建、能不能连、能不能被控制面认出来」 |

### 2.4 布局准备阶段的门禁

| 门禁 | 判据 |
| --- | --- |
| **G-0** | **布局路径已选定**：走独立本地工程（方案 A，**Spike 建议**）**不需要** A05 先行批准；若改走同仓 `android/`（方案 B），则**须** A05 已批准（§0.1） |
| **G-1** | Gradle 构建在**不改动** `src/`、**不改动** `package.json` 的前提下**独立成功** |
| **G-2** | `pnpm typecheck` / `pnpm test` / `pnpm build` 的结果与 G-1 之前**逐项一致** |
| **G-3** | `pnpm pack` 产出的 tarball 里**没有** `android/` 下的文件（仅方案 B 相关） |
| **G-4** | `git status` 只有预期的新增 |

---

## 3. 工具链与候选版本（仅文档，未下载、未安装、未构建）

### 3.1 桌面侧现有工具链 【仓库已核对】

| 项 | 值 | 来源 |
| --- | --- | --- |
| Node.js | `^22.19.0 \|\| >=24.0.0`；README 记录测试环境为 **26.12.1** | `package.json` 的 `engines`；`README.zh-CN.md:3` |
| 包管理器 | **pnpm 11.7.0** | `package.json` 的 `packageManager` |
| 构建 | **tsdown**（`tsdown.config.ts`），产物 `lib/` | `package.json` 的 `scripts.build` |
| 类型检查 | `tsc --noEmit` | `package.json` 的 `scripts.typecheck` |
| 测试 | **Vitest**，`pool: 'threads'`（避开 Windows forks 池的 `spawn EPERM`） | `vitest.config.ts` |
| 检查入口 | `pnpm check` = `typecheck && test && build` | `package.json` |
| 测试环境声明 | Windows、Node.js 26.12.1、DSH Desktop 0.2.2.0、Microsoft Edge | `README.zh-CN.md:3` |

### 3.2 Android 侧候选工具链 —— **全部为【未确认】**

> **重要**：下表是**候选**，不是结论。**没有任何一条被声称已在本机下载、安装或跑通。** 每一行的版本号都是「建议钉住的目标」，实施时必须先核对官方发布说明与许可证，再写进 `libs.versions.toml`。

| 组件 | 候选 | 状态 | 为什么需要它 |
| --- | --- | --- | --- |
| **JDK** | 17 或 21（LTS） | 【未确认】 | Gradle / AGP 的最低要求 |
| **Gradle** | 与所选 AGP 版本匹配的那一代 | 【未确认】 | 构建工具；由 **wrapper** 钉住 |
| **Android Gradle Plugin** | 稳定版（非 alpha/beta/rc） | 【未确认】 | 构建插件 |
| **Kotlin** | 与所选 Compose 编译器匹配的稳定版 | 【未确认】 | 语言 |
| **Android SDK Platform / Build-Tools** | 与 `compileSdk` / `targetSdk` 匹配 | 【未确认】 | 编译 |
| **Compose BOM** | 稳定版 | 【未确认】 | UI（若首版需要 UI） |
| **Gradle 依赖仓库镜像** | 见 §3.4 | 【未确认】 | 国内可达性 |
| **Android SDK 下载源** | 见 §3.4 | 【未确认】 | 国内可达性 |

### 3.3 候选版本的**固定方式**（这部分是确定的）

版本**怎么钉**，不依赖具体版本号：

| 文件 | 钉住什么 | 形态 |
| --- | --- | --- |
| `android/gradle/libs.versions.toml` | AGP、Kotlin、Compose BOM、以及全部三方库坐标与版本 | 版本目录（Version Catalog） |
| `android/gradle/wrapper/gradle-wrapper.properties` | Gradle 发行物版本 + `distributionUrl` | **用 wrapper**，不依赖本机已装的 Gradle |
| `android/build.gradle.kts` | `compileSdk` / `targetSdk` / `minSdk` / `jvmTarget` | 显式数字 |
| `android/settings.gradle.kts` | `pluginManagement` / `dependencyResolutionManagement` 的仓库与镜像 | §3.4 |
| 提交物 | **wrapper 的 jar 必须提交**（它是二进制） | `.gitattributes` 标注 |

**「固定候选版本」的操作口径**：

1. 版本目录里的每个坐标**只写一个版本号**，不用范围（不用 `+`、不用 `latest.release`）；
2. 选**稳定版**，不用 alpha/beta/rc；
3. 选完之后**在许可证清单里登记**（§3.5）；
4. **构建产物可复现**：同一份 `libs.versions.toml` + 同一份 wrapper，在离线镜像下应产出同一结果。

### 3.4 国内镜像方案（仅文档，**本阶段未配置、未下载**）

> 全局工程约定要求「Android 构建依赖走国内镜像」。本节**只写下方案**，**不执行**任何配置。

#### 3.4.1 需要镜像的三个来源

| 来源 | 默认 | 需要镜像的理由 |
| --- | --- | --- |
| **Gradle 插件仓库**（`pluginManagement`） | `gradlePluginPortal()` / `google()` / `mavenCentral()` | AGP、Kotlin 插件 |
| **Gradle 依赖仓库**（`dependencyResolutionManagement`） | `google()` / `mavenCentral()` | AndroidX、Compose、三方库 |
| **Android SDK / Build-Tools** | Google 官方下载 | `sdkmanager` 拉 platform 与 build-tools |

#### 3.4.2 候选镜像（**具体 URL 与可用性【未确认】**）

| 用途 | 候选 | 备注 |
| --- | --- | --- |
| Maven 中央仓库镜像 | 阿里云 `https://maven.aliyun.com/repository/public` | 常见选择 |
| Google 仓库镜像 | 阿里云 `https://maven.aliyun.com/repository/google` | 常见选择 |
| Gradle 插件门户镜像 | 阿里云 `https://maven.aliyun.com/repository/gradle-plugin` | 常见选择 |
| Gradle 发行物 | 阿里云 `https://mirrors.aliyun.com/macports/distfiles/gradle/`（或腾讯云镜像） | wrapper 的 `distributionUrl` |
| Android SDK | 需确认镜像站是否提供 `commandlinetools` / `platform-tools` / `platforms` / `build-tools` | **不确认就不写** |

**「不确认就不写」是一条硬规则**：本节列出的 URL **全部标为【未确认】**，实施时必须先核对镜像站**当前是否仍提供该制品**，再写进配置。**不得**把未经核对的镜像写进 `settings.gradle.kts`。

#### 3.4.3 配置落点（两种布局各在哪）

| | 方案 A（独立仓库） | 方案 B（同仓隔离） |
| --- | --- | --- |
| Gradle 仓库镜像 | Android 仓库的 `settings.gradle.kts` | `android/settings.gradle.kts` |
| Gradle 发行物 | Android 仓库的 `android/gradle/wrapper/gradle-wrapper.properties` | `android/gradle/wrapper/gradle-wrapper.properties` |
| SDK 下载源 | 机器级 SDK 根的 `cmdline-tools` 配置 | 同 |
| npm 侧 | 不涉及（Android 侧不用 npm） | 不涉及 |

**注意**：本仓库的 npm 侧**没有**镜像配置（无 `.npmrc`）【仓库已核对】。若部署环境需要 npm 镜像，那是**机器级**配置（`~/.npmrc`），**不属于本仓库**，也不应由本阶段代改。

#### 3.4.4 可复现性要求

| 要求 | 判据 |
| --- | --- |
| **构建离线可复现** | 依赖全部从配置里的镜像取得；`--offline` 模式下，在已缓存依赖时可构建 |
| **镜像可换** | 镜像 URL 集中在**一处**（`settings.gradle.kts` 的 `repositories` 块），不散落 |
| **不引入 CDN** | 构建过程不访问未在镜像清单里的域名 |
| **wrapper 不依赖本机 Gradle** | 只需本机有 JDK；Gradle 由 wrapper 下载 |

### 3.5 许可证清单

#### 3.5.1 已知（**仓库已核对**）

| 组件 | 许可证 | 依据 |
| --- | --- | --- |
| 本仓库 | **GPL-3.0-or-later** | `LICENSE`；`package.json` 的 `"license"` |
| 上游 dsh-superagent 研究原型 | **MIT** | `LICENSE-MIT`；`NOTICE`（上游 commit `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`） |
| TypeScript 运行时依赖 | `proper-lockfile` 4.1.2、`zod` 4.4.3 | `package.json` 的 `dependencies`【**各自的传递依赖许可证未逐项核对**】 |
| DSH 宿主系列 | `@deepseek-ai/*`（peerDependencies） | `package.json`【**各自的许可证未逐项核对**】 |

#### 3.5.2 未确认（**必须核对后才能写进清单**）

| 组件 | 状态 |
| --- | --- |
| JDK / Gradle / AGP / Kotlin / Android SDK 各组件 | 【未确认】 |
| AndroidX / Compose / 其它三方 Android 库 | 【未确认】（Phase 0 已确认它们**仍是候选方向**、**未锁定**、**未做 SBOM**） |
| **Phase 0 第三方初查结论** | 【Phase 0 已核对】——见 §3.7；其中 **SQLite Memory 存在许可证冲突且 POM 404**，是 **Phase 2 Gate 0 早停项** |

**一条操作纪律**：

> **在 `libs.versions.toml` 写入任何一个坐标之前，先在 §3.5.2 的清单里给它登记一行许可证状态。** 状态为【未确认】的坐标**不得**进入版本目录。

理由：仓库自身的许可证纪律是严格的——`NOTICE` 逐条写清上游归属，`LICENSE-MIT` 单独保留上游 MIT，`package.json` 声明 `"private": true`。**新增依赖若不登记，就是在这条纪律上开一个口子。**

### 3.6 本机环境的现状

| 项 | 状态 |
| --- | --- |
| Android SDK 是否已安装 | **未确认**——会话的目录白名单不允许列 `C:/Program Files/Android` 等路径，本阶段**未能核实** |
| JDK 是否已安装、版本 | **未确认**——本阶段未运行 `java -version` |
| Gradle 是否已安装 | **未确认**（即便已装，wrapper 也会自带一份） |
| 本机 pnpm / Node 版本 | Node **v26.12.1**【已核对】；pnpm 版本本阶段**未核对** |

**因此 §4 的验收命令里，第一步就是「核对本机工具链」**，而不是直接构建。

### 3.7 Phase 0 第三方初查结论 【Phase 0 已核对】

以下结论来自 Phase 0 差异报告（`.artifacts/android-native-phase1/GAP.md`，Git 忽略）的**只读复核**，本阶段**没有介入任何构建**——**没有下载 AAR / Native 产物、没有解析 POM、没有编译、没有做 SBOM、没有跑过任何第三方产物**。

| 候选 | Phase 0 已核对 | 仍待核验 |
| --- | --- | --- |
| **Android Agent Runtime** | Git tag `v0.5.0` 指向提交 `a661f55c66b49a9ed21720967921bc49f2ab02aa`；**源码许可证 MIT**；Maven Central 的 `cc.noharry:agent-runtime-android:0.5.0` **POM 标明 AAR / MIT** | **AAR 内容与来源、传递依赖、工具与策略隔离均未核验**；本阶段**没有**集成或复验能力 |
| **SQLite Memory** | tag `1.3.6` 指向提交 `67716690f44cc3a7b1207ea33b936c7fb26860fe`；**根许可 Apache-2.0、README 标 MIT、Android 发布脚本给 `ai.sqlite:memory` 写入 ELv2** → **三者冲突**；Maven Central 的该坐标元数据与 1.3.6 POM 路径**均返回 404** | **Phase 2 Gate 0 早停项**：须核验真实发行渠道、POM、AAR、Native 与全部传递许可；**分发兼容性未确认**；**不得**据此宣称可分发 |
| **Artefact / storytold Rust** | 观察到 `v3.0.0-beta.11`，tag ref `2645c9322f684d27d90e4e9fe356109041162fea`；该版 **NOTICE** 声明主代码及部分上游引擎采用 MIT 或 Apache-2.0，Cargo 固定了部分上游提交 | **Phase 7** 查实际 Native ABI、提交、字体与全部传递许可；与「原生 / JVM 轻度读取 + 桌面委派」对照 |
| **SQLite / FTS5、向量、AndroidX、MCP** | **FTS5 是既定基线**（v1.4.1 §8.3 的 Pull-only 下行 + 本地检索）；Compose、WorkManager、外部 MCP **仍是候选方向** | Android 实际 SQLite 构建与**中文命中**待 Spike；AndroidX / MCP / 向量依赖**未锁定**，**未做 SBOM**；向量候选对照由 A03 补齐 |
| **SQLite Sync / SyncForge** | **已移出 MVP**（v1.4.1 §2.2、§8.2、§8.4、§11 Phase 3 验收） | 不作为 MVP 依赖；除非未来需求变化并经用户批准，否则不重新评估 |

**三条操作口径**：

1. **SQLite Memory 的许可证冲突是早停项，不是「待优化项」**：v1.4.1 §8.1 与 §11 Phase 2 Gate 0 规定，若确认受 ELv2 约束且与 `GPL-3.0-or-later` 冲突，**立即淘汰**，跳过 AAR 集成与性能压测。
2. **404 不等于「不存在」，也不等于「可用」**：Maven Central 的 404 只说明**那条坐标路径**不可取；真实发行渠道仍须核验。
3. **本阶段没有介入构建**：以上全部是**只读**结论。**任何**「已集成 / 已复验 / 已跑通」的表述都不成立。

---

## 4. 阶段验收命令草案（**全部待执行**）

> **全部是草案。本阶段一条都没有跑过。** 命令按 §2.4 的门禁顺序排列。

### 4.1 阶段 0：核对环境（**先做这一段**）

```bash
# 工具链现状
node -v                       # 期望 v26.x（README 记录 26.12.1）
pnpm -v                       # 期望 11.7.0
java -version                 # 期望 17 或 21（LTS）
# Android SDK
echo "%ANDROID_HOME%"          # 或 echo $ANDROID_SDK_ROOT
sdkmanager --list             # 确认 platform / build-tools 是否已装
# Gradle：不需要本机装，wrapper 自带
```

**判据**：JDK 存在且是 17/21；SDK 的 `platforms` 与 `build-tools` 与 §3.2 的候选版本一致（或按 §3.4.2 的镜像补齐）。**不满足则先解决，不要往下走。**

### 4.2 阶段 1：布局门禁（G-1…G-4）

```bash
cd "C:/Users/Max/.codex/worktrees/android-worker/superagent"

# G-1：Android 侧独立构建成功
cd android
./gradlew :app:assembleDebug          # Windows: gradlew.bat :app:assembleDebug
cd ..

# G-2：桌面侧结果不变
pnpm typecheck
pnpm test
pnpm build

# G-3：打包不含 Android 源码
pnpm pack --pack-destination .artifacts
tar -tf .artifacts/dsh-superagent-0.1.0.tgz | grep -c "^android/"   # 期望 0

# G-4：工作区只有预期改动
git status --porcelain
```

> **注意**：本仓库的 `pnpm check` 与 `pnpm test` 在 **agent 会话里会被沙箱拒绝**（`pnpm`/`vitest`/`tsc` 属于受限命令），因此这些命令**应当由主代理或操作员执行**，而不是在受限的子会话里跑。

### 4.3 阶段 2：协议形状一致性

**目的**：确认 Kotlin 侧对命令/事件的形状理解与仓库里的**权威定义**一致——这是 [ADR-A05](ADR-A05.md) §3.1 理由 1 说的那个「漂移」风险。

```bash
# 方案 B：直接引用仓库里的协议来源
#   生成或手工对齐 src/shared/protocol.ts 尾部区块定义的那些类型
# 方案 A：跑跨仓库的契约夹具测试
cd android
./gradlew :app:testProtocolShape      # 名字待定
```

**判据**：同一组 JSON 夹具，在 TypeScript 侧与 Kotlin 侧解析出的字段集合**逐字段相同**。

### 4.4 阶段 3：最小联调（Fake 优先）

**原则**：**先不接真机。** 先用仓库里已有的 `FakeNode` 对面做协议级验证——`pnpm node` 启动的是 `FakeNode`（`src/node/main.ts:31-51`），它「只是协议外壳，没有真实 DSH 的 Context/Session/模型/工具，**不是**生产节点」（`docs/015-node-deployment.zh-CN.md:239-246`）。

| 步骤 | 内容 | 判据 |
| --- | --- | --- |
| 3.1 | Android 侧实现**命令接收**与**事件上报**的最小面 | 控制面能 `node.register` 并收到 `node.status` |
| 3.2 | `node.status` 的 `backend` / `backendId` / `bootId` / `capabilities` | 与 [ADR-A01](ADR-A01.md) 的裁决一致；`backendId` **不**是 `dsh` |
| 3.3 | 命令幂等：同一 `idempotencyKey` 发两次 | 只执行一次（对齐 `src/node/dsh-port.ts:238-260`） |
| 3.4 | 待发箱：原子发布、投递键、死信、无限重试 | 对齐 `src/node/outbox.ts` 的行为 |
| 3.5 | 断网 → 产生事实 → 恢复 → 补交 | 控制面**只记一次**（对齐 `src/control/inbound-report-dedup.ts:24`） |
| 3.6 | Policy Gateway 的判定顺序与四个原因码 | 对齐 `src/control/roles.ts:291-305`、`src/shared/protocol.ts:671-676` |
| 3.7 | 撤权后下一次判定即拒 | 对齐 `src/control/control-plane.ts:9890` |

### 4.5 阶段 4：真机（**在阶段 3 全绿之前不进行**）

| 步骤 | 内容 |
| --- | --- |
| 4.1 | 安装到真机；确认 **首版不申请** `AccessibilityService`、**不**声明 `SYSTEM_ALERT_WINDOW`（[ADR-A02](ADR-A02.md) §3.5.1、§3.5.5；**复杂 Phone Use 延后，禁令永久**） |
| 4.2 | 按 [ADR-A04](ADR-A04.md) §5.3 区分「系统自动备份」与「自管备份」：关掉自动备份并由 App 自管，或用数据提取规则逐类排除 |
| 4.3 | 用真实控制面注册；核对节点在控制台上的显示（**不是** `dsh`） |
| 4.4 | 断网 → 手机上产生事实 → 恢复 → 补交 → 控制面只记一次 |
| 4.5 | 撤权 → 手机下一次判定即拒 |
| 4.6 | 重装 → 手机**不**凭残留 id 认为自己有授权 |
| 4.7 | Doze / 切网下的存活与断口表现（**观察为主，不下强结论**——见 [ADR-A01](ADR-A01.md) §3.4） |
| 4.8 | **断网 → 本地任务在手机上执行 → 控制面侧没有新建 Ticket / Assignment**（[ADR-A02](ADR-A02.md) §3.1.4、V-2.16） |
| 4.9 | **断网 → 跨节点意图排队 → 重连 → 用原幂等键重试 → 控制面只创建一次 canonical**（[ADR-A02](ADR-A02.md) §3.7.4、V-2.17、V-2.18） |

### 4.6 每阶段的产出格式

对齐仓库既有验收记录的口径（`docs/roadmap/MULTI_NODE_EXECUTION_LOG.md`）：

```markdown
## F-<n> <阶段名>

- 运行环境：<JDK / Gradle / AGP / Kotlin / SDK 版本 / Node / pnpm / OS>
- 执行的命令与结果：<逐条>
- 断言与判据：<哪条通过、哪条失败>
- 未执行 / 未确认：<如实列出>
```

**「未执行 / 未确认」这一栏不许为空**——填「无」是不诚实的。

---

## 5. 阶段验收的判据总表（草案）

| 编号 | 判据 | 依据 |
| --- | --- | --- |
| **S-0** | JDK 是 17 或 21；Android SDK 的 platform 与 build-tools 就位 | §3.2 |
| **S-1** | Android 侧 `./gradlew assembleDebug` 独立成功 | §4.2 |
| **S-2** | `pnpm typecheck` / `pnpm test` / `pnpm build` 与 Android 侧存在前**逐项一致** | `package.json` |
| **S-3** | `pnpm pack` 产物不含 `android/` | `package.json` 的 `files` |
| **S-4** | 仓库根没有 Gradle 文件 | [ADR-A05](ADR-A05.md) V-5.10 |
| **S-5** | Kotlin 与 TypeScript 的协议 JSON 形状逐字段一致 | §4.3 |
| **S-6** | 节点注册成功；`node.status` 的后端**不是** `dsh` | [ADR-A01](ADR-A01.md) V-1.1、V-1.2 |
| **S-7** | 幂等：同一 `idempotencyKey` 只执行一次 | `src/node/dsh-port.ts:238-260` |
| **S-8** | 待发箱：原子发布 + 投递键 + 死信 + 无限重试 | `src/node/outbox.ts:165-177`、`:205-210`、`:555-570` |
| **S-9** | 断网补交只记一次 | `src/control/inbound-report-dedup.ts:24` |
| **S-10** | Policy Gateway：判定顺序 + 四个原因码 + 离线可判定 | [ADR-A02](ADR-A02.md) §3.6.4 |
| **S-11** | 撤权后下一次判定即拒 | `src/control/control-plane.ts:9890` |
| **S-12** | 手机不申请无障碍服务；授权界面不可被 AI 操控 | [ADR-A02](ADR-A02.md) §3.5 |
| **S-13** | 重装后不凭残留 id 认为自己有授权 | [ADR-A02](ADR-A02.md) §3.3.5 |
| **S-14** | 自动备份排除应用私有数据 | [ADR-A04](ADR-A04.md) §5.3 |
| **S-15** | `libs.versions.toml` 里每个坐标在许可证清单中**都有**一行 | §3.5.2 |
| **S-16** | **断网本地任务不转 canonical**：断网时本地任务在手机上执行，控制面**没有**新建 Ticket / Assignment | [ADR-A02](ADR-A02.md) V-2.16；v1.4.1 §2.4 D |
| **S-17** | **离线意图幂等重试**：断网产生的跨节点意图重连后用**原幂等键**提交，控制面**只创建一次** | [ADR-A02](ADR-A02.md) V-2.17、V-2.18 |
| **S-18** | **Phase 0 第三方候选的结论已登记**：Agent Runtime v0.5.0（AAR / MIT）、SQLite Memory 1.3.6（**许可证冲突 + POM 404 → Gate 0 早停项**）、Artefact v3.0.0-beta.11（NOTICE 已核，产物未核）；**SQLite Sync / SyncForge 排除在 MVP 外** | §3.7 |

---

## 6. 本阶段明确未做的事

**未创建的**：

- 没有创建 `android/` 目录、没有创建任何 Gradle 文件、没有写任何 Kotlin 源码；
- 没有创建独立 Android 仓库；
- 没有写任何协议或应用源码、没有添加任何依赖。

**未执行的**：

- 没有下载任何 SDK / Gradle 发行物 / 依赖；
- 没有安装或配置任何 JDK、Android SDK、镜像；
- 没有运行任何构建、测试、类型检查（`pnpm`/`gradlew` 一条没跑）；
- 没有操作任何手机或模拟器；
- 没有执行 §4 的任何一条命令。

**未触碰的**：

- 没有修改主目录 `next` 或任何全局配置；
- 没有 `git add` / `commit` / `push`，没有改动任何 Git 引用；
- 没有触碰 `docs/P2_AUDIT.zh-CN.md` 与 `docs/roadmap/PHASE3_BASELINE.md`；
- 没有触碰系统 Python。

**已清理的**：

- 外部文件读取尝试过程中在仓库根留下的两个临时文件（`tmp-read-external.mjs`、`tmp-x.md`）**已删除**。它们不是本次交付的一部分，也不应留在工作树里。删除后 `git status --porcelain` 只显示 `?? docs/roadmap/android-native/`。

---

## 7. 本阶段推迟的 ADR

按 v1.4.1 §13 的 Just-in-Time 时序，以下两项**本阶段不写 ADR、不做设计**：

| 编号 | 主题（v1.4.1 §13） | 起草 / 裁决时点 | 本阶段推迟的理由 |
| --- | --- | --- | --- |
| **A03** | 本地检索与向量选型（至少两候选）、手机候选提交身份与闭合来源接入、按 `memory_id` 对账的只读增量下行及无墓碑删除语义 | **Phase 2 / 3 Spike 完成后**起草并裁决；Phase 5 候选接入前定案 | 它的结论**依赖实测**（FTS5 中文命中、向量候选、SQLite Memory 的 Gate 0 结论）；提前写必然空洞 |
| **A06** | 文档引擎接入（Artefact Rust vs 轻度原生读取 + 桌面委派）与本地离线模型边界 | **Phase 7 或独立本地模型 Spike 完成后**起草并裁决 | 它的结论**依赖实测**（Native ABI、包体积、真实格式能力） |

**一条必须说清的边界**：**不设「先批准全部 ADR 才能开始 A03 / A06」这条前置**——v1.4.1 里没有它。A03 依赖的是 **Spike 的实测结果**，不是 A05 的批准；A06 同理。**推迟不是否决**，也不需要其它 ADR 先全部批准。

---

## 8. 交付物清单（本阶段）

本阶段在 `docs/roadmap/android-native/` 下创建了**五个**文件，全部为**待批准**的文档：

| 文件 | 内容 | 状态 |
| --- | --- | --- |
| [ADR-A01.md](ADR-A01.md) | 身份（`kind`/`backendId`）、兼容回退、双向拓扑、**凭据分层（长期 Keystore / 短期只放内存）**、Doze/切网、模型凭据、**协议变更的授权归属** | **待批准**（§8 有 9 个待决事项） |
| [ADR-A02.md](ADR-A02.md) | 本地任务 vs canonical、离线跨节点意图、立即应用后同步、因果并发与重装、撤权与高影响操作、系统/自身 UI 不可由 AI 操控（含窗口命中 / 身份校验 / DI / FLAG_SECURE）、Kotlin Policy Gateway 一处执行、**权限变更的全网同步与冲突裁决** | **待批准**（§8 有 13 个待决事项） |
| [ADR-A04.md](ADR-A04.md) | 手机本地持久化集合、D4 与手机独立恢复、**备份边界（逐类裁决）**、令牌隔离、不备份 AI 临时权限或 Live State、候选/授权/离线意图与过期对账 | **待批准**（§8 有 9 个待决事项） |
| [ADR-A05.md](ADR-A05.md) | 独立本地工程 vs 同仓隔离 Android 工程（含第三方案）、**Spike 建议路径与待批准选项**、与本地-only 约束与**分发义务口径**的关系 | **待批准**（§8 有 7 个待决事项；**正式布局不预先裁决**） |
| [SPIKE_PREPARATION.md](SPIKE_PREPARATION.md) | 本文件 | **待批准** |

---

## 9. 相关文档

- [ADR-A01](ADR-A01.md) · [ADR-A02](ADR-A02.md) · [ADR-A04](ADR-A04.md) · [ADR-A05](ADR-A05.md)
- [节点协议](../../009-node-protocol.zh-CN.md) · [多节点部署与离线恢复](../../026-multi-node.zh-CN.md) · [节点部署](../../015-node-deployment.zh-CN.md) · [控制面 TLS](../../016-control-plane-tls.zh-CN.md) · [Phase 4 协作架构](../../022-phase4-coordination-architecture.zh-CN.md) · [Phase 5 三域记忆契约](../../023-phase5-memory-contract.zh-CN.md)
- [跨设备协作实施计划](../MULTI_NODE_PLAN_v1.1.md) · [跨设备协作执行记录](../MULTI_NODE_EXECUTION_LOG.md)
