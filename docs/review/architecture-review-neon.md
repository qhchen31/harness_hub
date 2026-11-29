# MultiHarnessHub 架构交叉评审报告（Adversarial Review）

> **评审对象**：`architecture-brainstorm-report.md`、`phase0-evidence.md`  
> **评审结论**：**需先修订设计稿再开工**（存在 4 项 P0 级架构/安全缺口）

---

## 1. P0 阻塞级问题

### P0-1：Mode 1 并发拉起竞态与 `daemon.json` 僵尸锁死
- **问题现象与触发场景**：
  1. 两个主控毫秒级同时启动 `mcp-shim`，均发现无健康实例，各自 `spawn` 一个 `daemon.js`；后者覆盖 `daemon.json`，前者沦为孤儿进程，双 Daemon 共写原生会话目录破坏单实例基石。
  2. Daemon 异常崩溃遗留僵尸 `daemon.json`，Windows 下 PID 复用极快，仅凭 PID 存活检测会误判。
  3. 空闲退出临界点（TOCTOU）：Daemon 正在关闭时新 shim 探活刚过，随即发请求撞上连接中断。
- **具体可落地的修改建议**：
  1. 控制面（`shim <-> daemon`）改用 OS 级独占命名管道（Windows `\\.\pipe\multi-harness-hub-<userHash>`，Unix `chmod 0600` 的 `daemon.sock`），由内核保证单实例绑定互斥，彻底消除双拉起竞态。
  2. 若保留 `daemon.json`，须包含随机 `instance_id` 并通过临时文件 `renameSync` 原子写入；Daemon 进入 `draining` 状态前先摘除监听，shim 遇连失败自动退避重试 `connect-or-spawn`（最多 3 次）。

### P0-2：审批挂起导致的子进程僵死与 `sync` 模式死锁
- **问题现象与触发场景**：
  1. 子 harness 触发 `session/request_permission` / `requestApproval` 挂起后，若主控用户关闭对话、LLM 超时放弃或切换会话，回调永不返回，导致 `session_id` 锁永久占死且 Daemon 永不空闲退出。
  2. `hub_send(mode="sync")` 遇审批挂起时未定义早退契约，持续阻塞会触发 MCP 工具超时，主控根本拿不到 `approval_id`，引发死锁与重复重试。
- **具体可落地的修改建议**：
  1. 审批项必须绑定 **TTL 超时（默认 180s）** 与 **`caller_shim_id` 断连监听**：任一条件触发即自动向子 harness 回复 `deny` 并执行 `session/cancel` / `turn/interrupt`，释放会话锁，任务标记 `approval_expired`。
  2. 明确 `sync` 早退契约：`hub_send(mode="sync")` 遇审批挂起时**立即返回** `{ status: "pending_approval", task_id, approval_id, summary, expires_in_sec }`；`hub_approve` 增加 `wait_for_completion`（默认 `true`）或明确引导调 `hub_wait`。

### P0-3：DSH 只读权限漏网与 `agy acp` 嵌套 MCP 阻断未闭环
- **问题现象与触发场景**：
  1. DSH 无原生只读 `mode`，ACP 是否触发 `session/request_permission` 取决于其内置工具实现；若存在免审批写工具，或靠黑名单解析命令字符串（如 `python -c` 写文件），`read-only` 会被静默绕过。
  2. `agy acp` 默认 `--include-default-customizations=true`，仅传 `mcpServers: []` 未必阻止其加载全局 `mcp_config.json`，可能再次触发嵌套 MCP 风暴；若子进程清理环境变量，仅靠 `MULTI_HARNESS_HUB_DEPTH` 防递归会失效。
- **具体可落地的修改建议**：
  1. DSH `read-only` 下对 `session/request_permission` 采用**默认全拒绝**策略（仅放行明确声明的只读工具）；开干前先探针核查 DSH 免审批工具清单，若有写能力需通过 `--patch` 禁用或在文档降级标注为“弱只读”。
  2. 防递归做双保险：`agy acp` 实测确认是否用 `--include-default-customizations=false` 屏蔽全局 MCP；同时在 `mcp-shim` 入口检测 `MULTI_HARNESS_HUB_DEPTH >= max_depth` 时直接暴露空工具集 `[]` 且不连 Hub，并在 Daemon 维护子进程树 PID 集做兜底拦截。

