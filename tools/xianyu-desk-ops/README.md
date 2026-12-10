# 闲鱼客服台运维工具（xianyu-desk-ops）

配合「闲鱼客服台」（第三方 Electron 应用，本机装在 `/Applications/闲鱼客服台.app`）的常驻与维护脚本。
bridge 监听 `127.0.0.1:17890`，token 在 `~/XianyuDesk/config/bridge.json`。

| 文件                                | 用途                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| `run-xianyu-desk.sh`                | 启动客服台（`DESK_OPEN=6` 调大并发窗口数），launchd 用它拉起                            |
| `install-xianyu-ops.sh`             | `install` / `uninstall` / `status`，装 `com.ai8.xianyu-ops`（崩溃自启、主动退出不自启） |
| `open-catalog.sh`                   | 打开「链接资料库 / 价格口径」编辑器（`print` 只打印带 token 的 URL）                    |
| `catalog-template.csv`              | 链接资料库 CSV 模板，丢进 `~/XianyuDesk/import/` 自动导入                               |
| `com.ai8.xianyu-ops.plist.template` | launchd 模板                                                                            |

日志：`~/Ai8Work-logs/xianyu-ops.out.log` / `.err.log`

## 常用

```bash
./install-xianyu-ops.sh status        # 进程 + /health
./open-catalog.sh                     # 改价格口径 / 库存 / 锁人工确认
cp catalog-template.csv ~/XianyuDesk/import/新演出.csv   # 一键导入，库存列留空=保留原值
curl -s http://127.0.0.1:17890/health
```

完整说明见 `docs/ai8/assistant-integration.md` 4.1 / 4.3。
