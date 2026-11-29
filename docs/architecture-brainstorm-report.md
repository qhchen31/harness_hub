# MultiHarnessHub 架构头脑风暴与 Phase 0 实测报告

> **文档状态**：v2.1 实证闭环定稿（已完成 Phase 0 + Sol/Sonnet 交叉评审 + Phase 0.5 全部三项微探针实测，可直接作为 Phase 1 建仓依据）  
> **工作目录**：`E:\Project\MultiHarnessHub`（文档位于 `docs/`）  
> **实测日期**：2026-11-28（Windows 11，Node `v26.13.1` 原生内置 `node:sqlite`）

---

## 0. 已拍板的核心需求与架构共识

经多轮 `/grill-me` 对齐、本机 Phase 0 探针验证及 `sol` / `sonnet` 双模型对抗式交叉评审，所有关键决策已修订收敛如下：

| 维度 | 已拍板结论（v2.0 修订） | 明确不做（去冗余边界） |
| :--- | :--- | :--- |
| **核心拓扑** | **北向统一 MCP + 本机常驻 Hub Daemon + 南向 ACP / 原生常驻引擎**；任意 harness 动态充当主控，其余作为 worker | 放弃两两手写桥接的 $N(N-1)$ 网格 |
| **启动与选主** | **仅保留 Mode 1**：MCP 垫片通过 **OS 级独占监听（Windows 命名管道 / Unix 私有 UDS）** 原子选主按需拉起，基于心跳租约与 `RUNNING → DRAINING` 状态机安全空闲退出 | **砍掉**手动传参的 Mode 2；禁止依赖 `daemon.json` 先检查后创建的竞态选主 |
| **技术栈与存储** | **TypeScript / Node**（`@agentclientprotocol/sdk` + `codex app-server generate-ts` + Node 26 原生 `node:sqlite`，零 C++ 数据库扩展）；**Phase 1 直接引入 Win32 Job Object** 实现崩溃即内核秒清子进程树 | 不混合维护零散 Python 脚本；不手写原生 C++ SQLite addon |
| **南向对接** | `agy` 走原生 `agy acp`；`dsh` 走原生 `dsh --profile acp`（自动提取 Desktop `llm-pi-ai` 临时 `--patch`）；`codex` **直连官方 `codex app-server`**；未来预留 `claude code` 插件位 | Codex 不绕第三方包；Adapter 不向 Hub 核心泄漏底层协议术语 |
| **Session 语义** | **第 2 层**：原生发现/选中/恢复历史 session 并回写原生历史；Hub 内按 `(harness, store, canonicalNativeId)` 加独占租约，外部 GUI 通过恢复前快照/DSH `mtime` 检查防冲突（配 `force_resume` 开关）；模型/目录/权限粘性绑定在会话内 | 不做活跃 GUI 实时 UI 同步；不强制要求每次关闭桌面软件 |
| **延迟与并发** | 允许首次冷启动，常驻复用消除后续长延迟；支持并行单播/广播；Phase 1 先做单进程 `multiplex`，等微探针证实需要再引入池化 | 不追求毫秒级交互；不透传子 agent 内部思考与工具细节；Phase 1 暂缓 `steer`/`restart_adapter` |
| **权限与审批** | 默认并发只读（诚实标注 `readOnlyStrength`）；**仅主控对话单点审批**；统一异步快照返回契约 + TTL 防死锁；`config.json` 提供 `max_permission` 开关（**默认宽松允许按需切 `allow-all`**，可一键切为 `manual-approval` 硬封顶，并预留 MCP Elicitation） | **砍掉 Web 面板审批**；跨重连/新会话绝不继承已升级权限 |
| **轻量 Web 面板** | 纯只读独立端口 `http://127.0.0.1:<port>`：顶部极简状态栏、主从对话流、一键复制原生恢复信息、导出 Log；严格 `Host`/`Origin` 校验 + 禁 CORS + 一次性口令换 `HttpOnly` Cookie | 不做控制操作、不做审批、不做广播对照视图 |
| **部署与拓展** | **仅限本机**；预留 `claude code` 与 Linux/macOS 精简平台抽象（`platform/`） | 不考虑分布式/跨机器调度 |

---

## 1. 现状诊断：现有 4 套 MCP 桥接的痛点核实与隐藏问题

通过对你本机现有 4 套桥接源码（`~/.gemini/mcp-servers/codex-bridge`、`dsh-acp-bridge` 与 `~/.codex/mcp-servers/antigravity-bridge`、`dsh-sdk-bridge`）及运行日志的静态审计，并结合最小回显（`"Reply with exactly one word: PONG"`）实时基准测试，确认以下问题：

