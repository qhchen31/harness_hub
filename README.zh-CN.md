# MultiHarnessHub（多端 AI 编程助手本地协作中枢）

[English (README.md)](./README.md) | [给 AI Agent 的使用说明 (agent.md)](./agent.md)

**MultiHarnessHub** 是一个支持 Linux 和 Windows 的轻量级本地协作中枢。两个平台均可连接 **Google Antigravity (`agy`)** 和 **OpenAI Codex (`codex`)**，Windows 还支持 **DeepSeek Harness (`dsh`)**。在 Linux 上，**Claude Code** 也可作为 MCP 主控，把任务交给 Codex 或 Antigravity。

---

## 通俗介绍：它解决什么问题？

如果你在同一台电脑上同时使用多个 AI 编程工具，想让“主助手”把一部分任务派给“另一个助手”帮忙做，过去常见的临时脚本做法通常会遇到 3 个痛点：
1. **每次都是失忆的新对话**：没法选中你在另一个桌面软件里已经聊过一半的历史对话，聊完的结果也不会留在原软件里方便你回头查看。
2. **每次提问都要重新冷启动**：每问一句话都重新拉起一次命令行程序，白白浪费 10–15 秒甚至更久。
3. **安全与善后隐患**：子助手可能互相“套娃”死循环调用、未经同意直接改代码，或者程序异常退出后在后台残留一堆僵尸进程。

**MultiHarnessHub** 把“两两连线”改成了**星型本地中枢**：所有助手统一通过标准 **MCP** 协议连到这一个后台中枢，由中枢统一管理常驻会话、并行任务、权限审批和进程清理。

---

## 已实现的核心能力

- **谁都可以当主控**：接入 MCP 的主助手可以向当前平台上的原生助手单发任务，或**并行广播**给多个助手同时处理。
- **原生历史会话互通**：可以直接列出各桌面软件里已有的历史对话（`hub_list_sessions`）并精确恢复续聊；跨助手产生的对话也会写回各软件原生历史，事后随时可以在原桌面 GUI 中查看或手动接管。
- **按需拉起、常驻复用（Mode 1）**：第一个助手启动 MCP 时自动在后台拉起中枢，后续所有助手共用同一个中枢，消除重复冷启动开销；全部助手断开且空闲超时后自动退出，不长期占内存。
- **纵深安全与防孤儿机制**：
  - **默认只读安全档**：子助手默认以只读权限启动（Codex 与 DSH 均由原生沙箱强制阻断写入）；需要写文件或执行变更时暂停并回传给主控对话，由你在一个界面里统一确认。
  - **内核级进程树托管与防套娃**：Windows 使用 Job Object。Linux 使用 systemd 用户服务、每个子助手独立的 cgroup，以及校验对端身份的 Unix socket。中枢退出或崩溃后会清理受管理的子进程，并阻止子助手回连中枢。
  - **目录白名单**：只允许操作你在 `allowed_roots` 中明确授权的文件夹。
- **纯只读轻量 Web 观察面板**：独立监听本机 `127.0.0.1`（需通过命令行现领 5 分钟一次性口令登录），支持查看各助手在线/忙碌状态、主从对话记录、一键复制原生恢复命令以及导出 `.jsonl` / `.md` 日志（默认保留 30 天自动清理）。
- **极简零冗余**：单仓 TypeScript + Node 26，仅 4 个运行依赖（`@modelcontextprotocol/sdk`、`@agentclientprotocol/sdk`、`koffi`、`yaml`），数据库直接使用 Node 26 内置的 `node:sqlite`。

---

## 在 Linux 上安装

准备 Node `>= 26.13.1 < 27`、systemd 用户会话，以及支持 `cgroup.kill` 的 cgroup v2。安装并登录要使用的原生助手。已在 Ubuntu 22.04 上验证 Codex `0.171.0-alpha.13.2` 与 Antigravity `1.5.12`。

```sh
npm ci
npm run build
```

在 `~/.multi-harness-hub/config.json` 的 `allowed_roots` 中填写允许访问的 Linux 绝对路径。Codex、Antigravity 和 Claude Code 的 MCP 注册与验证步骤见 [Linux 安装指南](LINUX.md)。

## 本地安装与使用指南（Windows 11）