### P0-4：本地控制面/Web 面板安全缺口与跨格式路径越界
- **问题现象与触发场景**：
  1. 若 Web 面板监听 `127.0.0.1` 且免鉴权、未校验 `Host`/`Origin`，恶意网页可通过 **DNS Rebinding** 窃取全部主从对话流与导出日志；若把 Bearer Token 放进 URL query，会泄露到历史记录与 Referer。
  2. AGY Desktop 返回 `/e%3A/Workspace`，CLI 返回 `E:\Workspace`；未在入口做规范化解析，会导致写冲突检测漏判、目录比对失败及 symlink 路径穿越。
- **具体可落地的修改建议**：
  1. **控制面与展示面物理隔离**：控制面走本机 Named Pipe / UDS（脱离浏览器攻击面）；Web 面板仅监听 `127.0.0.1`，强制校验 `Host` 严格等于 `127.0.0.1:<port>` 或 `localhost:<port>`，禁用跨站 CORS，并用一次性 bootstrap token 换取 `HttpOnly; SameSite=Strict` Cookie。
  2. 在 `src/platform/path.ts` 强制执行规范化管道：`decodeURIComponent` -> 盘符统一 -> `path.resolve` -> `fs.realpathSync.native` 解析 symlink -> 去尾部斜杠；所有冲突检测与历史过滤均基于规范路径。

---

## 2. P1 重要改进项

### P1-1：Windows 无原生 addon 下的进程树强杀与孤儿清理
- **问题现象与触发场景**：设计稿提及 Windows Job Object，但纯 Node 无 C++ addon 无法直接调用 Win32 Job Object API。`dsh`（Electron-as-Node）和 `agy --process-per-session` 会派生孙进程，普通 `child.kill()` 仅杀顶层进程，易残留孤儿进程并长期锁死文件句柄。
- **具体可落地的修改建议**：放弃纯 Node 手写 Job Object，Windows 采用分级清理：先发协议关闭/关 stdin 等 3s，超时调系统内置 `taskkill /PID <pid> /T /F` 杀整棵进程树；同时持久化子进程 PID 与启动时间，Daemon 重启时校验进程名并回收上次遗留孤儿。
### P1-2：Codex Desktop 与 `codex app-server` 共写锁与活跃态盲区
- **问题现象与触发场景**：`thread/list` 的 `status.type: "notLoaded"` 仅反映当前 `app-server` 进程内的加载态，未必实时反映独立进程 Codex Desktop 是否正在打开并写入该线程；Windows 文件锁语义下跨进程并发写 `~/.codex` SQLite 易触发 `SQLITE_BUSY` 或状态覆盖。
- **具体可落地的修改建议**：叠加双重防碰撞守卫：(1) 恢复历史会话前检查对应原生会话文件 `mtime`，若近 30s 内有外部写入则拒绝或强提示；(2) 捕获 `app-server` 锁错误并映射为明确业务错误 `SESSION_LOCKED_BY_GUI`，禁止盲目重试覆盖。

### P1-3：同构自委派中 `caller_session_id` 缺失导致的自指漏判
- **问题现象与触发场景**：7.2 节硬规则 1 依赖 `target.session_id === caller_session_id` 防 `A -> A` 自指，但标准 MCP stdio 不会透传主控当前 `session_id`（`--caller` 只能识别 harness 类型）。若外部活跃态不可见，同构恢复历史会话可能误指自身。
- **具体可落地的修改建议**：在设计中明确 `caller_session_id` 默认不可知；防自指改以“活跃态检查 + 原生会话文件近 30s 写入冷窗检查 + Hub 内部活动表”为主防线，命中热写入窗口即拒绝恢复。
### P1-4：北向 MCP 契约多态歧义与临时 target 碎片化
- **问题现象与触发场景**：(1) `hub_policy_and_approve` 若合并为多态工具，LLM 极易混淆 `session_id` 与 `approval_id`；(2) `hub_send` 允许临时 `{harness, working_dir}`，与 `hub_open_session` 重叠，LLM 易误用导致反复创建无状态碎片会话；(3) 缺少统一结构化错误码与非阻塞状态查询约定。
- **具体可落地的修改建议**：明确拆分为独立的 `hub_set_session_policy` 与 `hub_approve`；`hub_send` 仅接受已打开的 `session_id`/`alias`；约定 `hub_wait(timeout_sec=0)` 为非阻塞轮询；所有错误统一返回 `{ error_code, message, next_action_hint }`。