### 1.1 已识别痛点核实
1. **无法精确选中既有 session / 无法持久化（完全属实）**：
   - `codex-bridge`（`codex exec`）与 `antigravity-bridge`（`agy --print`）每次调用均为无状态一次性进程，既不能列举/恢复旧会话，也不返回会话 ID。
   - `dsh-acp-bridge` 仅在内存中用 `self._sessions[cwd]` 暂存会话；日志显示 8 天内宿主重启该 MCP 约 **65 次**，每次重启内存态即清空。
   - `dsh-sdk-bridge` 使用隔离目录 `harness-home/` 与随机 `uuid4`，导致 **DSH Desktop GUI 完全看不到这些会话**，且与 Antigravity 侧的 DSH 会话互不相通。
2. **10s 级延迟与缺乏实时性（现象真实，根因分三层）**：
   - **实测基准**：纯回显 `PONG` 时，`delegate_to_codex` 两次耗时 **16.5s / 10.9s**（历史日志甚至达 **32s / 22.8s**）；而常驻态的 `dsh-acp-bridge` 首次拉起约 **3.1s**，热态续聊仅 **~1.5s**（但日志中曾因两次串行拉取 `api.deepseek.com/models` 各超时 5000ms 而白耗 10s）。
   - **本质拆解**：Agent 复杂推理与工具执行耗时 10s–300s 属物理常态；真正的异常延迟来自 **每次冷启动 + 嵌套 MCP 风暴 + 同步阻塞黑盒等待 + 全局串行锁**。

### 1.2 新识别出的 6 项结构性缺陷
- **#3 嵌套 MCP 启动风暴（Codex 10s+ 延迟主因）**：`codex exec` 每次启动默认加载 `~/.codex/config.toml` 中全部 MCP（`node_repl` 非懒加载、`agent-mcp`、`pycharm` 乃至反向的 `antigravity-bridge` 与 `dsh`），每次委派都要把整套子 MCP 冷启一遍再销毁。
- **#4 $N(N-1)$ 拓扑分裂**：同一 `dsh` 在两个宿主中分别走了 ACP 与 `sdk-minimal` 两套不兼容协议，扩展新 harness 成本呈平方级增长。
- **#5 防递归仅靠 Prompt 软约束**：`antigravity-bridge` 甚至缺失该提示词，缺乏调用链深度硬拦截与子进程工具剥离。
- **#6 全局大锁与连坐崩溃**：`dsh-acp-bridge` 用单把 `self._lock` 串行化全部调用，且单次超时直接 `stop()` 杀掉整个常驻进程清空所有 cwd 会话。
- **#7 权限失衡**：`dsh-acp-bridge` 自动批准一切 `session/request_permission`，`antigravity-bridge` 无权限参数，违背默认只读原则。
- **#8 平台与路径隐患**：`agy --print=<prompt>` 受 Win32 32,767 UTF-16 命令行长度限制；漏传 `working_dir` 时子进程落盘到宿主安装目录（`AppData\Local\Programs\Antigravity`）。

---

## 2. 社区方案与协议生态参考

2025–2026 年多 Coding Harness 协同已形成清晰的分层架构共识，核心是**北向 MCP + 本机 Daemon Broker + 南向 ACP / 原生常驻引擎**：

| 协议 / 社区方案 | 定位与可借鉴设计 | 无法直接照搬的原因 |
| :--- | :--- | :--- |
| **MCP** | 所有主流 harness 唯一开箱即用的工具扩展入口，适合做**北向统一接入层** | 原生缺乏多轮会话托管、反向权限暂停、并行广播与常驻连接池语义 |
| **ACP（Agent Client Protocol）** | Zed & JetBrains 主导的“Coding Agent 界 LSP”，原生定义 `session/list`、`session/load` / `session/resume`、`configOptions`（模型/模式热切换）、`session/request_permission` | 适合做**南向统一驱动层**；`codex` 原生 `app-server` 功能更直接，无需强套社区包 |
| **A2A（Agent2Agent）** | 借鉴其 **Task 异步状态机**（`submitted / working / input_required / completed`） | 面向跨机远端微服务，本机编码场景过重 |
| **`mcp-agent-mail`** | 借鉴其持久化消息线程、SQLite 审计日志与**咨询式文件租约（File Leases）**防并行写冲突 | 假设多个 Agent 已在各自终端常驻轮询，无法主动按需拉起或恢复冷会话 |
| **`pal-mcp-server`（原 `zen-mcp-server`）** | 借鉴其多模型指定与多方意见汇总思路 | 偏一次性模型路由/CLI 包装，弱于原生 GUI 会话持久化与单点权限衰减 |
| **Daemon-Backed Broker 模式** | 单一本地常驻守护进程集中托管状态与子进程，多个主控通过薄 MCP 垫片接入 | 最契合本机星型架构，直接消除 $N(N-1)$ 网格与宿主反复重启丢状态问题 |

