# Android 原生节点的 Tailscale 联机验收

电脑和手机需在同一个 Tailnet。先确认 Windows 的 Tailscale 客户端已连接并分配 `100.64.0.0/10` 内的 IPv4 地址，再从 Superagent 本地工作树运行：

```powershell
node tooling/android-native/tailnet-acceptance.mjs
```

工具会在电脑 Tailscale IPv4 的 8443 端口启动临时 HTTPS 服务，并显示本次的 `pairing.txt` 路径。使用 `SA_ANDROID_ACCEPTANCE_PORT` 可为单次运行指定端口。本轮证书由 `openssl` 签发：依次使用 `SA_ANDROID_ACCEPTANCE_OPENSSL` 指定的程序、PATH 中的 `openssl`、Git for Windows 自带的 `openssl.exe`；`SA_ANDROID_ACCEPTANCE_OPENSSL_CONF` 可指定配置文件，未指定时使用 Git for Windows 的 `openssl.cnf`，该文件不存在时用 openssl 的默认配置。服务只接受本次配对节点，在独立目录建立控制面与工单。配对码只交给测试手机。

安装独立调试包 `superagent-android-acceptance-20261203-r4.apk`（包名 `superagent.android.acceptance`）。手机接入移动数据和 Tailscale 后，打开「节点验收」，粘贴配对码并点击「开始验收」。Android 13 及以上会在需要时请求通知权限。手机显示逐项结果，调试包允许截图，电脑的 `evidence.jsonl` 保存同一轮记录。状态请求重试时，手机同时显示连接错误或主机返回的 HTTP 状态。

自动步骤包括节点注册、Worker 派工与执行、业务报告、指定回合中断后继续、同一运行实例断流重连，以及停止回执重投。模型使用独立测试端点。实际蜂窝切网、长时锁屏、Doze、系统回收、前台服务配额和真实模型都需要另行验收。

自动步骤结束后，验收应用会停止本轮节点并清理临时配置。中途可点「停止验收」。看完结果后卸载本次安装的临时调试应用。电脑端可按 Ctrl+C 停止监听。工具最长等待 45 分钟，自动步骤收尾后保留结果页 5 分钟。退出时清理配对文件和本次证书私钥，保留报告和验收数据库。

点「停止验收」会取消当前状态请求。开始按钮恢复后可粘贴下一轮的码，应用会收拾前一轮留下的验收配置。配对码可以在同一轮重连或重试。主机服务退出或验收结束后的查询窗口到期后，启动下一轮并使用新码。

手机状态请求超时时，可在同一网络用手机浏览器打开配对码所指的主机地址和端口。测试证书由电脑为本轮签发，浏览器出现证书提示即可返回。电脑记录中的 `tailnet_tcp_connected` 表示监听端收到第一个外部 Tailnet TCP 连接，`tailnet_status_authenticated` 表示状态查询通过本轮凭据校验。节点注册有独立结果。
