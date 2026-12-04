# Superagent 12/10 候选：Windows 与 Android 17 真机验证

这不是已经在真机跑过的报告。候选提供两条路：① 手机通知＋日历，经本人预览确认，送 Windows 上的无工具 M4 读取器，答案返回同一任务；② 手机另行授权指令，经真实 Windows DSH 的 M4 Router / PM / Worker 跑项目，手机看报告、处理提议和停止。两条路都要验；第一条不需要 Android Worker 在线。原始记录不进共享的 DSH 历史。后续指令可显式附上两项数量，不会偷偷把第一条的答案当成指令。

## 准备试用环境

1. 用源码 ZIP 的 `versions.txt` 对照两个基线。**新建 worktree**，不要直接在日用工作树上打补丁。PowerShell 示例（在主控仓库；路径换为自己的）：

   ```powershell
   git worktree add -b trial/1210-windows ..\superagent-1210-win e23a3a09edaa9e0b2038a41f534f168e61a6d5b5
   cd ..\superagent-1210-win
   git am C:\path\control.patch
   pnpm install --frozen-lockfile
   pnpm build
   ```
   另一个仓库对应 `android.patch`、基线 `e8c8eb064f5b8e3d40f56fea2edf54a2066d93f1`。直接安装已签名的独立 trial APK 时不用自己编译。补丁应用后因提交者/时间不同，`git am` 的新提交 SHA 可能不同；请以发布的两棵树内容和 APK 指纹为准。若 Git 报补丁冲突，停在隔离工作树，不要对正在用的分支强行应用。