---

## 3. Phase 0 本机实测验证结果与可行性边界

我们在你本机执行了三轮只读探针（工具链检测、CLI/协议握手、DSH OpenRouter `--patch` 动态叠加实测），结果如下：

### 3.1 环境与三端协议实测总表

| 对象 | 实测版本 / 协议 | 初始化耗时 | 原生 GUI 会话互通 | 模型热切换与第三方模型 | 权限与沙箱能力位 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **Node 工具链** | `Node v26.13.1` | — | — | — | PowerShell 禁用了 `npm.ps1`，装包统一用 `npm.cmd`；MCP 入口直接调用 `node` |
| **`agy`** | `1.5.18`（原生 `agy acp`） | **`0.19s`** | **完全实测通过**：`session/list` 直接列出 Antigravity Desktop 2.0 历史对话（含当前会话），支持 `list / load / resume / close / additionalDirectories` | **完全实测通过**：`configOptions` 暴露 `model`（27 个组合：Neon / Carbon / Argon / Hydrogen / Orchestrator / 3.8-Flash / Claude Opus & Sonnet 5.5 / GPT-OSS）与 `thought_level`（`low/medium/high/xhigh`） | 原生支持 `mode`（`default / accept-edits / auto / plan`）、`--sandbox`、`--process-per-session` |
| **`dsh`** | 原生 `dsh --profile acp` | **`1.67s`** | **完全实测通过**：`session/list` 直接列出 DSH Desktop 历史会话（共享 `~/.dsh/sessions`）；支持 `list / resume / close`（注意为 `session/resume` 而非 `session/load`） | **实测打通 OpenRouter**：从 `profiles/desktop/cordis.patch.yml` 自动提取 `llm-pi-ai` 块作为临时 `--patch` 传入 ACP 后，立即解锁全部 5 组模型（`deepseek-official` 3、`deepseek-account` 2、`google` 23、`openai-codex` 9、**`openrouter` 8**）与 `reasoning_effort`（`off/low/high/max`），全程不碰 `.credentials.yaml` | 支持 `session/request_permission` 反向拦截，但**无原生只读 `mode` 选项**；默认只读需由 Hub 拦截权限请求强约束 |
| **`codex`** | WindowsApps **`0.171.0`**（旧桥用 `.plugin-appserver` `0.167.0`），直连 `codex app-server` | **`0.42s`**（屏蔽嵌套 MCP 后，原 `codex exec` 为 10.9–16.5s） | **完全实测通过**：`thread/list` 直接列出 Codex Desktop 历史线程（含 `name`、`preview`、`cwd`、`model`、`reasoningEffort` 与 `status.type: "notLoaded"`） | **完全实测通过**：`model/list` 返回 `gpt-6.2-sol`、`gpt-6.2-astra` 及全部 `supportedReasoningEfforts`（`low` 至 `ultra`）；`turn/start` 支持每轮覆盖 | 原生最强：`turn/start` 支持 `sandboxPolicy`（`read-only / workspace-write`）、`approvalPolicy`（`on-request`）、`turn/steer`（中途插话）与 `turn/interrupt` |
| **`claude code`（预留）** | `@agentclientprotocol/claude-agent-acp` 或 Agent SDK | 预留 | 原生 `~/.claude/projects/` + `--resume <id>` | `--model` 原生支持 | `--permission-mode plan/default` + `canUseTool` 回调 |

### 3.2 Phase 0 捕获到的 4 个必须处理的工程细节
1. **Antigravity Desktop 路径格式差异**：Antigravity GUI 创建的历史会话在 `session/list` 中返回 URI 编码路径（如 `/e%3A/University`、`/c%3A/Users/qhche/Downloads`），而 CLI/ACP 返回常规 Windows 路径（`C:\Users\...`），Hub 必须做统一路径归一化。
2. **Codex 双二进制版本差异**：应优先定位新版 WindowsApps `codex.exe`（`0.171.0`，与 Desktop 会话版本一致），并以 `~/.codex/plugins/.plugin-appserver/codex.exe` 作为回退；启动时通过 `-c mcp_servers.<name>.enabled=false` 屏蔽嵌套 MCP。
3. **DSH `session/list` 元信息精简**：DSH ACP `session/list` 仅返回 `{ sessionId, cwd }`，无 `title` / `updatedAt`；Hub 可按需结合本地 alias 或读取会话索引补全显示标题。
4. **单写者约束与权限边界**：MCP 协议不会自动告知 Server 主控当前 session 的精确权限范围，因此权限衰减必须通过“会话级默认只读 + 显式提权（上限不越主控）+ 主控单点审批”闭环；同时在恢复 GUI 历史会话前检查占用状态（如 Codex `status.type`），避免与打开中的 Desktop 窗口并发写同一 session。