### 1. 环境准备
- **Windows 11**（64 位）
- **Node.js `>= 26.13.1 < 27`**（需内置 `node:sqlite`）
- 本机已安装以下至少一个 AI 编程工具：
  - **Antigravity (`agy`)** `1.5.18+`（支持 `agy acp`）
  - **OpenAI Codex Desktop**（WindowsApps `0.171.0+`，支持 `codex app-server`）
  - **DeepSeek Harness (`dsh`)**（桌面版 `--profile acp`，自动继承桌面端 `llm-pi-ai` 中的 OpenRouter 等第三方模型配置）

### 2. 安装依赖并编译
在项目根目录用 PowerShell 执行（Windows 下建议用 `npm.cmd` 避开脚本执行策略限制）：

```powershell
npm.cmd ci
npm.cmd run build
```

### 3. 配置允许访问的工作目录
创建 `%USERPROFILE%\.multi-harness-hub\config.json`，填入允许子助手访问的项目根目录：

```json
{
  "allowed_roots": [
    "E:\\Project",
    "C:\\Users\\<你的用户名>\\Downloads"
  ],
  "max_permission": "allow-all",
  "idle_timeout_ms": 1200000
}
```

- `allowed_roots`（**必填**）：允许子助手工作的绝对路径白名单。
- `max_permission`（可选）：默认 `"allow-all"`；改为 `"manual-approval"` 可硬封顶，禁止任何助手自行切为全放行。
- `idle_timeout_ms`（可选）：全部主控断开后保持热态的空闲超时时间（毫秒）。
- `codex_exe` / `web_port`（可选）：按需覆盖 `codex.exe` 路径或固定 Web 面板端口。

### 4. 在各助手中接入 MCP
将每个助手的 MCP 服务指向同一份编译后的入口脚本，仅需按宿主修改 `--caller <agy|codex|dsh>`：

- **Antigravity**（`~/.gemini/config/mcp_config.json`）：
  ```json
  {
    "mcpServers": {
      "multi-harness-hub": {
        "command": "C:/Program Files/nodejs/node.exe",
        "args": ["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "agy"],
        "timeoutSeconds": 600
      }
    }
  }
  ```
- **Codex**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.multi-harness-hub]
  command = "C:/Program Files/nodejs/node.exe"
  args = ["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "codex"]
  tool_timeout_sec = 600
  ```
- **DeepSeek Harness (DSH)**：按 DSH 本地 stdio MCP 插件方式，在 `desktop` profile 中注册上述命令与参数 `["E:/Project/MultiHarnessHub/dist/src/mcp-shim/main.js", "--caller", "dsh"]`（注意保持 `profiles/acp/` 纯净，不要在 `acp` 中注册）。

重启或重载 MCP 后，即可看到 **7 个统一工具**：`hub_list_harnesses`、`hub_list_sessions`、`hub_open_session`、`hub_send`、`hub_wait`、`hub_policy_and_approve`、`hub_control`。

---

## 打开纯只读 Web 观察面板

在任意一个主助手连上中枢后，Linux 上运行 `npm run web:token`，或在 Windows PowerShell 中运行下面的命令。

```powershell
npm.cmd run web:token
```

终端会打印本机访问地址 `http://127.0.0.1:<端口>` 与一个 **5 分钟有效的一次性登录码**。用浏览器打开该地址并输入登录码，即可查看实时状态、浏览主从往来对话、一键复制原生恢复命令或导出 `.jsonl` / `.md` 日志。

---

## 测试验证与目录结构

在 Linux 上，将下列命令中的 `npm.cmd` 换成 `npm`。另可用 `npm run smoke:p1 -- --full` 验证两个原生助手、并行广播、会话恢复与进程清理，此命令会调用真实模型。

```powershell
npm.cmd run test:phase1                          # 核心确定性边界测试（零模型费用）
npm.cmd run test:edge -- dist/test/web.test.js   # Web 安全防护与 30 天日志清理测试
npm.cmd run smoke:p2                             # Web 只读面板端到端 HTTP 冒烟
```

- `src/daemon/` — 中枢守护进程、Mode 1 生命周期、SQLite 持久化、会话租约、任务与审批状态机
- `src/mcp-shim/` — 薄 MCP stdio 转发入口与 7 个冻结工具定义
- `src/adapters/` — `CodexAdapter`、`AgyAcpAdapter`、`DshAcpAdapter` 三端适配器
- `src/platform/` — Linux Unix socket、cgroup 与 systemd 启动，以及 Windows 命名管道、选主与 Job Object 监管
- `src/web/` — 独立鉴权纯只读 Web 观察面板
- `agent.md` — 面向 AI Agent 的精简操作手册
- `docs/` — 本地架构设计报告与 Phase 1–2 实施/验收记录，由 Git 忽略
