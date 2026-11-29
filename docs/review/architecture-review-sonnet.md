# MultiHarnessHub 架构对抗式评审（sonnet）

> 基于 architecture-brainstorm-report.md 与 phase0-evidence.md；只读评审，未重跑探针。

## 1. P0 阻塞级问题

### P0-1 connect-or-spawn 竞态与僵尸 daemon.json
- **现象**：两个主控毫秒级同时启动，都读到无/失效的 daemon.json，各自 spawn daemon，出现双 Daemon、双 SQLite 写者、端口/token 互相覆盖；daemon 崩溃后 daemon.json 残留，shim 探活失败却不敢覆盖。
- **建议**：以“独占监听”为唯一锁：Daemon 先 bind 固定端口（如 127.0.0.1:47631）或 Windows 命名管道 `\\.\pipe\mhh-<user>`，bind 失败即退出（EADDRINUSE 即互斥，不依赖文件锁）；daemon.json 仅作提示，shim 以 /health 返回的 instanceId 为准；spawn 后轮询最多 3s，失败则重读。

### P0-2 审批挂起导致永久死锁
- **现象**：子 harness 在 request_permission/requestApproval 挂起，主控超时、被中断、换会话或 async 下从不 hub_wait，则子进程、会话锁永久占用，后续 turn 全部排队。
- **建议**：approval 带 TTL（默认 10 分钟）与归属 (caller_session, task_id)；到期、主控 shim 断开或 hub_wait 超时后自动 deny 并 cancel turn，释放会话锁。状态机：pending_approval → approved/denied/expired/orphaned。shim 断连时立即清理其名下 pending 项。
- **契约**：sync 模式遇到审批不得阻塞到超时，立即返回 `{status:"pending_approval", approval_id, summary, task_id, expires_at}`，并声明“任务仍在运行，勿重发 prompt，请 hub_approve 后 hub_wait(task_id)”，避免 LLM 重试造成重复 turn。

### P0-3 DSH read-only 无法被强约束
- **现象**：DSH 无 mode；拦截 request_permission 的前提是“所有写/执行都会触发该请求”，而证据第3节第1项未验证。若读类 shell、MCP 工具、网络请求不经审批，read-only 形同虚设。
- **建议**：验证前将 DSH read-only 标为 best-effort，并纵深防御：①临时 `--patch` 裁剪写类工具/shell；②session/request_permission 默认 deny、白名单放行（而非黑名单拒绝）；③list_harnesses 向主控显示强度（enforced / best-effort）；④验证前不对 DSH 开放 allow-all 默认。

### P0-4 嵌套 MCP 阻断不可靠 + 深度守卫可伪造
- **现象**：agy 的 `mcpServers: []` 只覆盖 ACP 注入，未必阻止读取全局 mcp_config.json；环境变量 DEPTH 对子进程内再启动的 shim 不保证传播，且 shim 自报 depth 可伪造。
- **建议**：深度守卫改为 Hub 侧权威：Hub 为每个子会话签发 child-token（绑定 session/depth），带该 token 的连接一律拒绝 hub_* 工具；主控 token 与子 token 分离。agy 另用隔离 `--app-data-dir` + 空 mcp_config 兜底。

### P0-5 本地 Daemon/Web 面板鉴权与路径越界
- **现象**：127.0.0.1 端口可被浏览器页面访问：DNS Rebinding 读取对话流（含 prompt、代码）；SSE/导出接口无 token 时任何本地进程可读；working_dir 的 `/e%3A/x`、`E:\x`、`e:/X`、符号链接/junction、`..` 形态不归一会绕过冲突检测与范围限制。
- **建议**：①校验 Host 头只允许 `127.0.0.1:<port>`/`localhost`，拒绝其他（防 rebinding）；校验 Origin；②Web 与 API 都要 token：首次由 daemon 打印带一次性 token 的 URL，换取 HttpOnly+SameSite=Strict cookie；token 存 daemon.json，文件 ACL 仅当前用户；③所有接口只读且无 CORS 头；④working_dir 统一：decodeURIComponent → path.win32.resolve → realpath → 盘符大写、小写比较键（Windows 大小写不敏感），并要求位于 config 的 allowed_roots 之内。

