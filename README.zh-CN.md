# Super personal assistant

[English](README.md)

独立控制台连接一个 DSH 执行节点。你可以和 Router 对话、派独立工单、建项目或查看进度。项目 PM 负责派工和验收，Worker 在项目工作区执行并回报。控制台还提供会话管理、近期动向、定时消息和部署设置。 [当前交接](project_handoff.md)

控制台按「物流面单」设计系统重做：控制面首页带潮汐表时间轴，外部事件订阅放在设置页。

安卓手机可以用六位码与控制台配对，作为副节点加入：执行 Worker 回合、同步权限与记忆，并且只对你选择授权的来源共享通知正文或已选文档。安卓实现在 [superagent-android](https://github.com/imx123/superagent-android)。

项目源自 [dsh-superagent 研究原型](https://github.com/deepseek-ai/dsh-superagent-prototype)。原有 DSH 插件是另一套入口，保留其 GitHub、可选飞书来源和 DSH 面板。 [来源与版权](NOTICE)

## 启动与使用

- [独立控制面与 DSH 节点部署](docs/015-node-deployment.zh-CN.md)
- [控制台操作](docs/017-console.zh-CN.md)
- [反向代理与 TLS](docs/016-control-plane-tls.zh-CN.md)
- [手机来源、通知共享与单资源期限](docs/phone-native-sources.zh-CN.md)
- [原有 DSH 插件安装](SETUP.md)

## 开发

运行 `pnpm install` 安装依赖并生成 `lib/`。修改代码后可用 `pnpm typecheck`、`pnpm test` 和 `pnpm build` 分别做类型检查、测试与构建。当前功能范围和已有验收记录见[项目交接](project_handoff.md)。

本项目使用 [GPL-3.0-or-later](LICENSE)。上游原型的 MIT 许可保留在 [LICENSE-MIT](LICENSE-MIT)。
