# Codex 的 Antigravity 插件

在 Codex 聊天里把任务交给 Google Antigravity。Codex 可以沿用当前项目目录派发任务、等待结果、取消任务，或在同一条 Antigravity 对话里继续追问。插件通过本地 MCP 工具调用 Google 的官方 `agy` 命令行接口。

## 安装

1. 安装 [Antigravity CLI](https://antigravity.google/download) 和 Node.js 20 或更新版本。在终端运行一次 `agy`，完成 Google 登录后退出。
   如果 Windows 提示找不到 `agy`，可直接运行官方默认位置的程序。

   ```powershell
   & "$env:LOCALAPPDATA\agy\bin\agy.exe"
   ```

2. 在终端注册 GitHub 上的插件库并安装插件。

   ```powershell
   codex plugin marketplace add wishlessable/antigravity-codex
   codex plugin add antigravity@antigravity-local
   ```

3. 重新启动 Codex 桌面应用并新开一个本地聊天。也可以在插件目录的 **Antigravity Local** 来源中找到 **Antigravity**。

如果已经克隆仓库并想测试本地修改，可以在仓库根目录运行 `codex plugin marketplace add .`，再安装插件。

Windows 下会优先查找官方默认安装位置 `%LOCALAPPDATA%\agy\bin\agy.exe`。插件也会查找系统路径和 `~/.local/bin/agy`。如果命令行工具装在其他位置，可以把用户环境变量 `AGY_PATH` 设为可执行文件的绝对路径，再重启 Codex。

### Windows 登录时连接 Google 超时

如果 Windows 已经启用网络代理，可以在登录终端里临时让 Antigravity 走同一条连接。以下命令从 Windows 读取 Google 登录地址的代理，并只对当前终端生效。

```powershell
$target = [uri]'https://oauth2.googleapis.com/token'
$proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)
if ($proxy -ne $target) { $env:HTTPS_PROXY = $proxy.AbsoluteUri }
& "$env:LOCALAPPDATA\agy\bin\agy.exe"
```

重新打开 Google 授权页，使用这次登录生成的代码。插件启动 Antigravity 时会沿用已设置的 `HTTPS_PROXY`，或者在 Windows 上读取系统代理。

## 使用

- 「让 Antigravity 当子代理，审查当前改动，把问题和对应文件行号带回来。」
- 「让 Antigravity 修复这个失败的测试，可以修改相关文件。它完成后你检查差异并重跑测试。」
- 「接着问 Antigravity，它刚才提到的第二个问题能否通过最小改动解决？」

默认使用 Antigravity 的规划模式做审查和分析。用户授权修改时使用 Antigravity 的接受编辑模式。Antigravity 仍按自己的权限设置处理命令和文件访问。需要交互审批的操作可能在后台被拒绝，工具结果会附上 CLI 的诊断信息。委派的任务和 Antigravity 为完成任务读取的上下文由 Google 的服务处理。

Codex 可以同时跟踪最多四个任务。任务记录保留在当前连接中，重启或新开聊天后要重新发起。取消任务会停止运行，已写到磁盘的变更需要按项目流程处理。Antigravity 通过插件的 MCP 工具调用，任务状态会出现在工具结果中。 [Codex 子代理文档](https://learn.chatgpt.com/docs/agent-configuration/subagents) · [Antigravity 后台模式文档](https://antigravity.google/docs/cli/headless/)

## 卸载

```powershell
codex plugin remove antigravity@antigravity-local
codex plugin marketplace remove antigravity-local
```

## 许可证

插件源码采用 [MIT 许可证](LICENSE)。