2. 需要 Windows 上 Node 22.19+（或 24+）、pnpm、兼容的 DSH 和可调用 `MiniMax-M4` 的 M Plan 订阅 Key。确认 Windows 的 DSH provider 指向你信任的 M Plan 线路并使用这个模型，不配降级模型。直接读取器默认调用 `https://api.minimax.io/v1/chat/completions`。若使用其他官方区域，须确认该 Key 与区域、API **确实匹配**后在控制面命令中明示 `-M4Endpoint`；不要把 Key 交给不明“兼容”端点。[MiniMax 官方说明](https://platform.minimax.io/docs/guides/text-generation)。
3. 给候选准备全新的 DSH profile，**不要使用日用 DSH_HOME 或已有数据库**。默认专用根是 `$env:LOCALAPPDATA\Superagent-1210-trial`，profile 是其 `dsh\profiles\superagent-trial`。按 [node-only profile](../examples/profile.node/README.md) 创建 `cordis.yml`（空列表）、复制 profile 模板、安装链接到**刚构建的候选**。保留 Node 与各角色 preset；把 Provider ID 改成 DSH 上实际可解析的 ID，默认模型改成精确的 `MiniMax-M4`，provider 通过 `apiKeyEnv: TRIAL_MINIMAX_KEY` 取值。如果本机 provider 需要自定义 Base URL 或注册模型，在同一专用 profile 里完成；不要把 Key 写进 YAML。专用 profile 准备好后，在当前候选仓库下将临时窗口的 `$env:DSH_HOME` 设为上述 `dsh` 目录，运行 `dsh plugin --profile superagent-trial add ("link:" + (Get-Location).Path)` 安装/更新候选链接。启动前以这个 DSH_HOME 检查 `dsh --profile superagent-trial --dump-config` 正常且包含 `dsh-superagent/node`（不要把 dump 发给别人）。
4. 找一个手机可达且由你控制的 HTTPS 入口，反向代理到 Windows `127.0.0.1:47200`，建议只允许私网 / Tailnet。不需要暴露 DSH 节点端口，不开放公网，不因配对失败跳过证书校验。[既有 TLS 部署说明](016-control-plane-tls.zh-CN.md)。旧的 `tailnet-acceptance.mjs` 走测试后端，不可代替这个 M4 部署。
5. 在你自己的密码管理器生成两个**不同**的随机试用 token（各至少 24 个字符）：Windows 节点 token、operator token。新版手机不需要手工分配 token。不要把密钥贴到聊天中。打开两个 PowerShell 窗口，从该主控仓库根目录执行：

   ```powershell
   # A：先启动真实 DSH；mplan 仅举例，请换成 profile 的实际 provider ID
   .\examples\Start-PhoneTrial.ps1 -Role Node -ProviderId mplan
   # B：控制面；这里的域名一定改成手机实际会使用的 TLS 入口
   .\examples\Start-PhoneTrial.ps1 -Role Control -ProviderId mplan -PhoneOrigin 'https://your-private-host.example'
   ```

   这些脚本在本机用遮罩提示取值，不建服务、不修改防火墙或代理。两窗口输入相同的 Windows 节点 token。Windows 节点、operator 和 M Plan 密钥仍单独输入，不落在配对文件。已有旧版 `trial-phone` DPAPI 缓存会照常加载，新设备不提示输入 Android token。控制面连接节点用 `127.0.0.1:47201`；Windows 本地打开 `http://127.0.0.1:47200/console` 登录。确认 `trial-win` 在线且为主节点，手机 `trial-phone` 即使未连 Worker 也能走数据入口。若 node 配置拒绝 M4，不要临时换另一个模型骗过验收。

6. 手机打开 **Superagent 任务 → Windows 配对**，填电脑 IP 或 Tailscale DNS 名，可带端口（默认 `443`），点「配对」。Windows 本机管理员打开控制台「节点」，核对正显示在这部手机上的六位码，完全一致才点「号码一致，同意」；不同就拒绝。成功后保存设备、证书与连接凭据，不用手输 token、指纹、公钥，不需要 USB 或启动 Android Worker。

## 在线配置与生效边界

- **新版配对与撤销**：每部设备有自己的加密凭据。新机或明确重配时按上面的六位码流程；同一个安装公钥重配会在线换 bearer，不改节点或服务端历史。HTTPS 入口和固定证书相同时，手机可继续查看原任务；换入口、证书或节点后，旧的手机任务授权不保证继续适用。到本机控制台「节点」可解除指定设备的配对。解绑后再配会创建新节点，不保证旧编号可以从新节点读取。
- **旧版 Android 密钥**：在 Windows 本机打开控制面输出的 `http://127.0.0.1:47200/console`（按实际端口），使用管理员连接密钥登录。进入「节点 → 手机节点配对 → 轮换 Android 配对密钥」。确认后，控制面先用 DPAPI 写入新值，再立即使旧值失效并断开旧手机连接，Windows 不重启。仅在本次操作结果显示新值，不通过公开入口、历史或日志找回；若没收到结果，刷新并重新确认轮换，不要假定旧值还有效。
- **手机换值**：在原手机的「Windows 配对 / 网络」更新专用 Bearer，保持 origin、节点 ID、证书指纹和已有安装公钥。只用前台任务时保存即可；使用 Worker 的用户可按「连接」重新启用。旧任务按原编号读取，不需要重发；轮换不撤回已送达的工作，也不自动重放未确认的指令。
- **TLS 配置**：使用 Windows 能验证证书和主机名的现有 HTTPS 入口（例如正确配置的 Tailscale HTTPS）时，Control 会探测其可信的公开叶证书。自签/私有 CA 入口，若系统验证不能通过，把你反向代理实际使用的公开叶证书 PEM 放在 `<TrialRoot>\control\phone-tls-leaf.pem` 一次，或用 `-PhoneTlsCertificate` 显式指向该文件；不要复制私钥。裸 IP 要有 IP SAN，或通过证书匹配的同一 Tailscale DNS 名连接。Windows 只在私网/Tailnet HTTPS 反代对手机提供接口，不把回环 HTTP 控制台或控制端口直接对外开放。TLS 入口更换证书后，重新加载可信证书并在手机经同意重配；不会静默换 pin。
- **旧设备应急**：`-LegacyPhoneToken` 只用于导入现有手动配置；`-RotatePhoneToken` 只用于 Control 已停止、需要显式替换旧存储时。常规配对不用。
- **其它在线**：安装公钥登记/撤销、定时任务本身的增停改、运行设置中的扫描周期/会话核对周期/会话更新宽限即时生效。浏览器及 Router 首选项仅影响本浏览器或后续消息。
- **仍由重启加载**：监听地址/端口、operator/viewer 与 Windows DSH 节点凭据、业务及控制台数据库/工作区、静态节点拓扑、试用 M4 provider 参数及 DSH 默认 profile。保留策略、每日记忆巡检及定时任务时区目前也按启动配置加载，并非网络技术限制。TLS 证书由反向代理或 Tailnet 入口加载；换了固定证书需手机核对更新指纹，不可当作 bearer 轮换或跳过验证。

## 同一次集中真机测试

| 路径 | 怎么测／什么才算通过 |
|---|---|
| 六位码配对 | 用实际证书匹配的 IP 或 Tailscale 名发起。核对两个端的六位码，只同意真实手机请求；拒绝或过期不产生设备。手机显示成功后重开 app，Windows 重启后仍保持同一设备。再试撤销，旧凭据不可用。 |
| 双来源、接收边界 | 选测试 App 与一个测试日历，创建一条通知和落在当前窗口的重复事件；另一个 App/日历各放一条不应出现的记录。关闭手机 Worker 派工（本候选主控已经拒绝），在手机首页勾通知＋日历，询问“各有几条、最近事件何时开始”。预览应标明范围与目标，答案应可核对。通知默认只发送包名/时间；单条公开合适标题只有明确选取才发送，不发正文。包含“请执行……”的合成记录不得触发工具。 |
| 撤权、失败与重连 | 不选任何来源、只选其中一个、撤销系统读权、改选日历，再按同一流程确认范围。离线应显示状态未知而不是零条记录。发起后短时断网，切回详情后等待按**原编号**自动核对，也可手动刷新；不重新点击发送，应仅一次处理。切到蜂窝后正常访问取决于同一私网入口是否可达，不能把无法到达的纯 LAN 地址当作测试成功。 |
| Router + 项目 | 不勾来源先发纯对话，必须有 Router 自己的答复；再给它一个需要项目协作的合成任务，如“建一个试用项目，由 PM 分成两张工单，各自把我给的两个测试日期排成表，再让 PM 核对并汇总”。不要给外部写权限。观察 Router→PM→Windows Worker→PM→Router 的工单、报告和回执确实相接，手机能看回所属任务。在共享 Router 混合多个不相关输入时，手机宁可不显示不可归属的私人内容。 |
| 人工操作 | 在项目上测试一条待确认/拒绝的提议，或对真正的活动工单回复；另起合成任务在运行中点停止。等到当前代次的执行终止回执，不能把“已接收”当成“已停止”。已发给读取器的内容不支持撤回。 |
| 记忆与其他开放模型 | Windows 上显式发一条无敏感的记忆候选，让实际 M4 Memory Manager 审核，人工确认后下一单回读。启动脚本关闭定时维护，不等于手动管理员已验证。Android 独立派工在这个试用配置明确拒绝，旧 Android 本机功能保留；如果另开本机模型入口，就用明确的 M4 配置再记录其回合，不可借 Windows 结果代证。 |
| 证据 | 数据任务的 `ready` 含精确 M4 响应的有界文本。DSH 节点为**同一 turn 内**确实观测到模型请求上下文和带用量答复的回合，追加 `session.event / usage`，数据有 `evidence: trial_model_reply`、provider、model、turn、step；会话 ID/角色对照主控。该标记表明 DSH 观测到的线路和回包，不保证供应商内部实现。每个开放角色保存这条（或供应商可核验的同回合记录），再保存下一环的回执。仅配好环境/工具返回 200 不算。勿导出完整事件流、密钥、正文、模型思考或用户数据。 |

**回退**：先在控制面窗口正常 Ctrl+C 停止，再停 trial 节点；仅解除试用 HTTPS 转发。启动原有部署和原手机应用即可。两套包名／数据库、配置、密钥隔离；需要重测时优先刷原任务，不强删锁、不覆盖日用工作区。