### P0-6 Windows 进程树清理方案缺失
- **现象**：daemon 被强杀/崩溃后，agy/dsh/codex 及其孙进程成为孤儿，继续占用会话与文件锁；纯 Node 无 Job Object。
- **建议**：①spawn 用 `windowsHide`，daemon 退出/崩溃清理走 `taskkill /PID <pid> /T /F`；②daemon 持久化 children.json（pid + 创建时间），启动时先扫描并按“pid+创建时间”匹配后清理上次孤儿（防 PID 复用误杀）；③让 PowerShell 辅助：Phase 1 可用一个极小的 `powershell` 包装创建 Job Object（KILL_ON_JOB_CLOSE）托管子进程，或接受 taskkill+孤儿扫描作为 Phase 1 方案；④优雅路径优先：session/close、cancel 后再强杀。

## 2. P1 重要改进项

### P1-1 引用计数空闲退出边界
- **现象**：最后一个 shim 断开瞬间新 shim 正好连入；或 async 任务运行/pending_approval 中被空闲计时回收；shim 被宿主强杀未发 FIN 导致计数泄漏。
- **建议**：不用显式计数，改以“存活连接 + 心跳(10s)”判定；idle 计时器仅在 连接数=0 且 无 running/pending 任务 时启动，新连接立即取消；退出前先从 daemon.json 摘除并释放监听端口，再 drain；shim 连不上时重走 connect-or-spawn。

### P1-2 codex app-server 与 Desktop 共享 ~/.codex
- **现象**：共写 SQLite 状态索引，Windows 文件锁可能触发 SQLITE_BUSY；`status.type` 仅为瞬时快照，检查后到 resume 之间存在 TOCTOU。
- **建议**：永远不直读/写 ~/.codex 的 SQLite，仅走 app-server；对 busy 做有限重试+退避并向主控返回明确错误码；活跃检查与 resume 放在同一会话锁内，并在 resume 后复核；写操作类 turn 前提示“Desktop 可能同时打开”。microprobe 见第 4 节。

### P1-3 multiplex vs worker-pool 选择
- **现象**：worker-pool 下同一 sessionId 被路由到不同进程会造成状态分裂。
- **建议**：session→worker 粘性映射并持久化；默认 multiplex，仅在探针证实 DSH 串行后，对 dsh 启用 pool（max 2）；并发能力写入 adapter capability，而非用户配置项。

### P1-4 北向 MCP 契约（7 工具）
- **现象**：①hub_policy_and_approve 的“或拆为”未定，LLM 易混淆；②hub_send targets 同时支持 id/alias/临时对象，错误面大；③没有 hub_get_result/日志回读，hub_wait 超时后输出丢失；④回复可能很大撑爆主控上下文；⑤权限提升由主控 LLM 自行发起，“上限不越主控”实际无法由 Hub 校验（MCP 不告知主控权限）。
- **建议**：①定稿拆为 hub_set_session_policy + hub_approve（共 8 个）或把 policy 并入 hub_control(action="set_policy")，保持 7 个；②targets 只接受 session_id/alias 数组，临时 {harness,working_dir} 去掉，改 hub_open_session 后使用（省一种形态）；③所有任务返回 task_id，hub_wait 可对已完成任务幂等重取，并支持 `max_chars` + 截断标记 `truncated:true, fetch_more`；④allow-all 提权必须由配置 `max_permission`（默认 manual-approval）封顶，allow-all 需 config 显式开启，而非信任主控自述；⑤错误统一 `{error:{code,message,hint,retryable}}`，如 SAME_HARNESS_BLANK 的 hint 指明改用原生 subagent 或 allow_same_harness_new。
- 遗漏原语：`hub_open_session` 应返回 capability 摘要（是否可 steer、read-only 强度）；`caller_session_id` 自指检测依赖主控自报，MCP 无此信息——需明确“能识别时”之外的兜底（例如以 session 占用状态为准）。

### P1-5 并发写与会话占用
- **现象**：活跃检测在 agy 用 runState、dsh 无状态字段（DSH list 只有 sessionId/cwd），同构放行逻辑对 DSH 无依据。
- **建议**：DSH/其他无状态字段者，以 Hub 自维护占用表 + 会话文件 mtime 近期活动启发式；无法判定时默认拒绝并提示 `force_resume` 显式参数。

### P1-6 agy 与路径细节
- **现象**：agy Desktop 的 URI 编码 cwd 恢复时，若原样传入 session/load 可能失败；agy `--print` 参数长度问题在 ACP 下不存在，但长 prompt 经 stdio 无上限。
- **建议**：恢复时保留原始 cwd 供原生调用，归一化值只用于 Hub 内部比较；为 prompt 设最大长度并返回明确错误。

