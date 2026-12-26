# 群历史补查和 Windows 通道保活

## 读取群里的最新记录

像以前一样调用 `qq_read_history`，读取最新一页时省略 `message_id`。读取指定旧页和私聊的行为不变。补查不会发消息、标记已读、推进等待游标或唤醒模型。

- 最新消息距现在至少 10 分钟、缺少有效时间，或同群事件缓存里有更新消息时，服务会检查能否继续向更新方向读取。
- 优先用同群新事件的消息 ID 重新定位。否则从已读到的最后一条开始，最多补查 2 页，每页请求 60 条，锚点也可能占一条。补查共用 10 秒预算，同群每 60 秒最多触发一轮。
- 发现更晚的记录后，在内存中保留最多 30 分钟的补查位置（消息编号和时间）。下一轮仍读到旧页时，会先核对位置再继续，成功续查时返回 `freshness.resumed: true`。重启后位置失效。
- 按消息 ID 去重，仍只返回请求的条数。要翻更早的记录，把返回的 `next_message_id` 传给下一次的 `message_id`。跳转到新的事件位置不保证中间历史连贯。

### 如何解读结果

| 群最新页的字段 | 含义 |
| --- | --- |
| `freshness.stale_detected` | 首次读取时发现可能过旧，安静的群也会触发 |
| `freshness.latest_time` | 最后读到的消息时间，Unix 秒，缺失时为 null |
| `freshness.forward_pages` / `added` | 向更新方向请求的页数和补到的消息数，直接换锚点时可为 0 |
| `freshness.possibly_stale` | 补查后仍可能过旧。为真时会附带 `history_complete: false` 和提示 |
| `freshness.reason` | 例如 `recent`、`live_anchor`、`no_progress`、`missing_anchor`、`page_limit`、`timeout` 或 `cooldown` |

如果仍可能过旧，告诉用户“目前最晚读到某时，无法确认是否有更新消息”。不要据此判断群里没人发言。SnowLuma 没有可用锚点、只返回原记录或补查超限时，可以等群里有新消息再读。处于冷却期时参考 `retry_after_ms`，不要循环重试。断线造成的历史缺口仍需按需核对。

## Windows 保活

先按 [安装说明](../README.md) 配好 `config/local.ps1`，确认 HTTP 模式能正常运行。保活可替代手动启动本地 HTTP 服务。默认只管理本地 MCP，使用 stdio 的客户端无需启用。

在项目根目录打开 PowerShell，按需单独运行下面的命令。

```powershell
# 启动后台保活。重复执行不会多开
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\keepalive.ps1 -Action Start

# 查询保活、QQ、MCP 和通道状态
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\keepalive.ps1 -Action Status

# 只停保活，保留现有连接
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\keepalive.ps1 -Action Stop

# 停保活，并关闭匹配本项目的 MCP 和已配置的 QQ 通道
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\keepalive.ps1 -Action Shutdown
```

关闭启动窗口后保活继续工作。要主动断开，先结束聊天任务再用 Shutdown。升级前也请先停止保活。保活不会关闭 QQ 或 SnowLuma，不安装开机启动项。重启电脑后需再次启动。

### 可选的通道恢复

如果已经有能独立启动 QQ 通道的本地 PowerShell 脚本，在 `config/local.ps1` 末尾按自己的配置添加以下设置。重新运行 setup 前先备份这些本机设置。

```powershell
$env:QQ_TUNNEL_SCRIPT = 'D:\SnowLuma\start-qq-tunnel.ps1'
$env:QQ_TUNNEL_PROFILE = 'qq-chatgpt'
$env:QQ_TUNNEL_HEALTH_PORT = '8081'
# 仅当通道依赖本机代理时设置
# $env:QQ_PROXY_PORT = '15236'
```

- 上面的路径和端口仅供示例。通道脚本需由你提供，能在后台无交互运行。只使用自己信任的脚本，不要把凭据或私人配置提交到仓库。
- 通道使用 `tunnel-client.exe run --profile <名称>`，要求本机健康端点 `http://127.0.0.1:<端口>/readyz` 返回 `ready`。为 QQ 单独使用一个 profile 和健康端口。Shutdown 会按 profile 匹配通道进程，包括之前手动启动的同名通道。
- 默认 MCP 启动脚本为 `scripts/start-http.ps1`。已有独立启动脚本时，可用 `QQ_SERVICE_SCRIPT` 指定绝对路径。Shutdown 需要 Node 路径和本项目的 server.mjs 绝对路径都能匹配。

### 什么时候会恢复

约每 15 秒检查本地 MCP 和已配置的通道。服务缺失时，先核对 QQ 账号和在线状态，再依次启动 MCP、通道。配置了代理端口时还会等待代理可用。连续失败会逐步延长重试间隔，最长 5 分钟。日志位于 `QQ_MCP_DATA_DIR` 下的 `keepalive.log`，默认是 `data/keepalive.log`。

看到 `waiting_for_qq` 时，请确认 QQ 已登录且 SnowLuma 接入了正确进程。看到 `waiting_for_proxy` 时检查本机代理。如果端口已占用或进程仍在重连，保活会等待并记录 `unready_mcp` 或 `unready_tunnel`，不会强杀进程。持续卡住时，核对启动参数和日志后用 Shutdown 和 Start 手动重启。保活不会自动登录 QQ、启动聊天或绕过上游限流。