---

## 4. 目标架构设计：MultiHarnessHub（TypeScript / Node）

### 4.1 总体星型架构图

```mermaid
flowchart TD
    subgraph North["北向：任意主控 Harness（动态主从）"]
        AgyM["Antigravity (MCP Client)"]
        CodexM["Codex (MCP Client)"]
        DshM["DSH (MCP Client)"]
        ClaudeM["Claude Code (预留)"]
    end

    subgraph ShimLayer["薄接入层：统一 MCP stdio 垫片 (node mcp-shim.js)"]
        Shim["OS 互斥选主 + Named Pipe/UDS 控制面 (Mode 1)"]
    end

    subgraph Hub["本机常驻核心：MultiHarnessHub Daemon (控制面与读面物理隔离)"]
        Router["权威深度/凭证守卫 & 幂等路由 (request_id)"]
        SessMgr["规范化原生会话租约 & Sticky Policy (node:sqlite)"]
        Sched["异步并行调度器 (单播 / 广播 / 取消)"]
        Appr["单点 HITL 审批状态机 (TTL + 断连自动撤销)"]
        LogStore["主从对话记录库 (仅存 Prompt/Reply 与元信息)"]
        Pool["Adapter 运行时池 + Win32 Job Object 监管树"]
        WebUI["独立只读 Web 面板 (127.0.0.1 + Host/Origin/Cookie)"]
    end

    subgraph South["南向：可插拔 HarnessAdapter 层"]
        AgyAd["AgyAcpAdapter (基于 GenericAcpAdapter -> agy acp)"]
        DshAd["DshAcpAdapter (基于 GenericAcpAdapter -> dsh --profile acp --patch)"]
        CodexAd["CodexAppServerAdapter (直连 codex app-server JSON-RPC)"]
        ClaudeAd["ClaudeAcpAdapter (预留)"]
    end

    subgraph Native["各 Harness 原生持久化存储（GUI 直接可见/可接管）"]
        AgyFS["~/.gemini/antigravity/conversations"]
        DshFS["~/.dsh/sessions"]
        CodexFS["~/.codex/sessions"]
    end

    AgyM --> Shim
    CodexM --> Shim
    DshM --> Shim
    ClaudeM -.-> Shim

    Shim --> Router
    Router --> SessMgr
    Router --> Sched
    Router --> Appr
    Sched --> LogStore
    Sched --> Pool
    LogStore --> WebUI
    Pool --> WebUI

    Pool --> AgyAd --> AgyFS
    Pool --> DshAd --> DshFS
    Pool --> CodexAd --> CodexFS
    Pool -.-> ClaudeAd
```

### 4.2 唯一启动模式（Mode 1）：OS 级互斥选主与原子空闲退出

为彻底消灭“双主控同时启动产生双 Daemon”、“僵尸 `daemon.json`”与“断开瞬间新连接竞态”（Sol/Sonnet P0-1）：
1. **OS 级独占锁选主**：固定实例作用域为“当前用户 + 规范化运行目录”。Daemon 启动时首先抢占 **OS 级独占监听/互斥锁**（Windows 下使用用户 ACL 限定的命名 Mutex + 命名管道 `\\.\pipe\mhh-<user>-<dirHash>`，Unix 下使用 `0700` 私有目录锁 + UDS）。抢锁失败的候选直接退出，由对应 `mcp-shim` 轮询等待胜者就绪后重连。
2. **`daemon.json` 仅作发现指针**：仅持锁者在就绪后通过同目录原子替换（write temp + rename）写入 `{ instance_id, generation, endpoint, pid }`；鉴权握手强制核对 `generation`，严禁按旧 PID 误杀进程或删除他人锁文件。
3. **心跳租约 + `RUNNING → DRAINING` 原子裁决**：废弃容易泄漏的显式连接计数，改以**存活控制通道 + 10s 心跳租约**判定活跃主控（Web 只读面板与 SSE 不计入主控租约）。当且仅当 **0 活跃 shim 租约 + 0 排队/运行/待审批任务** 时启动空闲计时；计时到期由同一同步边界原子切入 `DRAINING`，此后新到达的 shim 收到 `DRAINING` 信号后等待下一代重连；Daemon 完成全部子进程树回收后才交还 OS 独占锁。

