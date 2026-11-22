# 跨设备协作执行记录

## F-0 基线核查

`feat/multi-node` 在独立 worktree 从远程 `next` 的 `21efcc7da98e5f4109b270a9242fe609e8714834` 切出，包含 `b66ca88`（P3-3B 高层交接）和 `3364630`（P3-4 工作区实验）。切出时工作树干净。仓库内的 [跨设备 v1.1 规范](MULTI_NODE_PLAN_v1.1.md) 与用户提供的文件逐字节一致。

- `src/control/node-resolver.ts` 已定义绑定、三层代际和 `SingleNodeResolver`。`start.ts` 仍从单个 `SUPERAGENT_NODE_URL` 连接节点，控制面仍登记 `dsh` 后端。
- DSH 插件从 `src/node/plugin.ts` 接入宿主，`src/node/dsh-port-host.ts` 维护底层会话、回合和投递事实。控制面的稳定会话 ID 及工具角色校验属于控制库。实施时保留现有工具权限及停止确认边界。
- 测试已有 `tests/fixtures/fetch-port.ts` 与 `tests/fixtures/fetch-servers.ts`，后续的双节点 HTTP 测试可直接复用。
- Windows 上通过 TypeScript 类型检查和 tsdown 构建，9 个定向测试文件共 161 个测试通过。使用 Vitest `--configLoader runner`，配置加载无需写入共享依赖目录。

F-4 保留给两台 Windows 设备的实机验收。本次工作环境可执行独立数据目录下的本地 dry run。

## F-1 节点与后端适配器

- 生产 DSH 插件通过 `DshBackendAdapter` 接入。独立演示入口保留原有 `FakeNode`，可配置能力的内存后端用于适配器测试。
- 控制会话 ID 保持稳定。运行时会话按 `(nodeId, backendId, backendSessionId)` 索引，同一后端内的身份冲突会被拒绝。新派工写入 `controlSessionId` 和兼容别名 `sessionId`，旧记录仍可读取。
- 适配器公布实际能力。DSH 回执可证明入队，整会话停止和纯回合打断各走自己的命令。不支持中断的后端返回 `UNSUPPORTED_CAPABILITY`。双节点控制台能力与选路留待 F-2 接通。
- 独立验收通过类型检查、tsdown 构建及 19 个文件的 342 项定向测试，包含相同运行时 ID 的两种模拟适配器、真实 HTTP 上的不支持中断响应和旧派工兼容回归。

## F-2 静态节点清单与选路

- 控制面以 `SUPERAGENT_NODES` 读取独立节点凭据和后端配置。主节点注册是启动条件，副节点离线时继续启动并重试。旧 `SUPERAGENT_NODE_URL` 配置可继续使用。
- Router 首次绑定持久化。独立工单的设备和后端在派工前落库，Worker 启动在事务提交之后。快路由从持久化记录恢复 `@node:<nodeId>` 的目标，高层派工复核用户连续原话。节点不可用时保留原绑定。
- 节点各自接收命令和发布事件。控制台全局序列保留，页面显示节点、后端、可用能力和产物摘要。副节点通过 `standalone/<ticketId>` 解析本地目录，节点端在创建目录和读取产物前检查真实路径。
- 本地 dry run 通过 15 项双节点 HTTP/SSE 测试，覆盖并行派工、复合会话身份、重启绑定、离线拒绝、能力判定及两端产物哈希。类型检查、构建、199 项阶段定向测试及 72 项重注册和回调回归复测通过。
- 启动参数及本地复现见 [跨设备控制面运行手册](../026-multi-node.zh-CN.md)。