### P1-5：`HarnessAdapter` 抽象向北向泄漏底层协议差异
- **问题现象与触发场景**：`effort` 在三端命名与枚举各异（`thought_level` / `reasoning_effort` / `supportedReasoningEfforts`），未来 Claude Code 可能无此维度；`turn/steer` 仅 Codex 支持；ACP 的 `session/load` 与 `session/resume` 在 AGY 与 DSH 间亦不统一，易导致上层充斥 `if (harness === ...)` 分支。
- **具体可落地的修改建议**：在 `HarnessAdapter` 引入标准 `Capabilities` 清单（`supportsSteer`、`supportsNativeReadOnly`、`resumeMethod`、`effortOptions`），由 `hub_list_harnesses` 透出；Router 层按能力位前置拦截不支持的操作并返回 `UNSUPPORTED_CAPABILITY`。
---

## 3. P2 精简建议

### P2-1：Phase 1 延后 SQLite，改用原子 JSON + Append-Only JSONL
- **问题现象与触发场景**：Windows Node 引入 `better-sqlite3` 需原生 C++ 编译链，与无原生 addon 诉求冲突；Node 26 内置 `node:sqlite` 仍偏实验性。Phase 1 仅需保存少量会话元数据与主从对话流。
- **具体可落地的修改建议**：Phase 1 会话注册表用原子写 `sessions.json`，对话流按会话写 append-only `.jsonl`（天然复用 Web 导出功能）；若后续检索变重再在 Phase 3 升级 `node:sqlite`。

### P2-2：Phase 1 砍掉 `worker-pool`，默认只实现 `multiplex`
- **问题现象与触发场景**：在未实测确认 DSH 单进程并发串行成为真实瓶颈前，预先实现多 worker 进程池会显著放大进程清理、健康检查与 session 路由复杂度。
- **具体可落地的修改建议**：Phase 1 仅实现单进程 `multiplex`（配合 `agy --process-per-session`），保留配置位，等定向微探针证实 DSH 确有并发瓶颈后再按需补齐。

### P2-3：从北向 MCP 移除 `restart_adapter`
- **问题现象与触发场景**：LLM 难以准确判断底层 adapter 何时需重启，误调会连坐杀死该 harness 上所有并行会话。
- **具体可落地的修改建议**：从 `hub_control` 中移除 `restart_adapter`，改为 Daemon 内部基于心跳/崩溃事件自动单点自愈。
---

## 4. 进入 Phase 1 前最值得补做的 ≤3 个定向微探针

1. **`agy acp` 全局 MCP 隔离与防递归验证**（对应 `phase0-evidence.md` §3 #2）：验证 `mcpServers: []` 与 `--include-default-customizations=false` 下是否仍加载全局 `mcp_config.json`，以及是否影响内置模型与核心工具。直接决定 `agy` 防嵌套风暴与防递归方案。
2. **`dsh --profile acp` 权限拦截盲区与并发验证**（对应 §3 #1）：实测写文件、读文件、执行命令中哪些工具会/不会触发 `session/request_permission`，并同时发 2 个短 prompt 测是否串行排队。直接决定 DSH `read-only` 可信度及是否需引入 `worker-pool`。
3. **`codex app-server` 与 Codex Desktop 共写锁测试**（对应 §3 #3）：在 Codex Desktop 打开状态下，由 `app-server` 恢复另一条历史线程写入 1 个 turn，验证是否触发 `~/.codex` SQLite 锁冲突，以及 `status.type` 能否感知 Desktop 当前活跃线程。

---

## 5. 总体评审结论

**结论：需先修订设计稿再开工（条件性阻塞）。**  
整体星型架构（Mode 1 + 北向 MCP + 南向 ACP/`app-server`）方向正确且证据扎实，但在 **Mode 1 并发拉起锁与控制面隔离、审批挂起防死锁（TTL + `sync` 早退）、以及 DSH/AGY 权限与嵌套 MCP 物理阻断** 四项 P0 缺口上存在硬风险；补做上述 3 个微探针并修订设计稿后即可稳妥进入 Phase 1。