### 4.3 北向统一 MCP 工具集（严格固定 7 个入口，零每轮权限 Token 浪费）

采纳评审对契约歧义与重复派单的修复建议，**严格冻结 7 个正交入口**，`working_dir`、`model`、`permission` 粘性绑定在会话内，常规续聊只需 `session_ids` + `prompt`：

1. `hub_list_harnesses(include_models_for?)`：默认返回轻量摘要（在线状态、能力位、`readOnlyStrength: "enforced"|"best-effort"|"none"`），按需指定 `include_models_for` 拉取详细模型列表，避免冷启动撑爆上下文。
2. `hub_list_sessions(harness, working_dir?, limit?)`：返回原生历史会话，同时区分 `hub_session_id` 与 `native_session_id`、绑定模型/权限及占用状态。
3. `hub_open_session(harness, working_dir, session_id?, alias?, model?, effort?, permission?, allow_same_harness_new?, force_resume?, request_id?)`：**唯一创建/恢复入口**；一次性绑定目录、模型与初始权限（默认 `read-only`）；返回能力摘要；`request_id` 保证重试幂等。
4. `hub_send(session_ids[], prompt, mode="sync"|"async", timeout_sec?, max_chars?, request_id?)`：统一支持单播（单元素数组）与并行广播；**废弃临时对象形态**；带 `request_id` 防超时重试重复写入原生历史；支持 `max_chars` 截断（返回 `truncated: true` + `task_id` 供分段取回）；`sync` 遇 `pending_approval` 或等待预算耗尽**立即返回当前快照**，绝不死等。
5. `hub_wait(task_ids[], timeout_sec?, max_chars?)`：Phase 1 聚焦 `all` 语义（`any` 延后）；**遇任一待审批项立即返回全部目标快照**；`timeout_sec=0` 等价于只读状态查询；已完成任务支持按 `task_id` 幂等重取输出。
6. `hub_policy_and_approve(action="set_policy"|"approve", ...)`：采用互斥 schema 固定为单一入口——`set_policy` 在 `config.json` 策略上限内一次性调整权限/模型；`approve` 对挂起的 `approval_id` 提交 `allow_once | allow_session | deny`。
7. `hub_control(target_id, action="cancel"|"close")`：Phase 1 聚焦确定性高的 `cancel`（取消任务）与 `close`（优雅关闭并释放原生会话占用）；`steer` 与 `restart_adapter` 延后至 Phase 2+。

> **统一结构化错误契约**：所有失败/拦截均返回 `{ error: { code, message, retryable, next_action } }`（如 `SESSION_BUSY`、`USE_NATIVE_SUBAGENT`、`APPROVAL_EXPIRED`、`POLICY_UNENFORCEABLE`、`WORKER_LOST`、`OUTCOME_UNKNOWN`），杜绝 LLM 盲目重发。

---

## 5. 关键工程机制与模块设计

### 5.1 单点审批状态机、防死锁契约与可配置权限上限
- **统一任务与审批状态机**：`queued → running ↔ pending_approval → cancelling → terminal`（允许正常完成直接入终态）。
  - **双独立截止时间**：每个挂起审批绑定 **审批 TTL（默认 10 分钟）**，每个任务绑定 **总期限**。
  - **零死锁返回契约**：无论 `sync` 还是 `wait`，一旦触发 `pending_approval` 即刻返回 `{ status: "pending_approval", task_id, approval_id, expires_at, action_summary, next_action: "请确认后调用 hub_policy_and_approve(approve) 并 hub_wait(task_id)，切勿重发 prompt" }`。
  - **原子回收**：审批、拒绝、TTL 到期或主控 shim 断连均为一次性原子决议；过期/断连自动向南向结算为 `deny` + 取消 turn + 释放会话锁。
- **三档会话权限与 `config.json` 策略天花板**（已结合 Phase 0.5 实测修订）：
  1. `read-only`（默认）：并发只读安全档，适配器如实上报 `readOnlyStrength`：
     - **Codex**：`enforced`（原生 `sandboxPolicy: read-only`）；
     - **DSH**：**实测升级为 `enforced`（双槽位隔离）**——Phase 0.5 证实默认 `workspace-write` 下 `write` 不触发 `session/request_permission`，但通过 **`DSH_PERMISSION_MODE=read-only`** 启动专用只读 DSH 进程槽，可由 `@deepseek-ai/dsh-fs-sandbox` 原生硬拦截写文件（`BYPASS: False`）；仅当会话提权至可写态时，按需切换/懒拉起 `DSH_PERMISSION_MODE=workspace-write` 槽位（并在 `--patch` 中配置 `@deepseek-ai/dsh-user-approval` 要求写操作审批）；
     - **AGY**：`best-effort` / `enforced`（配合 `--sandbox`、`mode: plan` 与 `session/request_permission` 默认拒绝拦截）。
  2. `manual-approval`：敏感写入/命令挂起并唯一回传主控对话审批。
  3. `allow-all`：会话内后续操作免逐条打断。
  - **`max_permission` 可配置开关**：`config.json` 默认采用宽松配置（允许主控按需切换至 `allow-all`），同时支持一键改为 `max_permission: "manual-approval"` 切入硬封顶模式；**所有升级授权仅活在当前会话生命周期内，跨重连或新建会话默认归零为 `read-only`**；同时预留 **MCP Elicitation** 宿主级强人工确认升级接口。