### P1-7 日志与隐私
- **现象**：LogStore 存全部 prompt/reply，可能含密钥；导出无脱敏。
- **建议**：hub.db 与导出目录仅当前用户 ACL；提供保留期（默认 30 天）清理；导出文件名不含 cwd 敏感信息。

### P1-8 HarnessAdapter 协议泄漏点
- **现象**：①权限模型：ACP 的 options/request_permission 与 Codex 的 approvalPolicy/sandboxPolicy 是不同语义（Codex 是策略下发，ACP 是回调拦截）；②resume 语义差异（load vs resume、DSH 不重放历史）；③model 值格式（DSH 为 JSON 字符串元组）；④取消语义（turn/interrupt vs session/cancel 后是否仍返回部分输出）；⑤Claude Code 的 canUseTool 为进程内回调。
- **建议**：Adapter 接口只暴露归一化能力位：`enforcePermission(level)→{strength}`、`resume(id)→{replayed:boolean}`、`models()→{id,label,effortLevels}`（原始值放 opaque 字段）、`cancel()→{partial?}`；协议细节全留在 adapter 内，Hub 核心不出现 ACP/Codex 术语。

## 3. P2 精简建议

### P2-1 写路径冲突检测与 worktree 建议
- **现象**：Phase 3 才做，且归一化路径、子目录包含关系复杂。
- **建议**：Phase 1 只做“同一规范化 working_dir 上存在另一个可写会话 → 警告字段”，不做自动处理。

### P2-2 worker-pool 与 concurrency_mode 配置
- **建议**：Phase 1 删除；先只做 multiplex，探针证实 DSH 串行后再引入。

### P2-3 热修改模型/策略与 restart_adapter、steer
- **建议**：Phase 1 保留 cancel/close；steer、restart_adapter 延后（steer 仅 Codex 支持，造成能力不对称）。

### P2-4 Web 面板
- **建议**：先用 SSE 之外更简单的轮询 + 单 HTML；导出仅 jsonl，md 由前端渲染。恢复命令模板放在 adapter 内。`dsh tui --resume` 等命令需按实际 CLI 核对。

### P2-5 SQLite 存储
- **建议**：Phase 1 用 `node:sqlite`（Node 26 内置）避免原生 addon；会话别名/占用仅存必要字段。注意 node:sqlite 的稳定性需确认，否则回退 JSON 文件+追加 jsonl。

### P2-6 广播与 hub_wait any/all
- **建议**：保留 all，any 延后；广播本质是 targets 数组，无需额外设计。

### P2-7 Linux/macOS 抽象
- **建议**：只保留 `platform/` 三个函数（killTree、normalizePath、resolveBinary），其余不预建抽象；Claude Code Adapter 不进 Phase 1~2。

## 4. 进入 Phase 1 前最值得补做的 ≤3 个微探针
1. **DSH 权限覆盖+并发探针**（证据 3.1）：两个 session 同时 session/prompt 观察是否并行；让其执行读文件、shell 读命令、写文件、MCP 调用，记录哪些触发 request_permission。决定 read-only 强度与是否需要 worker-pool。
2. **agy 嵌套 MCP 隔离探针**（证据 3.2）：在 `--app-data-dir` 空目录/`--include-default-customizations=false` 下启动，验证是否仍加载全局 mcp_config 中的 multi-harness-hub，并比较对 model/mode 的副作用。
3. **Windows 进程树+并发拉起探针**（证据 3.5）：两进程同时 connect-or-spawn（bind 端口互斥法），随后强杀 daemon，验证 taskkill /T 对 Electron 版 dsh、codex、agy 子树的清理效果与孤儿残留。（codex 与 Desktop 共写 SQLite 的 3.3 可放入 Phase 1 早期集成测试，不作为前置。）

## 5. 总体评审结论
**需先修订设计稿再开工（小修订，非推翻）**。总体拓扑、Mode 1、Session 第 2 层均合理；但 connect-or-spawn 互斥、审批 TTL/返回契约、Hub 侧权威深度/鉴权、DSH read-only 强度标注与 Web 面板 Host/token 防护这 6 项 P0 必须先写入设计稿，否则 Phase 1 会在竞态和安全面返工。
