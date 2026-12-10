# 微信渠道运维工具（wechat-ops）

配合 AI8 Work 的微信 iLink 渠道插件（AionCore `:端口/api/channel/*`）做的常驻守护：

- `wechat-ops.js` — 轮询渠道状态：自动批准 pairing、新消息通知、转人工关键词强提醒（人工/客服/投诉/退款/退货/差评/发票/对账…），并识别 AI 自己回的「转人工」。端口每轮重新探测，AionCore 重启也能接上。
- `wechat-mcp.js` / `wechat-mcp.sh` — MCP stdio 服务，7 个工具，供 AI8 会话调用。
- `install-wechat-ops.sh` — `install` / `uninstall` / `status`，装 `com.ai8.wechat-ops`（KeepAlive，auto-reconnect）。

配置：`~/Ai8Work-config/wechat-ops.json`（端口、关键词、通知开关）
日志：`~/Ai8Work-logs/wechat.log`