### 5.2 嵌套 MCP 阻断与 OS 内核级权威防递归（Phase 0.5 实测修订）
- **Phase 0.5 关键实测结论**：`agy acp` 即使传入 `mcpServers: []` 且启用 `--include-default-customizations=false`，**仍会加载全局 `~/.gemini/config/mcp_config.json`**。因此不能依赖“禁止 AGY 读取全局 MCP 配置”作为防递归前提。
- **双保险 OS 级防递归方案（零副作用，不破坏 AGY 登录态与原生历史）**：
  1. **内核级 Job 归属判定（不可伪造）**：Hub 拉起的所有子进程（`agy acp` / `dsh` / `codex`）全部关在 Hub 持有的 Win32 Job Object 中。当任意 `mcp-shim` 连入 Hub 命名管道时，Hub 通过 `GetNamedPipeClientProcessId` + `IsProcessInJob` 检查来访 PID 是否属于任意子 Worker Job——**只要属于子 Job 即物理判定为嵌套子代理**，直接拒绝控制权并令该嵌套 `mcp-shim` 返回空工具表 `tools: []`（~10ms 快速空转，绝不递归，且零启动风暴）。
  2. **凭证隔离 + 快速路径**：Hub 子进程绝不获得北向控制凭证；同时注入防递归子进程标记使嵌套 `mcp-shim` 可秒级短路为空工具表（内核 Job 判定兜底防伪造）。
- **各子进程最小化启动配置**：
  - `codex app-server`：自动读取 `~/.codex/config.toml` 的 `[mcp_servers.*]`，启动时通过 `-c mcp_servers.<name>.enabled=false` 屏蔽桥接及非必要重型 MCP。
  - `dsh --profile acp`：仅加载纯净 `acp` profile + 自动提取 `llm-pi-ai` 临时 `--patch`（绝不混入 Desktop UI 插件或 `agent-mcp`）。
  - `agy acp`：启动时带 `--sandbox --process-per-session`，由上述 Job 归属判定 + 空工具表短路机制彻底消除递归风险。

### 5.3 Windows 进程树内核级托管（Phase 1）与原生会话占用保护
- **Win32 Job Object（Phase 1 一步到位，用户已确认决策）**：
  - 保持 Node/TS 为核心，通过窄接口 Node FFI（如 `koffi`）或随发行附带的极小 Windows 进程监管器调用 Win32 `STARTUPINFOEX`（`PROC_THREAD_ATTRIBUTE_JOB_LIST`）在进程创建瞬间绑定独立 Job Object（每个 worker 故障域配置 `KILL_ON_JOB_CLOSE`、禁 breakaway、禁句柄继承）。
  - Daemon 崩溃或被强杀时，由 Windows 内核即时秒清整棵子进程树（含 Electron 版 DSH 及其派生孙进程），消除孤儿残留；Mode 1 启动路径明确验证 detached daemon 不随首个 shim 退出而被父级 Job 误杀。
  - 优雅关闭顺序：协议取消 → 限时 drain → 终止所属 Job → 确认退出 → 释放会话锁（`taskkill /T /F` 仅作应急兜底）。
- **规范化原生会话独占租约与外部 GUI 保护（用户已确认决策）**：
  - Hub 内部统一以 `(harness, nativeStoreIdentity, canonicalNativeId)` 为唯一租约键（alias 先解析到此键），彻底杜绝 Hub 内部多主控对同一原生历史并发写。
  - 恢复外部 GUI 历史前做快照检查（Codex `status.type === "notLoaded"`、AGY `runState === "RUN_STATE_IDLE"`、DSH 检查会话文件近期修改时间 `mtime` 启发式）；检测到活跃则拦截并提示（提供显式 `force_resume` 逃生阀），不强制关闭整个桌面软件。Hub 仅走官方 API/协议，**严禁直写 Codex SQLite**。
  - 并发写路径冲突：Phase 1 对同一规范化 `working_dir`（及祖先/后代目录重叠）存在多个可写会话时返回显式警告字段。

