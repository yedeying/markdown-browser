# vmd 本机常驻服务（macOS LaunchAgent）

本机已配置 `launchd` 用户级常驻服务，开机/登录后自动在 `~`（`/Users/yedeying`）目录以 `8888` 端口运行 `vmd`，崩溃或退出时自动拉起，无需手动启动。

## 服务配置

- **Service Label**: `com.vmd.server`
- **Plist 路径**: `~/Library/LaunchAgents/com.vmd.server.plist`
- **运行命令**: `/Users/yedeying/.npm-global/bin/bun /Users/yedeying/Files/web/self/markdown-browser/dist/cli.js /Users/yedeying --port 8888`
- **工作目录**: `/Users/yedeying`
- **监听地址**: `http://localhost:8888`
- **保活策略**: `RunAtLoad = true`（登录即启）、`KeepAlive = true`（异常退出自动重启）
- **标准输出日志**: `~/Library/Logs/vmd-server.log`
- **错误输出日志**: `~/Library/Logs/vmd-server.err.log`

## 常用管理命令

### 更新构建后自动重启（推荐）

每次修改代码或 `git pull` 后，重新构建并执行 `kickstart -k` 即刻重启服务加载新 `dist/`：

```bash
cd ~/Files/web/self/markdown-browser && bun run build && launchctl kickstart -k gui/$(id -u)/com.vmd.server
```

### 仅重启服务

```bash
launchctl kickstart -k gui/$(id -u)/com.vmd.server
```

### 查看运行状态与健康检查

```bash
launchctl print gui/$(id -u)/com.vmd.server
curl -fsS http://127.0.0.1:8888/healthz
```

### 查看日志

```bash
tail -f ~/Library/Logs/vmd-server.log ~/Library/Logs/vmd-server.err.log
```

### 停用 / 卸载服务

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.vmd.server.plist
```

### 安装 / 重新加载服务

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.vmd.server.plist
launchctl enable gui/$(id -u)/com.vmd.server
launchctl kickstart -k gui/$(id -u)/com.vmd.server
```
