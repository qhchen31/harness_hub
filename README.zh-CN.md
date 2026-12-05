# MultiHarnessHub（多端 AI 编程助手本地协作中枢）

[English (README.md)](./README.md) | [给 AI Agent 的使用说明 (agent.md)](./agent.md)

**MultiHarnessHub** 是一个支持 Linux 和 Windows 的轻量级本地协作中枢。两个平台均可连接 **Google Antigravity (`agy`)** 和 **OpenAI Codex (`codex`)**，Windows 还支持 **DeepSeek Harness (`dsh`)**。在 Linux 上，**Claude Code** 也可作为 MCP 主控，把任务交给 Codex 或 Antigravity。

| 平台 | MCP 主控及 `--caller` 值 | 可委派目标 |
| --- | --- | --- |
| [Linux](#在-linux-上安装) | Antigravity（`agy`）、Codex（`codex`）、Claude Code（`claude`） | `agy`、`codex` |
| [Windows 11](#在-windows-11-上安装) | Antigravity（`agy`）、Codex（`codex`）、DeepSeek Harness（`dsh`） | `agy`、`codex`、`dsh` |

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
  - **默认只读**。Codex 与 DSH 由原生沙箱强制执行只读权限，Antigravity 的只读约束为尽力而为。原生审批请求会回传到 MCP 主控。
  - **内核级进程树托管与防套娃**：Windows 使用 Job Object。Linux 使用 systemd 用户服务、每个子助手独立的 cgroup，以及校验对端身份的 Unix socket。中枢退出或崩溃后会清理受管理的子进程，并阻止子助手回连中枢。
  - **目录白名单**。Hub 会话的工作目录必须位于 `allowed_roots` 内。子助手的文件访问权限由各自的原生沙箱管控。
- **纯只读轻量 Web 观察面板**：独立监听本机 `127.0.0.1`（需通过命令行现领 5 分钟一次性口令登录），支持查看各助手在线/忙碌状态、主从对话记录、一键复制原生恢复命令以及导出 `.jsonl` / `.md` 日志（默认保留 30 天自动清理）。
- **极简零冗余**：单仓 TypeScript + Node 26，仅 4 个运行依赖（`@modelcontextprotocol/sdk`、`@agentclientprotocol/sdk`、`koffi`、`yaml`），数据库直接使用 Node 26 内置的 `node:sqlite`。

Harness 是否可用由运行时握手确定。Codex 须通过 `codex --version` 身份检查并完成 `app-server initialize`，Antigravity 与 DSH 须完成 ACP `initialize`。下文版本号记录已验证的环境，其他版本的兼容性取决于实际协议行为。

---

## 在 Linux 上安装

### 1. 环境准备与构建

使用 Node.js `>=26.13.1 <27`，在常规登录会话中运行，并确保 systemd 用户管理器可用、已委托的 cgroup v2 支持 `cgroup.kill`。迁移时在 Ubuntu 22.04 x86-64（内核 5.15、systemd 249）上验证了 Codex `0.171.0-alpha.13.2` 和 Antigravity `1.5.12`。安装并登录需要的原生助手。Codex 须支持 `app-server`。Antigravity 的 `agy acp` 须支持 `--sandbox` 和 `--process-per-session`。

使用与 MCP 主控相同的 Linux 用户在仓库根目录执行。文件系统检查应输出 `cgroup2fs`。

```sh
node --version
systemctl --user is-system-running
stat -fc %T /sys/fs/cgroup
npm ci
npm run build
```

### 2. 配置允许访问的工作目录

创建 `~/.multi-harness-hub/config.json`，填入 Linux 绝对路径。创建后运行 `chmod 700 ~/.multi-harness-hub` 和 `chmod 600 ~/.multi-harness-hub/config.json`。

```json
{
  "allowed_roots": ["/home/you/Documents/writing-project"],
  "max_permission": "manual-approval",
  "idle_timeout_ms": 1200000
}
```

Hub 先在 `PATH` 中查找，再尝试 `/usr/lib/chatgpt/resources/codex` 或 `~/.local/bin/agy`。如需覆盖自动查找，在 `codex_exe` 或 `agy_exe` 中填写绝对路径。拉起守护进程的主控环境中如设置了 `MHH_CODEX_EXE` 或 `MHH_AGY_EXE`，则以环境变量为准。若用 `--runtime` 建立独立实例，该实例的各主控与取码命令须使用同一个运行目录绝对路径。Linux 使用本机的运行状态和原生会话历史。

### 3. 在各助手中接入 MCP

将示例路径替换为 Node 和实际仓库的绝对路径。各主控使用同一份编译后的 Shim。

- **Codex**。将配置加入 `~/.codex/config.toml`。若设置了 `CODEX_HOME`，使用该目录下的 `config.toml`。也可运行 `codex mcp add multi-harness-hub -- /absolute/path/to/node /absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js --caller codex` 注册，再用 `codex mcp get multi-harness-hub` 核对。

  ```toml
  [mcp_servers.multi-harness-hub]
  command = "/absolute/path/to/node"
  args = ["/absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js", "--caller", "codex"]
  tool_timeout_sec = 310
  ```

- **Antigravity**。将示例条目合并到 `~/.gemini/config/mcp_config.json` 现有的 `mcpServers` 对象中，用 `agy mcp list` 核对 CLI 注册结果。

  ```json
  {
    "mcpServers": {
      "multi-harness-hub": {
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js", "--caller", "agy"],
        "timeoutSeconds": 310
      }
    }
  }
  ```

- **Claude Code**。使用 `--caller claude` 注册为主控。如果仅在当前项目使用，将 `--scope user` 改为 `--scope local`。

  ```sh
  claude mcp add --transport stdio --scope user multi-harness-hub -- \
    /absolute/path/to/node /absolute/path/to/HarnessHub/dist/src/mcp-shim/main.js --caller claude
  claude mcp get multi-harness-hub
  ```

  在新开的 Claude Code 会话中用 `/mcp` 检查连接。Linux 迁移时已通过 Shim 验证 `claude` 调用身份，Claude Code 原生客户端验收待完成。

### 4. 验证连接

1. 重载 MCP 或新开主控会话，确认服务提供七个工具，再调用 `hub_list_harnesses`。Linux 应列出 `agy` 和 `codex`，并按需启动可用的子助手。
2. 用 `hub_open_session` 选择与主控不同的目标，传入白名单内的绝对 `working_dir` 和 `permission: "read-only"`。用 `hub_send` 发一条简短提示词，任务未结束时用 `hub_wait` 查看，最后用 `hub_control` 的 `action: "close"` 释放会话。若主控的请求超时较短，可用异步发送和轮询。
3. Antigravity 报告原生会话占用状态未知时，先确认该对话空闲，再使用 `force_resume: true`。Linux 按工作目录复用 Antigravity 子进程，使原生历史记录对应的授权目录。

子助手离线时，先核对可执行文件、版本和登录状态。守护进程启动失败时，在同一用户的登录会话中检查 systemd 用户管理器和服务日志。cgroup 管理受监管的子进程，同一 Linux 用户下拥有不受限制访问权限的进程共享该用户的 systemd 会话权限。

```sh
systemctl --user is-system-running
journalctl --user -u 'multi-harness-hub-*.service' -n 40
```

## 在 Windows 11 上安装

### 1. 环境准备
- **Windows 11**（64 位）
- **Node.js `>= 26.13.1 < 27`**（需内置 `node:sqlite`）
- 本机已安装以下至少一个 AI 编程工具：
  - **Antigravity (`agy`)**（支持 `agy acp --sandbox --process-per-session`，已验证 `1.5.18`）
  - **OpenAI Codex Desktop**（支持 `codex app-server`，已验证基线 `0.171.0`，另已验证 `0.174.0-alpha.17` 的发现与握手）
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
- 可用 `codex_exe` 或 `agy_exe` 填写可执行文件的绝对路径以覆盖自动查找。拉起守护进程的主控环境中如设置了 `MHH_CODEX_EXE` 或 `MHH_AGY_EXE`，则以环境变量为准。
- Windows 上自动查找 Codex 时使用 WindowsApps 内的 OpenAI 商店包。显式配置可指向包外可信来源的 `.exe`。
- 可用 `web_port` 固定本机回环端口，设为 `0` 时自动分配。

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

重载 MCP 或新开主控会话，确认服务提供七个工具，并调用 `hub_list_harnesses` 确认列出 `agy`、`codex` 和 `dsh`。已安装且可用的子助手应显示 `online: true`。各工具的参数见 [Agent 使用说明](agent.md#1-the-7-mcp-tools)。

---

## 打开纯只读 Web 观察面板

在任意一个主助手连上中枢后，Linux 上运行 `npm run web:token`，或在 Windows PowerShell 中运行下面的命令。

```powershell
npm.cmd run web:token
```

终端会打印本机访问地址 `http://127.0.0.1:<端口>` 与一个 **5 分钟有效的一次性登录码**。用浏览器打开该地址并输入登录码，即可查看实时状态、浏览主从往来对话、一键复制原生恢复命令或导出 `.jsonl` / `.md` 日志。

在仓库目录外，可用绝对路径调用 Linux 的 `web-token.sh` 或 Windows 的 `web-token.cmd`，确保 `PATH` 中可找到 Node。若 Hub 使用自定义运行目录，取码时传入相同的 `--runtime <绝对路径>`。

---

## 测试验证与目录结构

在 Linux 的常规用户会话中执行以下命令，确保 systemd 用户总线可用。

```sh
npm run test:phase1
npm run test:edge -- dist/test/web.test.js
npm run smoke:p2
npm run smoke:p1 -- --discover agy
npm run smoke:p1 -- --full
```

完整冒烟会向原生助手发送简短提示词并调用真实模型。确定性测试与 Web 冒烟使用合成数据。在 Windows 的 PowerShell 中执行对应命令。

```powershell
npm.cmd run test:phase1                          # 核心确定性边界测试（零模型费用）
npm.cmd run test:edge -- dist/test/web.test.js   # Web 安全防护与 30 天日志清理测试
npm.cmd run smoke:p2                             # Web 只读面板端到端 HTTP 冒烟
npm.cmd run smoke:p1 -- --full                   # Codex、AGY 与 DSH 真实环境冒烟
```

- `src/daemon/` — 中枢守护进程、Mode 1 生命周期、SQLite 持久化、会话租约、任务与审批状态机
- `src/mcp-shim/` — 薄 MCP stdio 转发入口与 7 个冻结工具定义
- `src/adapters/` — `CodexAdapter`、`AgyAcpAdapter`、`DshAcpAdapter` 三端适配器
- `src/platform/` — Linux Unix socket、cgroup 与 systemd 启动，以及 Windows 命名管道、选主与 Job Object 监管
- `src/web/` — 独立鉴权纯只读 Web 观察面板
- `agent.md` — 面向 AI Agent 的精简操作手册
- `docs/` — 本地架构设计报告与 Phase 1–2 实施/验收记录，由 Git 忽略