### 5.4 纯只读轻量 Web 面板规格与安全边界（`http://127.0.0.1:<port>`）
零前端构建重框架（单 HTML + 原生 JS/CSS + 轮询或有限缓冲 SSE），**严格收敛为 4 个纯只读功能**：
1. **顶部极简状态栏**：展示 `{agy, codex, dsh}` 在线/空闲/忙碌状态、各活跃会话当前绑定模型与权限级别。
2. **主从对话流视图**：按时间/会话展示主控与子 harness 的往来 Prompt 与 Reply，标注 Harness 名、模型/Agent 名、会话 ID、耗时与状态（纯文本渲染防 XSS）。
3. **一键复制原生恢复信息**：每条会话旁提供结构化 `native_id`、`cwd` 及已核验 CLI 恢复命令的一键复制（命令模板收口在各 Adapter 内）。
4. **对话转存导出 Log**：支持导出原始 `.jsonl` 与可读 `.md`（文件名不含敏感路径，设单次导出上限与 30 天默认保留期）。

> **浏览器读面与控制面安全隔离（修复 Sol/Sonnet P0-6）**：
> - Web 服务运行在独立只读监听端口，**只读 Cookie 绝对无法访问控制面**；
> - 强制精确匹配字面 `Host`（仅 `127.0.0.1:<port>` / `localhost:<port>`）防 DNS Rebinding；校验 `Origin` 与 Fetch Metadata；**禁止一切 CORS 头**；
> - Daemon 启动时打印一次性短期口令，仅经同源 `POST` 换取 `HttpOnly; SameSite=Strict` 只读 Cookie（口令绝不进 URL 查询串、日志或导出文件）；响应头强制 `CSP`、`frame-ancestors 'none'`、`Cache-Control: no-store`。

### 5.5 `HarnessAdapter` 意图层、路径校验与目录规划（`E:\Project\MultiHarnessHub`）
- **`HarnessAdapter` 去协议泄漏**：核心总线只面向归一化意图接口（`discover / open / applyConfig / startTurn / streamEvents / cancel / close`）与能力表（`readOnlyStrength`、`resumeMode`、`occupancyTrust`、`cancelGuarantee`），明确区分历史回放与新轮输出；DSH 的 JSON 字符串模型 ID、Codex `generate-ts` 类型、ACP 协议帧全收口在 Adapter 内部。
- **严格路径边界校验**：`working_dir` 统一执行 `path.win32.resolve → realpath`（拒绝相对路径、未授权 UNC、设备路径及逃出 `allowed_roots` 的符号链接/junction）；AGY Desktop 的 URI 编码路径（`/e%3A/...`）仅解码一次用于内部比较，**保留原始 `cwd` 供原生 `resume` 原样传回**。
- **项目目录与运行时目录**：
  - 项目源码与文档：`E:\Project\MultiHarnessHub`（`docs/` 存放架构与评审文档，`src/daemon/`、`src/mcp-shim/`、`src/adapters/`、`src/platform/`、`src/web/`）
  - 本机运行时状态：`~/.multi-harness-hub/`（仅当前用户 ACL，含 `config.json`、`daemon.json`、基于 Node 26 原生 `node:sqlite` 的 `hub.db` 与默认导出目录）

---

## 6. Phase 0.5 实测闭环与后续实施路线

### 6.1 Phase 0.5 定向微探针实测结果（2026-11-28 全部执行完毕）

