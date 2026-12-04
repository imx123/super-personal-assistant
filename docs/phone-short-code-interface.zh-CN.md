# Android 六位码配对接口

正常使用看[试用操作指南](phone-trial-windows.zh-CN.md)，不需要复核以下开发接口。

## 入口和信任

- 手机只走 TLS，正常任务/节点请求继续使用已经保存的固定证书和明确的 origin。首次仅为配对请求建立独立的临时连接，Android 不会跳过 TLS 主机名验证，也不会自动替换既有固定证书。支持证书匹配的 IP、IP:端口和 Tailscale DNS 名。用户输入是地址，不是认证凭据。
- Windows 配对协议必须绑定自己配置的 HTTPS 入口叶证书 SHA‑256。对标准受信 CA 的 TLS 入口可以自动读已验证的叶证书；私有入口可在本机指定实际公开叶证书。Windows 到同机反向代理之间是原有回环 HTTP 信任边界，不能把回环服务转发成可外部访问的明文。
- 只有 Windows 回环控制台上的 operator 能看到待确认行；专用节点或 viewer bearer 不能打开。变更操作还要求同源 Origin、同源 Fetch Metadata（如送出）、JSON 和控制台专用请求头。不从代理头推断可信管理员。

## 握手

三步均为 `POST /v1/android-pairing/{begin,reveal,poll}`。签名用 P‑256 ECDSA/SHA‑256（ASN.1 DER 签名、Base64URL 无填充），摘要是 SHA‑256。序列化使用 UTF‑8 编码的无空格 JSON 数组，域标签含版本。安装键由 Android Keystore 保管。未批准之前不发放、保存任何新 bearer。

1. **begin**：手机先生成随机数并提交包含 `installationId`、`keyId`、安装公钥、显示设备名、随机数的承诺摘要。Windows 才生成自己的随机数和带时限、origin、TLS 指纹及 Windows P‑256 公钥的签名挑战。
2. **reveal**：手机验证签名、证书与 origin，揭示原承诺并签名绑定同一个挑战。Windows 重新检查承诺、公钥签名、有效期；双方从这份同一 transcript 算六位码。数字只供人比较，不作为请求体里的密码或证明；“同意”操作也没有通过输入数字来远程认证。
3. **poll**：手机用已经承诺的安装私钥对新随机数和原挑战签名。Windows 在明确同意后只对这个身份发放一次设备 bearer、固定 HTTPS origin、证书哈希和专用节点 ID；不会发放 operator、Windows 节点、模型或其他手机凭据。加密写入失败不返回 bearer；若领取响应丢失，需重新经人确认，不能重放领取。

挑战有效三分钟、按部署限速和限制并行容量、拒绝重复揭示与已用过的 poll nonce、Windows 重启清除未完成挑战。完成配对的设备使用现有加密存储和同一套已授权的任务 API。用户撤销设备不会自动重跑工作或改动系统权限。

`GET /v1/console/android-code-pairing`：本机 operator 查看是否启用、已认证的短码请求（设备显示名、码、截止时间）、已配设备。对应 POST 操作 `approve`、`reject`、`revoke`，选择明确行 ID，不包含 bearer。旧 `/v1/console/android-pairing` 只管理既有的手动 `trial-phone` 兼容记录。