| 探针项 | 实测现象与关键数据 | 架构决策闭环 |
| :--- | :--- | :--- |
| **探针 A · DSH 并发与权限覆盖** | 1. **并发**：单进程内双会话同起于 `7.97s`，`s2` 先于 `s1` 在 `9.16s` 完成（总耗时 `1.54s`），不同 `reasoning_effort` 互不串扰；<br>2. **权限**：默认 `workspace-write` 下 `write` 不触发 `session/request_permission`（`PERM_COUNT=0`）直接落盘；改设 **`DSH_PERMISSION_MODE=read-only`** 后，写文件与 shell 创建全部被原生沙箱硬阻断（`BYPASS=False`，`FILES_AFTER=['hello.txt']`）。另观测到本机 DSH `pwsh` 沙箱返回 `0xC0000142`（DLL 初始化失败），内置 `read/write` 正常。 | **砍掉 DSH `worker-pool` 并发池**，保留单进程 `multiplex`；改用 **只读槽（`DSH_PERMISSION_MODE=read-only`）+ 可写懒启动槽（`workspace-write` + `user-approval`）** 双权限槽位实现真 `enforced` 只读。 |
| **探针 B · AGY 嵌套 MCP 隔离** | `agy acp` 在 `--sandbox` 与 `--include-default-customizations=false` + `mcpServers: []` 下，**仍会加载全局 `~/.gemini/config/mcp_config.json`**（暴露 `codex`/`dsh` 等）；`session/list`（37 条桌面历史）与 27 个模型均正常。 | 放弃用 CLI 开关屏蔽全局 MCP 的脆弱思路；改由 **Hub 命名管道连接侧的 Win32 Job Object 归属判定（`IsProcessInJob`）+ 嵌套 `mcp-shim` 空工具表（`tools: []`）短路** 彻底物理阻断递归，完全不破坏 AGY 原生历史与鉴权。 |
| **探针 C · Windows 选主与 Job Object** | 1. **选主**：Node 26 并发监听 `\\.\pipe\mhh-...`，胜者 `listening`，败者原子报错 `EADDRINUSE`；<br>2. **存活**：`detached: true` + `unref()` 在首 shim 退出后仍存活并正常响应命名管道；<br>3. **清树**：Win32 Job Object（`KILL_ON_JOB_CLOSE`）在 Windows 11 嵌套 Job 环境下直接生效，`CloseHandle` 后父进程与 Node 孙进程双双瞬时终止（`alive=False`）。 | 确认 **纯 Node 命名管道即可实现零 FFI 原子选主**；Phase 1 直接落地 Win32 Job Object 内核级进程树监管（同时兼作探针 B 的防递归归属依据）。 |

### 6.2 实施路线（Phase 1 → Phase 3）

1. **Phase 1（核心 MVP，可立即启动）**：落地 Mode 1 命名管道选主守护进程、Win32 Job Object 进程树监管与嵌套拦截、7 个北向 MCP 入口、`node:sqlite` 持久化、统一审批/防死锁状态机（含 TTL 与断连撤销）、`GenericAcpAdapter`（`agy acp` + `dsh --profile acp --patch` 双权限槽）与 `CodexAppServerAdapter`（直连 `codex app-server`）。
2. **Phase 2（只读 Web 面板与观测体验）**：落地带 `Host/Origin/Cookie` 防护的 4 项纯只读 Web 面板、日志导出与保留期清理；按需补充 `steer` 等进阶控制。
3. **Phase 3（加固与拓展）**：补齐祖先/后代目录写冲突精细保护、Linux/macOS 平台适配测试（`platform/` 3 个核心原语），以及预留的 Claude Code Adapter 接入。

---

## 7. 补充定稿：单 Harness 多 Session 与同构自委派策略

### 7.1 场景 1：异构单 Harness 多并发会话（例：`codex` 并行拉起 2 个 `dsh` 子会话）
- **完全支持（一等能力）**：Hub 按规范化原生会话键 `(harness, store, canonicalNativeId)` 加细粒度锁，支持对同一南向 harness 同时打开多个不同会话（各自绑定不同模型或目录）并通过 `hub_send(session_ids[], ...)` 并行派发。
- **Phase 1 并发策略（已由 Phase 0.5 实测确认）**：Phase 0.5 探针 A 已证实 `dsh --profile acp` 单进程内支持真并行多路复用，因此 **三端全部采用单进程 `multiplex`**（`codex app-server` 原生多 thread，`agy acp` 原生 `--process-per-session`，`dsh` 按只读/可写两个权限槽各单进程多路复用），**彻底移除 Phase 1 的 `worker-pool` 复杂度**。

### 7.2 场景 2：同构自委派（例：`codex sessionA` 同时调度 `dsh` 与 `codex sessionB`）
按已对齐原则落实为 **3 条硬规则**：
1. **严格禁止自指与活跃会话冲突**：若目标会话为当前调用方或处于活跃状态（Codex `status.type !== "notLoaded"`、AGY `runState !== "RUN_STATE_IDLE"`、DSH `mtime` 近期活跃或正被 Hub 租约占用），路由层直接拒绝（提供显式 `force_resume` 逃生阀）；Hub 拉起的子引擎无北向控制凭证且受 `max_depth = 1` 硬限制，绝不产生递归。
2. **空白同构子任务默认交回原生 Subagent**：当 `target.harness === caller_harness` 且未指定已有 `session_id` 时，默认返回 `USE_NATIVE_SUBAGENT` 引导改用原生子代理；仅在 `hub_open_session` 显式携带 `allow_same_harness_new: true` 时放行（其余守卫照常生效）。
3. **原生放行“既有非主控历史会话”的同构委派**：指定空闲的历史 `session_id` 时正常恢复并转发对话，同时纳入统一只读 Web 面板与日志归档。
